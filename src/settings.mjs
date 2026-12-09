export const defaults = Object.freeze({
  pollIntervalMs: 300_000,
  retryIntervalMs: 15_000,
  maxRetryIntervalMs: 300_000,
  pageSize: 100,
  mcpServer: 'ado-remote',
  prMessage: 'A watched Azure DevOps PR changed. Use pr_watch with action "events" to read the changes, then summarize them in this session.',
  repoMessage: 'A new Azure DevOps PR was published. Use pr_watch with action "events" to read its details, then summarize it in this session.',
  events: ['comments', 'reviews', 'commits', 'lifecycle'],
  logLevel: 'info',
  logMaxBytes: 2_097_152,
  logBackups: 3,
  historyLimit: 100,
  eventBatchSize: 20,
});

export function validateSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('Settings must be an object.');
  }
  for (const [key, value] of Object.entries(settings)) {
    if (!Object.hasOwn(defaults, key)) throw new TypeError(`Unknown setting: ${key}.`);
    if (['pollIntervalMs', 'retryIntervalMs', 'maxRetryIntervalMs', 'pageSize', 'logMaxBytes', 'historyLimit', 'eventBatchSize'].includes(key)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${key} must be a positive integer.`);
      if (key.endsWith('IntervalMs') && value < 1_000) throw new TypeError(`${key} must be at least 1000 milliseconds.`);
      if (key.endsWith('IntervalMs') && value > 2_147_483_647) throw new TypeError(`${key} must be at most 2147483647 milliseconds.`);
      if (key === 'pageSize' && value > 100) throw new TypeError('pageSize must be at most 100.');
    } else if (key === 'logBackups') {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('logBackups must be a positive integer.');
    } else if (key === 'events') {
      if (!Array.isArray(value) || value.some(event => !defaults.events.includes(event))) {
        throw new TypeError('events must contain only comments, reviews, commits, or lifecycle.');
      }
    } else if (key === 'logLevel') {
      if (!['debug', 'info', 'warn', 'error'].includes(value)) throw new TypeError('Invalid logLevel.');
    } else if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError(`${key} must be a nonempty string.`);
    }
  }
}
