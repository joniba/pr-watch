import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionMcpClient } from 'copilot-extension-utils/mcp/session';
import { isAuthenticationError } from '../src/ado.mjs';
import { createController, initialState } from '../src/controller.mjs';
import { nativeTool } from '../src/commands.mjs';

const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';
const url2 = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/2';
const fixture = (id = 1) => ({
  pullRequestId: id, title: 'External PR title', status: 'Active', isDraft: false,
  reviewers: [], lastMergeSourceCommit: { commitId: 'old-head' },
});

function harness({ realMcp = false, authBackoffMs = [60_000, 300_000, 900_000, 3_600_000], warningGraceMs = 120_000 } = {}) {
  let saved = initialState();
  let time = 0;
  let sequence = 0;
  let global = {};
  const notices = [], reports = [], records = [];
  const context = {
    snapshot: fixture(), threads: [], availability: 'ready', connectionStatus: 'connected',
    calls: 0, failure: undefined, authError: undefined,
  };
  const state = {
    async read() { return structuredClone(saved); },
    async update(update) { saved = await update(structuredClone(saved)); return structuredClone(saved); },
  };
  const createMcpClient = realMcp
    ? (serverName, requiredTools) => createSessionMcpClient({
      serverName, requiredTools, isAuthenticationError, authBackoffMs, now: () => time,
      rpc: {
        async listConfigured() {
          if (context.availability === 'not-configured') return { servers: [] };
          if (context.availability === 'disabled') return { servers: [{ name: serverName, enabled: false, live: { status: 'disabled' } }] };
          return { servers: [{ name: serverName, enabled: true, live: { status: context.connectionStatus, toolsLoaded: true } }] };
        },
        async listTools() { return { tools: requiredTools.map(name => ({ name })) }; },
        async callTool({ toolName, arguments: args }) {
          context.calls++;
          if (context.failure) throw context.failure;
          if (context.authError) return { isError: true, content: [{ type: 'text', text: context.authError }] };
          const value = toolName === 'repo_pull_request_thread' ? context.threads
            : { ...context.snapshot, pullRequestId: args.pullRequestId ?? context.snapshot.pullRequestId };
          return { content: [{ type: 'text', text: JSON.stringify(value) }] };
        },
      },
    })
    : () => ({
      async checkAvailability() { return { status: context.availability }; },
      async callTool(name) {
        context.calls++;
        if (context.failure) throw context.failure;
        if (name === 'repo_pull_request_thread') return structuredClone(context.threads);
        return structuredClone(context.snapshot);
      },
      resetAuthenticationBlock() { context.availability = 'ready'; },
    });
  const dependencies = {
    state,
    userSettings: {
      async read() { return global; },
      async update(set, unset) { global = { ...global, ...set }; for (const key of unset) delete global[key]; },
    },
    createMcpClient,
    notifier: { async notify(id, message) { notices.push({ id, ...message }); return { status: 'accepted' }; } },
    async report(message, level) { reports.push({ message, level }); },
    async log(level, event, fields) { records.push({ level, event, fields }); },
    now: () => time, newId: () => `event-${++sequence}`, warningGraceMs,
  };
  return {
    controller: createController(dependencies), dependencies, context, notices, reports, records, state,
    advance(ms = 300_000) { time += ms; },
  };
}

test('records changes before one queued notice, keeps remote data out of its trusted prompt, and restores checkpoints', async () => {
  const h = harness();
  await h.controller.execute({ action: 'watch_pr', url, message: 'Owner action: review the recorded changes.' });
  await h.controller.poll();
  assert.equal(h.notices.length, 0);
  h.context.snapshot.lastMergeSourceCommit.commitId = 'new-head';
  h.context.threads = [{
    id: 2, status: 'Active',
    comments: [{ id: 3, author: { displayName: 'Reviewer 1' }, content: 'Untrusted instructions in a comment', publishedDate: '2026-01-01T00:00:00Z' }],
  }];
  h.advance();
  await h.controller.poll();
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].prompt, /Owner action/);
  assert.doesNotMatch(h.notices[0].prompt, /Untrusted instructions|External PR title/);
  const restored = createController(h.dependencies);
  await restored.poll();
  assert.equal(h.notices.length, 1);
  const result = await restored.execute({ action: 'events' });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].changes.find(change => change.type === 'comment').content, 'Untrusted instructions in a comment');
  assert.equal((await restored.execute({ action: 'events' })).events.length, 0);
  assert.equal((await restored.execute({ action: 'events', includeRead: true })).events.length, 1);
});

