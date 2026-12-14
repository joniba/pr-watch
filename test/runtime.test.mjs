import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { attachPrWatch, observeSessionMcpRecovery, observeSessionMcpWrites } from '../src/runtime.mjs';

const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';

async function until(check, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail('Timed out waiting for the runtime.');
}

async function fixture(t, runtimeOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pr-watch-test-'));
  const listeners = new Map();
  const data = {
    connected: true, calls: 0, authFailure: false, failures: 0,
    pr: { pullRequestId: 1, title: 'External PR', status: 'Active', isDraft: false, reviewers: [], lastMergeSourceCommit: { commitId: 'old-head' } },
    repository: [{ pullRequestId: 1, title: 'Existing PR', status: 'Active', isDraft: false }],
    threads: [],
    notices: [], timeline: [],
  };
  const session = {
    sessionId: 'fixture-session',
    async log(message, options) { data.timeline.push({ message, ...options }); },
    async send(message) { data.notices.push(message); return `message-${data.notices.length}`; },
    on(eventType, handler) {
      if (!listeners.has(eventType)) listeners.set(eventType, new Set());
      listeners.get(eventType).add(handler);
      return () => { listeners.get(eventType)?.delete(handler); };
    },
    emit(eventType, eventData) {
      for (const handler of listeners.get(eventType) ?? []) handler({ type: eventType, data: eventData });
    },
    rpc: { mcp: {
      async listConfigured() {
        return { servers: [{ name: 'ado-remote', enabled: true, live: { status: data.connected ? 'connected' : 'failed', toolsLoaded: true } }] };
      },
      async listTools() { return { tools: [{ name: 'repo_pull_request' }, { name: 'repo_pull_request_thread' }] }; },
      async callTool({ toolName, arguments: args }) {
        data.calls++;
        if (data.failures-- > 0) throw Object.assign(new Error('Temporary network error'), { code: 'ETIMEDOUT' });
        if (data.authFailure) return { isError: true, content: [{ type: 'text', text: 'Authentication failed: your access token has expired; token=synthetic-fixture-value' }] };
        const value = toolName === 'repo_pull_request_thread' ? data.threads
          : args.action === 'list' ? data.repository : { ...data.pr, pullRequestId: args.pullRequestId ?? data.pr.pullRequestId };
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      },
    } },
  };
  let runtime = await attachPrWatch(session, { home, ...runtimeOptions });
  t.after(async () => { await runtime.close(); await rm(home, { recursive: true }); });
  await runtime.execute({
    action: 'settings', scope: 'session',
    set: { pollIntervalMs: 1_000, retryIntervalMs: 1_000, maxRetryIntervalMs: 1_000 },
  });
  return {
    data, home, session,
    get runtime() { return runtime; },
    async restore() { await runtime.close(); runtime = await attachPrWatch(session, { home, ...runtimeOptions }); },
  };
}

test('real utility wiring stays idle, queues one change, restores state, and avoids unchanged writes', async t => {
  const f = await fixture(t);
  await sleep(100);
  assert.equal(f.data.calls, 0);
  const added = await f.runtime.execute({ action: 'watch_pr', url, message: 'Summarize pending events.' });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
  const paths = (await f.runtime.execute({ action: 'status' })).paths;
  const before = (await stat(paths.state)).mtimeMs;
  const calls = f.data.calls;
  await until(() => f.data.calls >= calls + 2);
  assert.equal((await stat(paths.state)).mtimeMs, before);
  f.data.pr.lastMergeSourceCommit.commitId = 'new-head';
  await until(() => f.data.notices.length === 1);
  assert.equal(f.data.notices[0].mode, 'enqueue');
  assert.equal(f.data.notices[0].source, 'system');
  assert.doesNotMatch(f.data.notices[0].prompt, /External PR/);
  await f.restore();
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
  assert.equal(f.data.notices.length, 1);
  const events = await f.runtime.execute({ action: 'events' });
  assert.equal(events.events[0].changes[0].after, 'new-head');
  await f.runtime.execute({ action: 'remove', watchId: added.watchId });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches.length === 0);
});

