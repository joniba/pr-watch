# PR Watch

A small Node.js extension for Copilot CLI that watches Azure DevOps pull requests
without an in-session schedule or a separate agent.

## Install

Requires Node.js 22+ and Copilot CLI with extensions enabled. Watching uses a configured
[hosted Azure DevOps MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server).
The MCP supplies authentication; PR Watch does not launch a login flow.

```powershell
npx --yes github:joniba/pr-watch#main --update
```

Running sessions on `0.1.4` or later monitor the installed version receipt via
`copilot-extension-reloader` and automatically queue a reload request after an
upgrade (reloading restarts all extensions in that CLI process). Sessions
started on an earlier version need one manual reload to adopt automatic reload
notices. Re-run the same command to upgrade; settings and session data are
retained.

```powershell
npx --yes github:joniba/pr-watch#main --doctor
```

Doctor checks installed files and version. Use `/pr-watch status` for live
connection state and the absolute paths to settings, state, and diagnostic logs.

## Watch

Run `/pr-watch` without arguments to open the interactive action menu. It guides
you through adding a watch, viewing status or activity, changing general
settings, stopping a watch, and retrying one. Saved watches are selected by their
PR or repository URL; there is no need to copy an identifier.

```text
/pr-watch help
/pr-watch watch-pr https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/42 Review the recorded changes and report findings here.
/pr-watch watch-repo https://dev.azure.com/example-org/sample-project/_git/sample-repo Review newly published PRs and report findings here.
/pr-watch status
/pr-watch events
/pr-watch remove <watch-id>
```

Explicit help lists each command separately with a description. For inline
commands, a watch ID identifies a saved watch in this session; `status` lists
those IDs alongside their URLs.

The two modes work independently or together:

| Watch | Activity |
| --- | --- |
| Specific PR | Comments/replies/edits, reviewer votes and approvals, review-thread status, source commit changes, draft/publication and PR status changes |
| Repository | Newly observed active, published PRs, including drafts first published after watching starts |

The first successful poll establishes a baseline without replaying old activity.
Repository publication triggers once per PR ID per watch. A repository watch does
not automatically add individual PR watches. Polling samples current state, so
transitions that happen entirely between polls can be missed. Azure DevOps
system audit threads (identified by Azure DevOps system thread metadata, such as
policy updates, ref updates, and auto-generated vote notes) are ignored for
`comments` events so they do not duplicate structured `reviews`, `commits`, and
`lifecycle` updates, while regular user or bot comments with `Unknown` status
are still delivered.

Changes made by this session itself through the configured Azure DevOps MCP
write tools (`repo_pull_request_thread_write` and `repo_pull_request_write`) are
tracked with bounded in-memory receipts (retained across the watch's poll
interval) and absorbed into the checkpoint on the next poll without queueing a
redundant self-echo notice. External changes in the same poll — including manual
edits you make in the Azure DevOps browser UI or from another session — are
still delivered normally. When an unpinned vote overlaps with another reviewer
casting the same vote in the same poll, PR Watch fails open and delivers both
updates rather than risking a missed external review. In-memory receipts reset
if extensions are reloaded between a write and the next poll, and do not cover
shell-based writes (such as `git push` or `az`).

Each watch queues its configured message for after the owning agent's current
turn. PR text is retrieved separately through `pr_watch` events as external data.
Reading events marks them read; retained history is available through the tool's
`includeRead` option. The watcher only reads Azure DevOps; the owning agent performs
any requested action under its existing permissions.

Watches, checkpoints, and unread events survive extension reload and session
resume. Another Copilot session has its own watches. Closing the owning session
stops polling.

## Settings

General settings apply to all sessions (`user`) or to the watches in this session
(`session`). `/pr-watch settings` displays the current session's effective
settings and saved overrides as JSON. JSON is output only; changes use individual
setting commands or the action menu.

```text
/pr-watch settings
/pr-watch settings show user
/pr-watch settings set user poll-interval 300
/pr-watch settings set session repo-message Read the new PR events and review each PR.
/pr-watch settings set session events comments,reviews,commits,lifecycle
/pr-watch settings reset session poll-interval
```

