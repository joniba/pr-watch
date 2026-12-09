import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { attachPrWatch } from '../src/runtime.mjs';

const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';

async function until(check, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail('Timed out waiting for the runtime.');
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pr-watch-test-'));
  const data = {
    connected: true, calls: 0, authFailure: false, failures: 0,
    pr: { pullRequestId: 1, title: 'External PR', status: 'Active', isDraft: false, reviewers: [], lastMergeSourceCommit: { commitId: 'old-head' } },
    repository: [{ pullRequestId: 1, title: 'Existing PR', status: 'Active', isDraft: false }],
    notices: [], timeline: [],
  };
  const session = {
    sessionId: 'fixture-session',
    async log(message, options) { data.timeline.push({ message, ...options }); },
    async send(message) { data.notices.push(message); return `message-${data.notices.length}`; },
    rpc: { mcp: {
      async listConfigured() {
        return { servers: [{ name: 'ado-remote', enabled: true, live: { status: data.connected ? 'connected' : 'failed', toolsLoaded: true } }] };
      },
      async listTools() { return { tools: [{ name: 'repo_pull_request' }, { name: 'repo_pull_request_thread' }] }; },
      async callTool({ toolName, arguments: args }) {
        data.calls++;
        if (data.failures-- > 0) throw Object.assign(new Error('Temporary network error'), { code: 'ETIMEDOUT' });
        if (data.authFailure) return { isError: true, content: [{ type: 'text', text: 'Authentication required; token=synthetic-fixture-value' }] };
        const value = toolName === 'repo_pull_request_thread' ? []
          : args.action === 'list' ? data.repository : data.pr;
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      },
    } },
  };
  let runtime = await attachPrWatch(session, { home });
  t.after(async () => { await runtime.close(); await rm(home, { recursive: true }); });
  await runtime.execute({
    action: 'settings', scope: 'session',
    set: { pollIntervalMs: 1_000, retryIntervalMs: 1_000, maxRetryIntervalMs: 1_000 },
  });
  return {
    data, home, session,
    get runtime() { return runtime; },
    async restore() { await runtime.close(); runtime = await attachPrWatch(session, { home }); },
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

test('authentication failure blocks repeated live calls until explicit retry', async t => {
  const f = await fixture(t);
  f.data.authFailure = true;
  const { watchId } = await f.runtime.execute({ action: 'watch_pr', url });
  await until(() => f.data.calls === 1);
  await sleep(2_200);
  assert.equal(f.data.calls, 1);
  const status = await f.runtime.execute({ action: 'status' });
  assert.equal(status.watches[0].status, 'waiting');
  const logs = await readdir(status.paths.logs);
  assert.ok(logs.some(file => file.endsWith('.jsonl')));
  const records = (await readFile(join(status.paths.logs, logs.find(file => file.endsWith('.jsonl'))), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.ok(records.some(record => record.event === 'watch.failed'));
  assert.match(JSON.stringify(records), /Authentication required/);
  assert.doesNotMatch(JSON.stringify(records), /synthetic-fixture-value/);
  f.data.authFailure = false;
  await f.runtime.execute({ action: 'retry', watchId });
  await until(async () => (await f.runtime.execute({ action: 'status' })).watches[0]?.status === 'active');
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
