import { defineSlashCommand, showCommandHelp } from 'copilot-extension-utils/commands/slash';
import { createSettingsCommand } from 'copilot-extension-utils/commands/settings';
import { formatCommandHelp, selectCommandOption } from 'copilot-extension-utils/commands/ui';
import { defaults } from './settings.mjs';

export const settingDefinitions = [
  ...[
    ['poll-interval', 'pollIntervalMs', 'Polling interval', 'Whole seconds between checks, from 1 to 2147483.', 1_000, 2_147_483],
    ['retry-interval', 'retryIntervalMs', 'Initial retry interval', 'Whole seconds before retrying a transient failure, from 1 to 2147483.', 1_000, 2_147_483],
    ['max-retry-interval', 'maxRetryIntervalMs', 'Maximum retry interval', 'Maximum whole seconds between retries, from 1 to 2147483.', 1_000, 2_147_483],
    ['page-size', 'pageSize', 'Azure DevOps page size', 'Whole number of items per request, from 1 to 100.', 1, 100],
    ['log-max-bytes', 'logMaxBytes', 'Log file size', 'Positive whole number of bytes before rotating a log file.', 1],
    ['log-backups', 'logBackups', 'Log backups', 'Positive whole number of rotated log files to keep.', 1],
    ['history-limit', 'historyLimit', 'Read event history', 'Positive whole number of read event batches to retain.', 1],
    ['event-batch-size', 'eventBatchSize', 'Events per read', 'Positive whole number of event batches returned by one read.', 1],
  ].map(([name, key, label, valueHint, scale, maximum = Number.MAX_SAFE_INTEGER]) => ({
    name, key, label, valueHint,
    parse: text => /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= maximum
      && Number.isSafeInteger(Number(text) * scale) ? Number(text) * scale : undefined,
  })),
  ...[
    ['mcp-server', 'mcpServer', 'Azure DevOps MCP configuration name', 'The configured server name, usually ado-remote.'],
    ['pr-message', 'prMessage', 'Default PR update message', 'Plain text to queue after the agent finishes its current work.'],
    ['repo-message', 'repoMessage', 'Default new PR message', 'Plain text to queue when a repository PR is first published.'],
  ].map(([name, key, label, valueHint]) => ({ name, key, label, valueHint, parse: text => text.trim() || undefined })),
  {
    name: 'events', key: 'events', label: 'PR activity to watch',
    valueHint: 'Comma-separated comments,reviews,commits,lifecycle; or all or none.',
    parse(text) {
      if (text === 'all') return [...defaults.events];
      if (text === 'none') return [];
      const values = text.split(/[,\s]+/);
      return values.every(value => defaults.events.includes(value)) ? [...new Set(values)] : undefined;
    },
  },
  {
    name: 'log-level', key: 'logLevel', label: 'Diagnostic log level',
    valueHint: 'Choose debug, info, warn, or error.',
    choices: ['debug', 'info', 'warn', 'error'].map(value => ({ label: value, value })),
    parse: text => text,
  },
];

const settingsCommand = createSettingsCommand({
  scopes: [
    { name: 'user', label: 'All sessions', resetDescription: 'Use the built-in default.' },
    { name: 'session', label: 'This session', resetDescription: 'Inherit the shared user setting.' },
  ],
  settings: settingDefinitions,
});
const settingKeys = new Map(settingDefinitions.map(setting => [setting.name, setting.key]));

export const usage = [
  formatCommandHelp('pr-watch', [
    { syntax: '', description: 'Open the interactive action menu.' },
    { syntax: 'help', description: 'Show commands, settings and examples.' },
    { syntax: 'watch-pr <url> [message]', description: 'Start or update a PR watch; optionally set its queued message.' },
    { syntax: 'watch-repo <url> [message]', description: 'Watch a repository for newly published PRs.' },
    { syntax: 'status', description: 'List this session\'s watches, their identifiers and connection state.' },
    { syntax: 'events [watch-id]', description: 'Read recorded PR activity for all watches or one saved watch.' },
    { syntax: 'remove <watch-id>', description: 'Stop one saved watch.' },
    { syntax: 'retry [watch-id]', description: 'Immediately re-check all paused watches, or one saved watch.' },
    ...settingsCommand.operations,
  ]),
  settingsCommand.details,
  'A watch ID identifies a saved watch in this session. Find it in status, or select the watch by its URL in the menu.',
  'Examples:\n/pr-watch settings set user poll-interval 300\n/pr-watch settings set session pr-message Summarize the changes here.\n/pr-watch settings reset session poll-interval',
].join('\n\n');

function settingsInput(input) {
  const { operation, scope } = input;
  const key = settingKeys.get(input.setting);
  return {
    action: 'settings', ...(scope ? { scope } : {}),
    ...(operation === 'set' ? { set: { [key]: input.value } } : {}),
    ...(operation === 'reset' ? { unset: [key] } : {}),
  };
}