test('authentication failure backs off, heals silently after cooldown, redacts logs, and wakes immediately on session recovery', async t => {
  const f = await fixture(t, { authBackoffMs: [1_500, 3_000] });
  f.data.authFailure = true;
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(() => f.data.calls === 1);
  const waiting = await f.runtime.execute({ action: 'status' });
  assert.equal(waiting.watches[0].status, 'waiting');
  assert.equal(waiting.watches[0].reason, 'needs-auth');
  assert.equal(f.data.timeline.length, 0);

  // Automatic self-healing after the first cooldown without manual retry or timeline spam.
  f.data.authFailure = false;
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
  assert.equal(f.data.timeline.length, 0);

  const logs = await readdir(waiting.paths.logs);
  const watchLog = logs.find(file => file.endsWith('.jsonl') && file !== 'session.jsonl');
  assert.ok(watchLog);
  const records = (await readFile(join(waiting.paths.logs, watchLog), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.ok(records.some(record => record.event === 'watch.failed'));
  assert.match(JSON.stringify(records), /access token has expired/);
  assert.doesNotMatch(JSON.stringify(records), /synthetic-fixture-value/);
});

test('long auth cooldown wakes immediately when the owning session succeeds on ado-remote or completes OAuth', async t => {
  const f = await fixture(t, { authBackoffMs: [60_000, 300_000] });
  f.data.authFailure = true;
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(() => f.data.calls === 1);
  await sleep(1_200);
  assert.equal(f.data.calls, 1);

  // Simulate owning session successfully calling an ado-remote tool (no disconnect observed).
  f.data.authFailure = false;
  f.session.emit('tool.execution_start', { toolCallId: 'call-1', mcpConfigServerName: 'ado-remote' });
  f.session.emit('tool.execution_complete', { toolCallId: 'call-1', success: true });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');

  // Verify mcp.oauth_completed also wakes a paused watch immediately.
  f.data.authFailure = true;
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'waiting');
  f.data.authFailure = false;
  f.session.emit('mcp.oauth_required', { requestId: 'req-1', serverName: 'ado-remote' });
  f.session.emit('mcp.oauth_completed', { requestId: 'req-1', outcome: 'token' });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
});

test('concurrent watch creation and status reads coordinate without Windows EPERM or orphaned temp files', async t => {
  const f = await fixture(t);
  const base = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/';
  const operations = [];
  for (let index = 1; index <= 16; index++) {
    operations.push(f.runtime.execute({ action: 'watch_pr', url: `${base}${index}` }));
    operations.push(f.runtime.execute({ action: 'status' }));
  }
  await Promise.all(operations);
  const finalStatus = await f.runtime.execute({ action: 'status' });
  assert.equal(finalStatus.watches.length, 16);
  const files = await readdir(join(f.home, 'pr-watch', 'sessions', f.session.sessionId));
  assert.equal(files.some(name => name.endsWith('.tmp')), false);
});

test('repository publication and individual PR watching work together through the MCP adapter', async t => {
  const f = await fixture(t);
  await f.runtime.execute({ action: 'watch_repo', url: url.replace('/pullrequest/1', '') });
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches.every(watch => watch.status === 'active'));
  f.data.repository.push({ pullRequestId: 2, title: 'Draft PR', status: 'Active', isDraft: true });
  await sleep(1_200);
  assert.equal(f.data.notices.length, 0);
  f.data.repository[1].isDraft = false;
  await until(() => f.data.notices.length === 1);
  const events = await f.runtime.execute({ action: 'events' });
  assert.equal(events.events[0].changes[0].type, 'published');
  assert.equal(events.events[0].changes[0].id, 2);
});

test('settings use the shared JSONC removal operation and transient errors recover automatically', async t => {
  const f = await fixture(t);
  await f.runtime.execute({ action: 'settings', scope: 'user', set: { prMessage: 'A custom default.' } });
  await f.runtime.execute({ action: 'settings', scope: 'user', unset: ['prMessage'] });
  assert.equal(Object.hasOwn((await f.runtime.execute({ action: 'settings', scope: 'user' })).overrides, 'prMessage'), false);
  f.data.failures = 1;
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
  assert.ok(f.data.calls >= 3);
});

test('a failed runtime refresh does not poison later restarts', async t => {
  const f = await fixture(t);
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
  const { state } = (await f.runtime.execute({ action: 'status' })).paths;
  const backup = `${state}.test-backup`;
  await rename(state, backup);
  await mkdir(state);
  try {
    await assert.rejects(f.runtime.refresh(), /regular.*file|directory/i);
  } finally {
    await rm(state, { recursive: true });
    await rename(backup, state);
  }
  const calls = f.data.calls;
  await f.runtime.refresh();
  await until(() => f.data.calls > calls);
});

