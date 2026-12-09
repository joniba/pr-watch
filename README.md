# PR Watch

A small Node.js extension for Copilot CLI that watches Azure DevOps pull requests
without an in-session schedule or a separate agent.

## Install

Requires Node.js 22+ and Copilot CLI with extensions enabled. Watching uses a configured
[hosted Azure DevOps MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server).
The MCP supplies authentication; PR Watch does not launch a login flow.

```powershell
npx --yes github:joniba/pr-watch#feat/ado-pr-watch --update
```

Ask Copilot to reload extensions after installing or upgrading in an existing
session. Re-run the same command to upgrade; settings and session data are retained.

```powershell
npx --yes github:joniba/pr-watch#feat/ado-pr-watch --doctor
```

Doctor checks installed files and version. Use `/pr-watch status` for live
connection state and the absolute paths to settings, state, and diagnostic logs.

## Watch

```text
/pr-watch watch-pr https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/42 Review the recorded changes and report findings here.
/pr-watch watch-repo https://dev.azure.com/example-org/sample-project/_git/sample-repo Review newly published PRs and report findings here.
/pr-watch status
/pr-watch events
/pr-watch remove <watch-id>
```

The two modes work independently or together:

| Watch | Activity |
| --- | --- |
| Specific PR | Comments/replies/edits, reviewer votes and approvals, review-thread status, source commit changes, draft/publication and PR status changes |
| Repository | Newly observed active, published PRs, including drafts first published after watching starts |

The first successful poll establishes a baseline without replaying old activity.
Repository publication triggers once per PR ID per watch. A repository watch does
not automatically add individual PR watches. Polling samples current state, so
transitions that happen entirely between polls can be missed.

Each watch queues its configured message for after the owning agent's current
turn. PR text is retrieved separately through `pr_watch` events as external data.
Reading events marks them read; retained history is available through the tool's
`includeRead` option. The watcher only reads Azure DevOps; the owning agent performs
any requested action under its existing permissions.

Watches, checkpoints, and unread events survive extension reload and session
resume. Another Copilot session has its own watches. Closing the owning session
stops polling.

## Settings

All application defaults are defined in one settings module. Precedence is
**built-in defaults, user settings, session settings, then per-watch overrides**.
Overrides are optional; changing a default affects watches that inherit it.

```text
/pr-watch settings
/pr-watch settings user {"pollIntervalMs":300000}
/pr-watch settings session {"repoMessage":"Read the new PR events and review each PR."}
/pr-watch settings watch <watch-id> {"pollIntervalMs":600000}
/pr-watch settings watch <watch-id> {"pollIntervalMs":null}
```

`null` removes an override and restores inheritance. JSONC user settings preserve
comments. The `pr_watch` tool exposes the same settings operations.

| Setting | Default |
| --- | --- |
| `pollIntervalMs` | `300000` (five minutes) |
| `retryIntervalMs`, `maxRetryIntervalMs` | `15000`, `300000` |
| `mcpServer` | `ado-remote` |
| `prMessage`, `repoMessage` | Read pending events and summarize the update/new PR |
| `events` | `comments`, `reviews`, `commits`, `lifecycle` |
| `pageSize` | `100` |
| `logLevel`, `logMaxBytes`, `logBackups` | `info`, `2097152`, `3` |
| `historyLimit`, `eventBatchSize` | `100` read batches retained, `20` batches per read |

Time intervals must be between one second and 2,147,483,647 milliseconds. The server name is configurable
because MCP configuration names are chosen by the user. The supported tool
contract is the official hosted Azure DevOps MCP's `repo_pull_request` and
`repo_pull_request_thread` tools with their `action` operations.

## Quiet operation and recovery

No watch means no polling timer or Azure DevOps calls. Polls run serially and
sleep between attempts. Unchanged snapshots are not rewritten. Logging uses
bounded asynchronous delivery and rotating files.

Transient failures preserve checkpoints and retry with exponential backoff.
Known authentication failures stop further tool calls until the server reconnects
or you explicitly run `/pr-watch retry <watch-id>`. Authentication behavior inside
the MCP remains controlled by Copilot and that server.

An unavailable MCP does not prevent installation or extension startup. Requesting
a watch displays one line:

> PR Watch is not running: Azure DevOps MCP is unavailable. Setup guide:
> https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server

The runtime prefixes that warning with a red circle. The watch remains visibly
waiting, not active. After configuring the server, `/mcp reload` refreshes MCP
connections. PR Watch retries automatically. Warnings are emitted on state
changes rather than repeated on every attempt.

## Development

Run `npm ci --ignore-scripts`, then `npm test` from the checkout. The installer
deploys its runtime dependencies under the extension itself; it does not depend
on the checkout or npm cache remaining available. Generic installation, settings,
storage, logging, command, polling, MCP, notification, and cleanup mechanisms
come from `copilot-extension-utils`.

The optional real-host test runs when `PR_WATCH_SDK_PATH` points to an installed
Copilot SDK directory and `PR_WATCH_CLI_PATH` points to the Copilot executable.
It uses a temporary profile, synthetic MCP data, and a local model fixture to
verify native commands and queued delivery without calling a model service.