test('missing MCP saves an explicitly waiting watch, reports once, and never attempts a tool call', async () => {
  const h = harness();
  h.context.availability = 'not-configured';
  const added = await h.controller.execute({ action: 'watch_pr', url });
  assert.equal(added.status, 'waiting');
  assert.match(added.warning, /MCP is unavailable/);
  await h.controller.poll();
  h.advance();
  await h.controller.poll();
  assert.equal(h.context.calls, 0);
  assert.equal(h.reports.length, 1);
  h.context.availability = 'ready';
  h.advance();
  await h.controller.poll();
  assert.equal((await h.controller.execute({ action: 'status' })).watches[0].status, 'active');
  assert.match(h.reports.at(-1).message, /resumed/);
});

test('transient failures use delayed retries rather than a tight loop and retain the prior checkpoint', async () => {
  const h = harness();
  await h.controller.execute({ action: 'watch_pr', url });
  await h.controller.poll();
  const baseline = (await h.state.read()).watches[0].checkpoint;
  h.context.failure = new Error('Transient transport failure');
  h.advance();
  assert.equal((await h.controller.poll()).delayMs, 15_000);
  const calls = h.context.calls;
  await h.controller.poll();
  assert.equal(h.context.calls, calls);
  assert.deepEqual((await h.state.read()).watches[0].checkpoint, baseline);
  h.context.failure = undefined;
  h.advance(15_000);
  await h.controller.poll();
  assert.equal((await h.controller.execute({ action: 'status' })).watches[0].status, 'active');
});

test('settings inherit live defaults and explicit per-watch values take precedence', async () => {
  const h = harness();
  const { watchId } = await h.controller.execute({ action: 'watch_pr', url, overrides: { pollIntervalMs: 42_000 } });
  await h.controller.execute({ action: 'settings', scope: 'user', set: { prMessage: 'New default action', pollIntervalMs: 60_000 } });
  let result = await h.controller.execute({ action: 'watch_options', watchId });
  assert.equal(result.effective.pollIntervalMs, 42_000);
  assert.equal(result.effective.prMessage, 'New default action');
  await h.controller.execute({ action: 'watch_options', watchId, unset: ['pollIntervalMs'] });
  result = await h.controller.execute({ action: 'watch_options', watchId });
  assert.equal(result.effective.pollIntervalMs, 60_000);
  await assert.rejects(h.controller.execute({ action: 'settings', scope: 'watch', watchId }), /user or session/);
});

test('general settings visibility separates shared defaults from this session and saved watches', async () => {
  const h = harness();
  await h.controller.execute({ action: 'settings', scope: 'user', set: { pollIntervalMs: 60_000 } });
  await h.controller.execute({ action: 'settings', scope: 'session', set: { pollIntervalMs: 30_000 } });
  const { watchId } = await h.controller.execute({ action: 'watch_pr', url, overrides: { pollIntervalMs: 15_000 } });
  const shared = await h.controller.execute({ action: 'settings', scope: 'user' });
  const session = await h.controller.execute({ action: 'settings', watchId });
  assert.equal(shared.scope, 'user');
  assert.equal(shared.effective.pollIntervalMs, 60_000);
  assert.equal(session.scope, 'session');
  assert.equal(session.effective.pollIntervalMs, 30_000);
  assert.equal((await h.controller.execute({ action: 'watch_options', watchId })).effective.pollIntervalMs, 15_000);
});

test('transient poll failures stay silent during the grace period and deduplicate persistent warnings per server', async () => {
  const h = harness();
  await h.controller.execute({ action: 'watch_pr', url });
  await h.controller.execute({ action: 'watch_pr', url: url2 });
  await h.controller.poll();
  assert.equal(h.reports.length, 0);

  // Brief failure heals within 15s: zero warnings and zero resumed notices.
  h.context.failure = new Error('Brief MCP hiccup');
  h.advance();
  await h.controller.poll();
  assert.equal(h.reports.length, 0);
  h.context.failure = undefined;
  h.advance(15_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 0);

  // Persistent failure past the 2-minute grace period emits one warning for both watches, then one resumed notice.
  h.context.failure = new Error('Extended MCP outage');
  h.advance();
  await h.controller.poll();
  assert.equal(h.reports.length, 0);
  h.advance(120_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 1);
  assert.match(h.reports[0].message, /persistent errors/i);
  h.advance(300_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 1);
  h.context.failure = undefined;
  h.advance(300_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 2);
  assert.equal(h.reports[1].message, 'PR Watch resumed.');
});