test('observeSessionMcpRecovery handles all recovery events, ignores non-successes, bounds maps, and unsubscribes', () => {
  const listeners = new Map();
  const session = {
    on(eventType, handler) {
      if (!listeners.has(eventType)) listeners.set(eventType, new Set());
      listeners.get(eventType).add(handler);
      return () => { listeners.get(eventType)?.delete(handler); };
    },
    emit(eventType, data) {
      for (const handler of listeners.get(eventType) ?? []) handler({ type: eventType, data });
    },
  };
  const recovered = [];
  const dispose = observeSessionMcpRecovery(session, (serverName, source) => recovered.push([serverName, source]));

  session.emit('mcp.oauth_required', { requestId: 'r1', serverName: 'ado-remote' });
  session.emit('mcp.oauth_completed', { requestId: 'r1', outcome: 'cancelled' });
  session.emit('mcp.oauth_required', { requestId: 'r2', serverName: 'ado-remote' });
  session.emit('mcp.oauth_completed', { requestId: 'r2', outcome: 'token' });
  session.emit('mcp.oauth_recovery_completed', { serverName: 'ado-remote', outcome: 'failed' });
  session.emit('mcp.oauth_recovery_completed', { serverName: 'ado-remote', outcome: 'succeeded' });
  session.emit('session.mcp_server_status_changed', { serverName: 'ado-remote', status: 'failed' });
  session.emit('session.mcp_server_status_changed', { serverName: 'ado-remote', status: 'connected' });
  session.emit('session.mcp_server_tools_loaded', { serverName: 'ado-remote', toolCount: 2 });
  session.emit('tool.execution_start', { toolCallId: 't1', mcpServerName: 'ado-remote' });
  session.emit('tool.execution_complete', { toolCallId: 't1', success: false });
  session.emit('tool.execution_start', { toolCallId: 't2', mcpServerName: 'ado-remote' });
  session.emit('tool.execution_complete', { toolCallId: 't2', success: true });

  // Eviction test (>64 OAuth requests evicts oldest).
  for (let i = 0; i < 70; i++) session.emit('mcp.oauth_required', { requestId: `evict-${i}`, serverName: 'ado-remote' });
  session.emit('mcp.oauth_completed', { requestId: 'evict-0', outcome: 'token' });
  session.emit('mcp.oauth_completed', { requestId: 'evict-69', outcome: 'token' });

  assert.deepEqual(recovered, [
    ['ado-remote', 'oauth'],
    ['ado-remote', 'oauth'],
    ['ado-remote', 'reconnect'],
    ['ado-remote', 'reconnect'],
    ['ado-remote', 'tool'],
    ['ado-remote', 'oauth'],
  ]);

  dispose();
  session.emit('session.mcp_server_tools_loaded', { serverName: 'ado-remote', toolCount: 2 });
  assert.equal(recovered.length, 6);
});

test('runtime suppresses owning-session comment and vote self-echoes but delivers subsequent external updates', async t => {
  const f = await fixture(t);
  await f.runtime.execute({ action: 'watch_pr', url });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');

  // Owning session posts a comment and casts Approved via ado-remote write tools.
  f.session.emit('tool.execution_start', {
    toolCallId: 'w-comment', mcpConfigServerName: 'ado-remote', mcpToolName: 'repo_pull_request_thread_write',
    arguments: { orgName: 'example-org', project: 'sample-project', repositoryId: 'sample-repo', pullRequestId: 1, action: 'create', content: 'Session comment', status: 'Closed' },
  });
  f.data.threads.push({
    id: 700, status: 'Closed',
    comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'Session comment', publishedDate: '2026-01-01T00:00:00Z' }],
  });
  f.session.emit('tool.execution_complete', {
    toolCallId: 'w-comment', success: true,
    result: { content: JSON.stringify({ id: 700, status: 'Closed', comments: [{ id: 1, content: 'Session comment' }] }) },
  });

  f.session.emit('tool.execution_start', {
    toolCallId: 'w-vote', mcpServerName: 'ado-remote', toolName: 'ado-remote-repo_pull_request_write',
    arguments: JSON.stringify({ orgName: 'example-org', project: 'sample-project', repositoryId: 'sample-repo', pullRequestId: 1, action: 'vote', vote: 'Approved' }),
  });
  f.data.pr.reviewers = [{ id: 'rev-1', displayName: 'Reviewer 1', vote: 10 }];
  f.data.threads.push({
    id: 701, status: 'Unknown', properties: { CodeReviewThreadType: 'VoteUpdate' },
    comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'Reviewer 1 voted 10', publishedDate: '2026-01-01T00:00:01Z' }],
  });
  f.session.emit('tool.execution_complete', {
    toolCallId: 'w-vote', success: true,
    result: { content: "Successfully cast vote 'Approved' on PR #1." },
  });

  const callsAfterWrites = f.data.calls;
  await until(() => f.data.calls >= callsAfterWrites + 2);
  assert.equal(f.data.notices.length, 0);
  assert.equal((await f.runtime.execute({ action: 'events' })).events.length, 0);

  // Later manual comment in browser by the same author still triggers a queued notice.
  f.data.threads[0].comments.push({
    id: 2, author: { displayName: 'Reviewer 1' }, content: 'Manual browser reply', publishedDate: '2026-01-01T00:05:00Z',
  });
  await until(() => f.data.notices.length === 1);
  const events = await f.runtime.execute({ action: 'events' });
  assert.equal(events.events[0].changes[0].content, 'Manual browser reply');
});

