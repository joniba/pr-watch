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
import { startReloadMonitor } from 'copilot-extension-reloader';
import { initialState, validateState, createController } from './controller.mjs';
import { defaults, validateSettings } from './settings.mjs';
import { adoWriteTools, extractWriteTarget, isAuthenticationError, parseOwnWriteReceipts } from './ado.mjs';
import { extensionVersion } from './version.mjs';

function rememberBounded(map, key, value, limit) {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function resolveMcpToolName(data, serverName) {
  if (typeof data.mcpToolName === 'string' && data.mcpToolName) return data.mcpToolName;
  if (typeof data.toolName === 'string' && data.toolName.startsWith(`${serverName}-`)) {
    return data.toolName.slice(serverName.length + 1);
  }
  return data.toolName;
}

function parsePlainObjectArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function observeSessionMcpRecovery(session, onRecovered) {
  if (typeof session?.on !== 'function') return () => {};
  const oauthRequests = new Map();
  const mcpToolCalls = new Map();
  const unsubscribers = [
    session.on('mcp.oauth_required', event => {
      const { requestId, serverName } = event?.data ?? {};
      if (requestId && serverName) rememberBounded(oauthRequests, requestId, serverName, 64);
    }),
    session.on('mcp.oauth_completed', event => {
      const { requestId, outcome } = event?.data ?? {};
      const serverName = requestId ? oauthRequests.get(requestId) : undefined;
      if (requestId) oauthRequests.delete(requestId);
      if (outcome === 'token' && serverName) onRecovered(serverName, 'oauth');
    }),
    session.on('mcp.oauth_recovery_completed', event => {
      const { serverName, outcome } = event?.data ?? {};
      if (outcome === 'succeeded' && serverName) onRecovered(serverName, 'oauth');
    }),
    session.on('session.mcp_server_status_changed', event => {
      const { serverName, status } = event?.data ?? {};
      if (status === 'connected' && serverName) onRecovered(serverName, 'reconnect');
    }),
    session.on('session.mcp_server_tools_loaded', event => {
      const { serverName } = event?.data ?? {};
      if (serverName) onRecovered(serverName, 'reconnect');
    }),
    session.on('tool.execution_start', event => {
      const data = event?.data ?? {};
      const serverName = data.mcpConfigServerName ?? data.mcpServerName;
      if (data.toolCallId && serverName) rememberBounded(mcpToolCalls, data.toolCallId, serverName, 128);
    }),
    session.on('tool.execution_complete', event => {
      const data = event?.data ?? {};
      const serverName = data.toolCallId ? mcpToolCalls.get(data.toolCallId) : undefined;
      if (data.toolCallId) mcpToolCalls.delete(data.toolCallId);
      if (data.success === true && serverName) onRecovered(serverName, 'tool');
    }),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) if (typeof unsubscribe === 'function') unsubscribe();
    oauthRequests.clear();
    mcpToolCalls.clear();
  };
}

export function observeSessionMcpWrites(session, { toolNames, onWriteStart, onWriteComplete }) {
  if (typeof session?.on !== 'function' || !Array.isArray(toolNames) || toolNames.length === 0) return () => {};
  const allowed = new Set(toolNames);
  const writeCalls = new Map();
  const unsubscribers = [
    session.on('tool.execution_start', event => {
      const data = event?.data ?? {};
      const serverName = data.mcpConfigServerName ?? data.mcpServerName;
      if (!data.toolCallId || !serverName) return;
      const toolName = resolveMcpToolName(data, serverName);
      if (!allowed.has(toolName)) return;
      const args = parsePlainObjectArguments(data.arguments);
      if (!args) return;
      rememberBounded(writeCalls, data.toolCallId, { serverName, toolName, args }, 128);
      onWriteStart?.({ serverName, toolCallId: data.toolCallId, toolName, args });
    }),
    session.on('tool.execution_complete', event => {
      const data = event?.data ?? {};
      const call = data.toolCallId ? writeCalls.get(data.toolCallId) : undefined;
      if (data.toolCallId) writeCalls.delete(data.toolCallId);
      if (!call) return;
      onWriteComplete?.({
        serverName: call.serverName,
        toolCallId: data.toolCallId,
        toolName: call.toolName,
        args: call.args,
        success: data.success === true,
        result: data.result,
      });
    }),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) if (typeof unsubscribe === 'function') unsubscribe();
    writeCalls.clear();
  };
}