Intervals in commands are whole **seconds**. `reset` removes the selected
override: session settings then inherit the user value, and user settings fall
back to the built-in default. JSONC user settings preserve comments.

Precedence remains **built-in defaults, user settings, session settings, then
saved watch options**. Creating a watch with a message sets that watch's message,
not a general setting. The `pr_watch` tool's `watch_options` action manages
individual saved-watch options separately; `settings` accepts only user and
session scopes. Existing saved watches and options are preserved.

Run `/pr-watch help` for all setting names and value descriptions:

| Command setting | Stored setting | Default |
| --- | --- | --- |
| `poll-interval` | `pollIntervalMs` | 300 seconds (five minutes) |
| `retry-interval`, `max-retry-interval` | `retryIntervalMs`, `maxRetryIntervalMs` | 15, 300 seconds |
| `mcp-server` | `mcpServer` | `ado-remote` |
| `pr-message`, `repo-message` | `prMessage`, `repoMessage` | Read pending events and summarize the update/new PR |
| `events` | `events` | `comments,reviews,commits,lifecycle`; accepts `all` or `none` |
| `page-size` | `pageSize` | `100` |
| `log-level`, `log-max-bytes`, `log-backups` | `logLevel`, `logMaxBytes`, `logBackups` | `info`, `2097152`, `3` |
| `history-limit`, `event-batch-size` | `historyLimit`, `eventBatchSize` | 100 read batches retained, 20 batches per read |

Command intervals must be from 1 to 2,147,483 seconds; stored JSON uses milliseconds.
The server name is configurable
because MCP configuration names are chosen by the user. The supported tool
contract is the official hosted Azure DevOps MCP's `repo_pull_request` and
`repo_pull_request_thread` tools with their `action` operations.

## Quiet operation and recovery

No watch means no polling timer or Azure DevOps calls. Polls run serially and
sleep between attempts. Unchanged snapshots are not rewritten. Logging uses
bounded asynchronous delivery and rotating files.

Transient failures preserve checkpoints and retry with exponential backoff.
Authentication errors use a shared per-server cooldown that backs off steeply
(1, 5, 15, then 60 minutes) rather than permanently locking out or looping
repeated login prompts. PR Watch also wakes up immediately if the owning session
completes OAuth, reconnects the MCP server, or succeeds on a tool call for that
server. An optional `/pr-watch retry [watch-id]` checks immediately without
waiting. Authentication behavior inside the MCP remains controlled by Copilot
and that server.

Brief glitches and routine token expirations stay quiet in the chat timeline
during a short grace period (~2 minutes) and heal silently when the next retry
succeeds. Persistent outages post one warning for the extension on the next
poll or retry after the grace window (not one per watch, and without extra
background timers), and one resumed notice only if a downtime warning was posted.

An unavailable MCP does not prevent installation or extension startup. Requesting
a watch saves it visibly waiting and displays one line:

> PR Watch is not running: Azure DevOps MCP is unavailable. Setup guide:
> https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server

The runtime prefixes that warning with a red circle. When paused specifically
for expired authentication, the warning identifies authentication rather than
missing setup. After configuring the server, `/mcp reload` refreshes MCP
connections and PR Watch resumes automatically.

## Development

Run `npm ci --ignore-scripts`, then `npm test` from the checkout. The installer
deploys its runtime dependencies under the extension itself; it does not depend
on the checkout or npm cache remaining available. Generic installation, settings,
storage, logging, command, polling, MCP, notification, and cleanup mechanisms
come from `copilot-extension-utils`, and version-change reload notices come from
`copilot-extension-reloader`.

The optional real-host test runs when `PR_WATCH_SDK_PATH` points to an installed
Copilot SDK directory and `PR_WATCH_CLI_PATH` points to the Copilot executable.
It uses a temporary profile, synthetic MCP data, and a local model fixture to
verify native commands and queued delivery without calling a model service.
