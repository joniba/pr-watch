import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readTextFile, updateTextFile } from 'copilot-extension-utils/files/atomic';
import { withWindowsFileGuard } from 'copilot-extension-utils/files/windows-guard';
import { parseSettings } from 'copilot-extension-utils/settings/jsonc';
import { updateSettings } from 'copilot-extension-utils/settings/store';
import { resolveScopedSettings } from 'copilot-extension-utils/settings/scope';
import { createLogger } from 'copilot-extension-utils/logging/logger';
import { createLogDelivery } from 'copilot-extension-utils/logging/delivery';
import { createRotatingFileSink } from 'copilot-extension-utils/logging/rotating-file';
import { createCleanupScope } from 'copilot-extension-utils/lifecycle/cleanup';
import { startPollingLoop } from 'copilot-extension-utils/lifecycle/polling';
import { createSessionMcpClient } from 'copilot-extension-utils/mcp/session';
import { createSessionNotifier } from 'copilot-extension-utils/notifications/session';
import { initialState, validateState, createController } from './controller.mjs';
import { defaults, validateSettings } from './settings.mjs';
import { isAuthenticationError } from './ado.mjs';

export async function attachPrWatch(session, { home = process.env.COPILOT_HOME ?? join(homedir(), '.copilot') } = {}) {
  const root = join(home, 'pr-watch');
  const directory = join(root, 'sessions', session.sessionId);
  const logDirectory = join(directory, 'logs');
  await mkdir(logDirectory, { recursive: true });
  const paths = { settings: join(root, 'settings.jsonc'), state: join(directory, 'state.json'), logs: logDirectory };
  const options = {
    ...(process.platform === 'win32' ? { guard: withWindowsFileGuard } : {}),
    diagnostics: {
      write: record => record.fields?.errorType === 'AbortError' ? undefined
        : log(record.level, record.event, record.fields),
    },
  };
  const cleanup = createCleanupScope();
  const loggers = new Map();
  let baseSettings = defaults;
  let lossReported = false;
  let loop;
  let restarting = Promise.resolve();
  let closed = false;

  function parseState(text) {
    const value = text === null ? initialState() : JSON.parse(text);
    validateState(value);
    return value;
  }
  const state = {
    async read() { return parseState(await readTextFile(paths.state, options)); },
    async update(update) {
      let value;
      await updateTextFile(paths.state, async text => {
        value = await update(parseState(text));
        validateState(value);
        return `${JSON.stringify(value)}\n`;
      }, options);
      return value;
    },
  };
  const userSettings = {
    async read() {
      const value = parseSettings(await readTextFile(paths.settings, options) ?? '{}');
      validateSettings(value);
      return value;
    },
    update(set, unset) {
      return updateSettings(paths.settings, [
        ...Object.entries(set).map(([key, value]) => ({ path: [key], value })),
        ...unset.map(key => ({ path: [key], remove: true })),
      ], { ...options, validate: validateSettings });
    },
  };

  async function log(level, event, fields = {}, settings = baseSettings) {
    const order = ['debug', 'info', 'warn', 'error'];
    if (order.indexOf(level) < order.indexOf(settings.logLevel)) return;
    const key = fields.watchId ?? 'session';
    const signature = JSON.stringify([settings.logLevel, settings.logMaxBytes, settings.logBackups]);
    let entry = loggers.get(key);
    if (entry?.signature !== signature) {
      entry?.delivery.close();
      const delivery = createLogDelivery({
        destinations: [{
          name: 'file',
          write: createRotatingFileSink({
            path: join(logDirectory, `${key}.jsonl`), maxBytes: settings.logMaxBytes,
            backups: settings.logBackups, separatePartialLine: true,
            ...(process.platform === 'win32' ? { guard: withWindowsFileGuard } : {}),
          }),
        }],
        onLoss() {
          if (!lossReported) {
            lossReported = true;
            process.stderr.write('PR Watch diagnostic logging lost records; inspect /pr-watch status.\n');
          }
        },
      });
      entry = {
        signature, delivery,
        logger: createLogger({
          debug: settings.logLevel === 'debug',
          fields: ['status', 'code', 'errorType', 'error', 'failures', 'changes', 'watchId', 'operationId', 'durationMs', 'attempts', 'changed'],
          sinks: [record => { delivery.submit(record); }],
        }),
      };
      loggers.set(key, entry);
    }
    await entry.logger.record(level, event, fields);
  }
  const report = (message, level) => session.log(message, { level });
  const notifier = createSessionNotifier({ session });
  const controller = createController({
    state, userSettings, notifier, report, log, paths,
    createMcpClient: (serverName, requiredTools) => createSessionMcpClient({
      rpc: session.rpc.mcp, serverName, requiredTools, isAuthenticationError,
    }),
  });

  async function reschedule() {
    const operation = restarting.then(async () => {
      const previous = loop;
      loop = undefined;
      previous?.stop();
      await Promise.allSettled([previous?.done]);
      if (closed) return;
      const saved = await state.read();
      baseSettings = resolveScopedSettings({ defaults, global: await userSettings.read(), session: saved.settings }).value;
      if (saved.watches.length === 0) return;
      loop = startPollingLoop({
        async check(context) {
          const result = await controller.poll(context);
          if (result.empty) loop?.stop();
          return result;
        },
        nextDelayMs: outcome => outcome.status === 'success' ? outcome.value.delayMs
          : Math.min(baseSettings.maxRetryIntervalMs, baseSettings.retryIntervalMs * 2 ** Math.min(outcome.consecutiveFailures - 1, 20)),
        onError: error => log('error', 'polling.failed', { code: error.code, errorType: error.name, error }),
      });
      loop.done.catch(error => {
        void log('error', 'polling.stopped', { code: error.code, errorType: error.name, error });
      });
    });
    restarting = operation.then(() => {}, () => {});
    return operation;
  }

  cleanup.defer(() => {
    for (const entry of loggers.values()) entry.delivery.close();
  });
  cleanup.defer(() => notifier.dispose());
  cleanup.defer(async () => {
    closed = true;
    loop?.stop();
    await restarting;
    loop?.stop();
    await loop?.done;
  });
  await reschedule();

  return {
    async execute(input) {
      try {
        const result = await controller.execute(input);
        if (input.action === 'status') result.logging = [...loggers.values()].map(entry => entry.delivery.getHealth());
        if (['watch_pr', 'watch_repo', 'remove', 'retry'].includes(input.action)
          || (['settings', 'watch_options'].includes(input.action) && (Object.keys(input.set ?? {}).length || input.unset?.length))) {
          if (input.action === 'remove') {
            loggers.get(input.watchId)?.delivery.close();
            loggers.delete(input.watchId);
          }
          void reschedule().catch(error => {
            void log('error', 'polling.restart_failed', { code: error.code, errorType: error.name, error });
          });
        }
        return result;
      } catch (error) {
        await log('error', 'command.failed', { code: error.code, errorType: error.name, error });
        throw error;
      }
    },
    refresh: reschedule,
    close: () => cleanup.close(),
  };
}