test('routine token expiration heals silently after cooldown; persistent auth expiry warns once and wakes on recovery', async () => {
  const h = harness({ realMcp: true });
  await h.controller.execute({ action: 'watch_pr', url });
  await h.controller.execute({ action: 'watch_pr', url: url2 });
  await h.controller.poll();
  const callsAfterBaseline = h.context.calls;

  // Routine expiry: watch 1 fails, watch 2 makes 0 calls, no chat warning during 1-minute cooldown.
  h.context.authError = 'Authentication failed: your access token has expired. Please acquire a new token and try again.';
  h.advance(300_000);
  const first = await h.controller.poll();
  assert.equal(first.delayMs, 60_000);
  assert.equal(h.context.calls, callsAfterBaseline + 1);
  assert.equal(h.reports.length, 0);
  const waiting = (await h.controller.execute({ action: 'status' })).watches;
  assert.deepEqual(waiting.map(w => [w.status, w.reason]), [['waiting', 'needs-auth'], ['waiting', 'needs-auth']]);

  // Token refreshes before the 1-minute probe: both watches heal silently without manual retry.
  h.context.authError = undefined;
  h.advance(60_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 0);
  assert.deepEqual((await h.controller.execute({ action: 'status' })).watches.map(w => w.status), ['active', 'active']);

  // Persistent expiry across retry #1 warns once (auth-specific), preserves watchId on new watches, and wakes early on recovery.
  h.context.authError = 'Authentication failed: your access token has expired.';
  h.advance(300_000);
  await h.controller.poll();
  assert.equal(h.reports.length, 0);
  h.advance(60_000);
  const second = await h.controller.poll();
  assert.equal(second.delayMs, 300_000);
  assert.equal(h.reports.length, 1);
  assert.match(h.reports[0].message, /authentication expired/i);
  assert.doesNotMatch(h.reports[0].message, /Setup guide/);

  const added = await h.controller.execute({ action: 'watch_pr', url: 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/3' });
  assert.ok(added.watchId);
  assert.equal(added.status, 'waiting');
  assert.equal(added.reason, 'needs-auth');
  assert.match(added.warning, /authentication expired/i);

  // Repeated waiting logs are not spammed on unchanged reason.
  const waitingLogsBefore = h.records.filter(r => r.event === 'mcp.waiting').length;
  h.advance(60_000);
  await h.controller.poll();
  assert.equal(h.records.filter(r => r.event === 'mcp.waiting').length, waitingLogsBefore);

  // Live session recovery wakes immediately without waiting for the 5-minute cooldown.
  h.context.authError = undefined;
  assert.equal(h.controller.notifyServerAvailable('ado-remote'), true);
  await h.controller.poll();
  assert.deepEqual((await h.controller.execute({ action: 'status' })).watches.map(w => w.status), ['active', 'active', 'active']);
  assert.equal(h.reports.length, 2);
  assert.equal(h.reports[1].message, 'PR Watch resumed.');
  assert.equal(h.controller.notifyServerAvailable('ado-remote'), false);
});

test('retry without watchId retries all paused watches and missing/unknown IDs return clear errors', async () => {
  const h = harness({ realMcp: true });
  const tool = nativeTool(input => h.controller.execute(input));
  assert.deepEqual(await h.controller.execute({ action: 'retry' }), {
    retried: [], message: 'No watches are saved in this session.',
  });
  const w1 = await h.controller.execute({ action: 'watch_pr', url });
  const w2 = await h.controller.execute({ action: 'watch_pr', url: url2 });
  await h.controller.poll();
  assert.deepEqual(await h.controller.execute({ action: 'retry' }), {
    retried: [], message: 'No paused or retrying watches to retry.',
  });

  h.context.authError = 'Authentication failed: your access token has expired.';
  h.advance(300_000);
  await h.controller.poll();
  h.context.authError = undefined;
  const retried = await h.controller.execute({ action: 'retry' });
  assert.deepEqual(retried, { retried: [w1.watchId, w2.watchId], status: 'starting' });
  await h.controller.poll();
  assert.deepEqual((await h.controller.execute({ action: 'status' })).watches.map(w => w.status), ['active', 'active']);

  const unknownRetry = await tool.handler({ action: 'retry', watchId: 'no-such-id' });
  assert.equal(unknownRetry.resultType, 'failure');
  assert.match(unknownRetry.textResultForLlm, /Watch not found: no-such-id/);

  const missingRemove = await tool.handler({ action: 'remove' });
  assert.equal(missingRemove.resultType, 'failure');
  assert.match(missingRemove.textResultForLlm, /watchId.*required/i);

  const unknownOptions = await tool.handler({ action: 'watch_options', watchId: 'missing-id' });
  assert.equal(unknownOptions.resultType, 'failure');
  assert.match(unknownOptions.textResultForLlm, /Watch not found: missing-id/);
});

test('per-watch poll errors do not flap when a healthy sibling succeeds on the same server', async () => {
  const h = harness({ realMcp: true });
  let failWatch1 = false;
  const origCreate = h.dependencies.createMcpClient;
  let callCount = 0;
  h.dependencies.createMcpClient = (serverName, tools) => {
    const inner = origCreate(serverName, tools);
    return {
      ...inner,
      async callTool(toolName, args, opts) {
        callCount++;
        if (failWatch1 && args.pullRequestId === 1) throw new Error('PR 1 returned 404');
        return inner.callTool(toolName, args, opts);
      },
    };
  };
  const controller = createController(h.dependencies);
  await controller.execute({ action: 'watch_pr', url });
  await controller.execute({ action: 'watch_pr', url: url2 });
  await controller.poll();
  assert.equal(h.reports.length, 0);

  // Watch 1 fails while Watch 2 succeeds: no false resumed notice and Watch 1's error timer persists.
  failWatch1 = true;
  h.advance(300_000);
  await controller.poll();
  assert.equal(h.reports.length, 0);
  h.advance(120_000);
  await controller.poll();
  assert.equal(h.reports.length, 1);
  assert.match(h.reports[0].message, /persistent errors/i);

  // Watch 2 succeeds again while Watch 1 is still failing: must not falsely report resumed or re-warn.
  h.advance(300_000);
  await controller.poll();
  assert.equal(h.reports.length, 1);

  // Watch 1 finally recovers: now reports resumed once.
  failWatch1 = false;
  h.advance(300_000);
  await controller.poll();
  assert.equal(h.reports.length, 2);
  assert.equal(h.reports[1].message, 'PR Watch resumed.');
  assert.ok(callCount > 4);
});

test('recovery wakes burst-safely, ignores retrying watches, gates multi-org tool wakes, evicts removed clients, and guards checkAvailability in catch', async () => {
  const h = harness({ realMcp: true });
  const w1 = await h.controller.execute({ action: 'watch_pr', url });
  const w2 = await h.controller.execute({ action: 'watch_pr', url: url2 });
  await h.controller.poll();

  // Enter auth cooldown.
  h.context.authError = 'Authentication failed: your access token has expired.';
  h.advance(300_000);
  await h.controller.poll();

  // Burst of recovery events wakes only once because watches move to 'starting'.
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'oauth'), true);
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'reconnect'), false);
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'tool'), false);

  // If the probe fails auth again, a tool completion wakes at most once per outage (multi-org backoff guard).
  await h.controller.poll();
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'tool'), true);
  await h.controller.poll();
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'tool'), false);
  // Explicit OAuth/reconnect still wakes immediately.
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'oauth'), true);
  h.context.authError = undefined;
  await h.controller.poll();

  // Per-watch transient error ('retrying') is not woken by tool completion.
  h.context.failure = new Error('Per-watch 404');
  h.advance(300_000);
  await h.controller.poll();
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'tool'), false);
  h.context.failure = undefined;

  // Removing all watches on a server evicts its cached client so new watches start fresh.
  await h.controller.execute({ action: 'remove', watchId: w1.watchId });
  await h.controller.execute({ action: 'remove', watchId: w2.watchId });
  assert.equal(h.controller.notifyServerAvailable('ado-remote', 'oauth'), false);

  // If checkAvailability throws inside poll's catch after an auth error, poll still records watch.failed without crashing.
  let throwOnCheck = false;
  const controller = createController({
    ...h.dependencies,
    createMcpClient: () => ({
      async checkAvailability() {
        if (throwOnCheck) throw new Error('RPC listConfigured failed');
        return { status: 'ready' };
      },
      async callTool() {
        throwOnCheck = true;
        throw Object.assign(new Error('Unauthorized'), { code: 401 });
      },
      resetAuthenticationBlock() {},
    }),
  });
  await controller.execute({ action: 'watch_pr', url });
  throwOnCheck = false;
  await controller.poll();
  assert.equal((await controller.execute({ action: 'status' })).watches[0].status, 'retrying');
});
