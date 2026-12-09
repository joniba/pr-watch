import { defineSlashCommand } from 'copilot-extension-utils/commands/slash';
import { defaults } from './settings.mjs';

export const usage = [
  '/pr-watch watch-pr <url> [message]',
  '/pr-watch watch-repo <url> [message]',
  '/pr-watch status | events [watch-id] | remove <watch-id> | retry <watch-id>',
  '/pr-watch settings [user|session] [JSON overrides]',
  '/pr-watch settings watch <watch-id> [JSON overrides]',
  'Use null in settings JSON to remove an override.',
].join('\n');

export function parseCommand(raw) {
  const [verb, ...rest] = raw.trim().split(/\s+/);
  if (['watch-pr', 'watch-repo'].includes(verb) && rest.length) {
    return {
      action: verb.replace('-', '_'), url: rest[0],
      ...(rest.length > 1 ? { message: rest.slice(1).join(' ') } : {}),
    };
  }
  if (verb === 'status' && rest.length === 0) return { action: 'status' };
  if (['remove', 'retry'].includes(verb) && rest.length === 1) return { action: verb, watchId: rest[0] };
  if (verb === 'events' && rest.length <= 1) return { action: 'events', ...(rest[0] ? { watchId: rest[0] } : {}) };
  if (verb === 'settings') {
    const match = raw.match(/^settings(?:\s+(user|session|watch))?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const scope = match[1] ?? 'session';
    const tail = raw.trim().slice('settings'.length).trim().replace(/^(user|session|watch)\b\s*/, '');
    const watchId = scope === 'watch' ? tail.split(/\s+/)[0] : undefined;
    const json = scope === 'watch' ? tail.slice(watchId.length).trim() : tail;
    if (scope === 'watch' && !watchId) return null;
    const changes = json ? JSON.parse(json) : {};
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new TypeError('Settings JSON must be an object.');
    return {
      action: 'settings', scope, ...(watchId ? { watchId } : {}),
      set: Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== null)),
      unset: Object.keys(changes).filter(key => changes[key] === null),
    };
  }
  return null;
}

export function slashCommand(getSession, execute) {
  return defineSlashCommand({
    name: 'pr-watch',
    description: 'Watch Azure DevOps PR changes or newly published repository PRs.',
    getSession, usage, parse: parseCommand,
    execute: async input => {
      const result = await execute(input);
      await getSession().log(formatResult(result), { level: result.warning ? 'warning' : 'info' });
    },
  });
}

export function formatResult(result) {
  if (result.warning) return result.warning;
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
    description: 'Manage Azure DevOps PR/repository watches, settings, and recorded external events. Queued notifications never steer active work. Use events to read pending batches; includeRead also shows retained history.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['watch_pr', 'watch_repo', 'remove', 'retry', 'status', 'events', 'settings'] },
        url: { type: 'string' },
        watchId: { type: 'string' },
        message: { type: 'string', description: 'Owner-authored queued message for this watch.' },
        overrides: { type: 'object', properties: settingProperties, additionalProperties: false },
        scope: { type: 'string', enum: ['user', 'session', 'watch'] },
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