export async function attachPrWatch(session, {
  home = process.env.COPILOT_HOME ?? join(homedir(), '.copilot'),
  authBackoffMs,
  warningGraceMs,
  versionFile,
  loadedVersion = extensionVersion,
  reloadPollIntervalMs,
} = {}) {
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
  let reloadMonitor;
  let restarting = Promise.resolve();
  let pendingRestart = null;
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
          fields: ['status', 'reason', 'retryAt', 'code', 'errorType', 'error', 'failures', 'changes', 'suppressed', 'watchId', 'operationId', 'durationMs', 'attempts', 'changed'],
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
    ...(warningGraceMs !== undefined ? { warningGraceMs } : {}),
    createMcpClient: (serverName, requiredTools) => createSessionMcpClient({
      rpc: session.rpc.mcp, serverName, requiredTools, isAuthenticationError,
      ...(authBackoffMs !== undefined ? { authBackoffMs } : {}),
    }),
  });

  async function reschedule() {
    if (pendingRestart) return pendingRestart;
    const operation = restarting.then(async () => {
      pendingRestart = null;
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
    pendingRestart = operation;
    restarting = operation.then(() => {}, () => {});
    return operation;
  }

  cleanup.defer(observeSessionMcpRecovery(session, (serverName, source) => {
    if (closed || typeof serverName !== 'string' || !serverName) return;
    if (!controller.notifyServerAvailable(serverName, source)) return;
    void log('info', 'mcp.recovery_observed', { status: 'connected' });
    void reschedule().catch(error => {
      void log('error', 'polling.restart_failed', { code: error.code, errorType: error.name, error });
    });
  }));

  cleanup.defer(observeSessionMcpWrites(session, {
    toolNames: adoWriteTools,
    onWriteStart({ serverName, toolCallId, toolName, args }) {
      if (closed) return;
      const target = extractWriteTarget(toolName, args);
      if (target) controller.recordWriteStart(serverName, toolCallId, target);
    },
    onWriteComplete({ serverName, toolCallId, toolName, args, success, result }) {
      if (closed) return;
      const receipts = success ? parseOwnWriteReceipts(toolName, args, result) : [];
      controller.recordWriteComplete(serverName, toolCallId, receipts);
    },
  }));

  cleanup.defer(() => {
    for (const entry of loggers.values()) entry.delivery.close();
  });
  cleanup.defer(() => notifier.dispose());
  cleanup.defer(async () => {
    closed = true;
    await Promise.allSettled([reloadMonitor?.dispose()]);
    loop?.stop();
    await restarting;
    loop?.stop();
    await loop?.done;
  });
  try {
    await reschedule();
    if (versionFile && !closed) {
      const interval = reloadPollIntervalMs ?? 30_000;
      let consecutiveErrors = 0;
      let lastErrorAt = 0;
      let warned = false;
      reloadMonitor = startReloadMonitor({
        session,
        loadedVersion,
        versionFile,
        ...(reloadPollIntervalMs !== undefined ? { pollIntervalMs: reloadPollIntervalMs } : {}),
        async onError(error) {
          if (closed) return;
          const at = Date.now();
          consecutiveErrors = at - lastErrorAt <= interval * 3 ? consecutiveErrors + 1 : 1;
          lastErrorAt = at;
          await log('warn', 'reload.check_failed', { code: error?.code, errorType: error?.name, error });
          if (!warned && consecutiveErrors >= 2) {
            warned = true;
            await report('PR Watch update check failed; inspect /pr-watch status logs for details.', 'warning');
          }
        },
      });
    }
  } catch (error) {
    await cleanup.close();
    throw error;
  }

  return {
    async execute(input, executeOptions) {
      try {
        const result = await controller.execute(input, executeOptions);
        if (input.action === 'status') result.logging = [...loggers.values()].map(entry => entry.delivery.getHealth());
        const shouldRestart = ['watch_pr', 'watch_repo', 'remove'].includes(input.action)
          || (input.action === 'retry' && Boolean(result.watchId || result.retried?.length))
          || (['settings', 'watch_options'].includes(input.action) && (Object.keys(input.set ?? {}).length || input.unset?.length));
        if (shouldRestart) {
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