export function parseCommand(raw) {
  const [verb, ...rest] = raw.trim().split(/\s+/);
  if (['watch-pr', 'watch-repo'].includes(verb) && rest.length) {
    return {
      action: verb.replace('-', '_'), url: rest[0],
      ...(rest.length > 1 ? { message: rest.slice(1).join(' ') } : {}),
    };
  }
  if (verb === 'status' && rest.length === 0) return { action: 'status' };
  if (verb === 'remove' && rest.length === 1) return { action: 'remove', watchId: rest[0] };
  if (verb === 'retry' && rest.length <= 1) return { action: 'retry', ...(rest[0] ? { watchId: rest[0] } : {}) };
  if (verb === 'events' && rest.length <= 1) return { action: 'events', ...(rest[0] ? { watchId: rest[0] } : {}) };
  if (verb === 'settings') {
    const input = settingsCommand.parse(raw);
    return input === null ? null : settingsInput(input);
  }
  return null;
}

async function wizard(session, execute) {
  const action = await selectCommandOption(session, 'PR Watch: choose an action.', [
    { label: 'Watch a PR - comments, reviews, commits and status', value: 'watch_pr' },
    { label: 'Watch a repository - newly published PRs', value: 'watch_repo' },
    { label: 'Status - show this session\'s watches', value: 'status' },
    { label: 'Events - read recorded PR activity', value: 'events' },
    { label: 'Stop watching a PR or repository', value: 'remove' },
    { label: 'Retry a saved watch', value: 'retry' },
    { label: 'Settings - view or change general defaults', value: 'settings' },
    { label: 'Help - commands and examples', value: showCommandHelp },
  ]);
  if (action === null || action === showCommandHelp) return action;
  if (action === 'settings') {
    const input = await settingsCommand.wizard(session);
    return input === null ? null : settingsInput(input);
  }
  if (action === 'watch_pr' || action === 'watch_repo') {
    const url = await session.ui.input(action === 'watch_pr' ? 'Azure DevOps PR URL' : 'Azure DevOps repository URL', {
      format: 'uri', minLength: 1,
    });
    if (url === null) return null;
    const message = await session.ui.input('Message to queue when this watch changes', {
      description: 'Optional plain text. Leave blank to inherit the general default. Delivered after the agent finishes its current work.',
    });
    if (message === null) return null;
    return { action, url: url.trim(), ...(message.trim() ? { message: message.trim() } : {}) };
  }
  if (action === 'remove' || action === 'retry') {
    const { watches } = await execute({ action: 'status' });
    if (watches.length === 0) {
      await session.log('No watches are saved in this session. Choose Watch a PR or Watch a repository to add one.', { level: 'info' });
      return null;
    }
    const options = watches.map(watch => ({
      label: `${watch.kind === 'pr' ? 'PR' : 'Repository'}: ${watch.url} (${watch.status})`, value: watch.id,
    }));
    if (action === 'retry' && watches.some(watch => ['waiting', 'retrying'].includes(watch.status))) {
      options.unshift({ label: 'All paused watches', value: '__all__' });
    }
    const watchId = await selectCommandOption(session, 'Choose a saved watch.', options);
    if (watchId === null) return null;
    return watchId === '__all__' ? { action } : { action, watchId };
  }
  return { action };
}

export function slashCommand(getSession, execute) {
  return defineSlashCommand({
    name: 'pr-watch',
    description: 'Watch Azure DevOps PR changes or newly published repository PRs.',
    getSession, usage, parse: parseCommand, wizard: session => wizard(session, execute),
    execute: async input => {
      const result = await execute(input, { callerLogsWarning: true });
      const output = result.warning
        ? (result.watchId ? `${result.warning}\nSaved watch ${result.watchId} (status: ${result.status}).` : result.warning)
        : formatResult(result);
      await getSession().log(output, { level: result.warning ? 'warning' : 'info' });
    },
  });
}

export function formatResult(result) {
  return JSON.stringify(result, null, 2);
}

const settingProperties = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [
  key,
  Array.isArray(value) ? { type: 'array', items: { type: 'string', enum: value } }
    : { type: typeof value === 'number' ? 'integer' : 'string' },
]));

export function nativeTool(execute) {
  return {
    name: 'pr_watch',
    description: 'Manage Azure DevOps PR/repository watches and recorded external events. Settings apply to user/session defaults; watch_options edits a saved watch, identified by status. Retry re-checks all paused watches when watchId is omitted, or one watch when watchId is given. Queued notices do not interrupt active work. Events reads pending batches; includeRead shows retained history.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['watch_pr', 'watch_repo', 'remove', 'retry', 'status', 'events', 'settings', 'watch_options'] },
        url: { type: 'string' },
        watchId: { type: 'string', description: 'Saved watch identifier returned by status or watch creation.' },
        message: { type: 'string', description: 'Owner-authored queued message for this watch.' },
        overrides: { type: 'object', properties: settingProperties, additionalProperties: false },
        scope: { type: 'string', enum: ['user', 'session'] },
        set: { type: 'object', properties: settingProperties, additionalProperties: false },
        unset: { type: 'array', items: { type: 'string', enum: Object.keys(defaults) } },
        includeRead: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(input, invocation) {
      try {
        return { resultType: 'success', textResultForLlm: formatResult(await execute(input, invocation)) };
      } catch (error) {
        return { resultType: 'failure', textResultForLlm: error instanceof TypeError || error instanceof SyntaxError
          ? error.message : 'PR Watch could not complete the request. Check /pr-watch status and its diagnostic log.' };
      }
    },
  };
}