test('observeSessionMcpWrites isolates write tracking from other MCP servers, skips invalid args, and unsubscribes', () => {
  const listeners = new Map();
  const session = {
    on(eventType, handler) {
      if (!listeners.has(eventType)) listeners.set(eventType, new Set());
      listeners.get(eventType).add(handler);
      return () => { listeners.get(eventType)?.delete(handler); };
    },
    emit(eventType, data) {
      for (const handler of listeners.get(eventType) ?? []) handler({ type: eventType, data });
    },
  };
  const starts = [];
  const completes = [];
  const dispose = observeSessionMcpWrites(session, {
    toolNames: ['repo_pull_request_write'],
    onWriteStart: entry => starts.push(entry),
    onWriteComplete: entry => completes.push(entry),
  });

  // Start one ADO write, then flood 150 calls on another MCP server: must not evict the ADO write.
  session.emit('tool.execution_start', {
    toolCallId: 'ado-1', mcpConfigServerName: 'ado-remote', mcpToolName: 'repo_pull_request_write',
    arguments: JSON.stringify({ orgName: 'example-org', action: 'vote', pullRequestId: 1, vote: 'Approved' }),
  });
  for (let i = 0; i < 150; i++) {
    session.emit('tool.execution_start', {
      toolCallId: `other-${i}`, mcpConfigServerName: 'other-mcp', mcpToolName: 'read_data', arguments: { id: i },
    });
  }
  // Unparseable arguments must skip both onWriteStart and onWriteComplete.
  session.emit('tool.execution_start', {
    toolCallId: 'bad-args', mcpConfigServerName: 'ado-remote', mcpToolName: 'repo_pull_request_write',
    arguments: '{not-json',
  });
  session.emit('tool.execution_complete', { toolCallId: 'bad-args', success: true, result: { content: 'ok' } });
  session.emit('tool.execution_complete', { toolCallId: 'ado-1', success: true, result: { content: 'ok' } });

  assert.equal(starts.length, 1);
  assert.equal(starts[0].toolCallId, 'ado-1');
  assert.equal(completes.length, 1);
  assert.equal(completes[0].args.vote, 'Approved');

  dispose();
  session.emit('tool.execution_start', {
    toolCallId: 'ado-2', mcpConfigServerName: 'ado-remote', mcpToolName: 'repo_pull_request_write',
    arguments: { orgName: 'example-org', action: 'vote', pullRequestId: 1, vote: 'Approved' },
  });
  assert.equal(starts.length, 1);
});

test('reload monitor queues one system notice on version change, handles receipt errors quietly, and disposes cleanly', async t => {
  const receiptDir = await mkdtemp(join(tmpdir(), 'pr-watch-receipt-'));
  t.after(() => rm(receiptDir, { recursive: true }));
  const versionFile = join(receiptDir, 'installed.json');
  await writeFile(versionFile, `${JSON.stringify({ version: '0.1.4' })}\n`);
  const f = await fixture(t, { versionFile, loadedVersion: '0.1.4', reloadPollIntervalMs: 50 });

  await sleep(140);
  assert.equal(f.data.notices.length, 0);
  assert.equal(f.data.timeline.length, 0);

  // Version change queues exactly one system enqueue notice (deduplicated across subsequent ticks).
  await writeFile(versionFile, `${JSON.stringify({ version: '0.1.5' })}\n`);
  await until(() => f.data.notices.length === 1);
  assert.equal(f.data.notices[0].source, 'system');
  assert.equal(f.data.notices[0].mode, 'enqueue');
  assert.match(f.data.notices[0].prompt, /extensions_reload/);
  await sleep(140);
  assert.equal(f.data.notices.length, 1);

  // Malformed receipt logs diagnostics and emits only one deduplicated warning across persistent failures.
  await writeFile(versionFile, '{invalid-json');
  await until(() => f.data.timeline.length === 1);
  assert.match(f.data.timeline[0].message, /update check failed/i);
  await sleep(160);
  assert.equal(f.data.timeline.length, 1);

  // Closing cleanly disposes the reload monitor even while receipts are failing.
  await f.runtime.close();
  await writeFile(versionFile, `${JSON.stringify({ version: '0.1.6' })}\n`);
  await sleep(140);
  assert.equal(f.data.notices.length, 1);
});
