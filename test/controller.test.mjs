import assert from 'node:assert/strict';
import test from 'node:test';
import { createController, initialState } from '../src/controller.mjs';

const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';
const fixture = () => ({
  pullRequestId: 1, title: 'External PR title', status: 'Active', isDraft: false,
  reviewers: [], lastMergeSourceCommit: { commitId: 'old-head' },
});

function harness() {
  let saved = initialState();
  let time = 0;
  let sequence = 0;
  let global = {};
  const notices = [], reports = [], records = [];
  const context = {
    snapshot: fixture(), threads: [], availability: 'ready', calls: 0, failure: undefined,
  };
  const state = {
    async read() { return structuredClone(saved); },
    async update(update) { saved = await update(structuredClone(saved)); return structuredClone(saved); },
  };
  const dependencies = {
    state,
    userSettings: {
      async read() { return global; },
      async update(set, unset) { global = { ...global, ...set }; for (const key of unset) delete global[key]; },
    },
    createMcpClient: () => ({
      async checkAvailability() { return { status: context.availability }; },
      async callTool(name) {
        context.calls++;
        if (context.failure) throw context.failure;
        if (name === 'repo_pull_request_thread') return structuredClone(context.threads);
        return structuredClone(context.snapshot);
      },
      resetAuthenticationBlock() { context.availability = 'ready'; },
    }),
    notifier: { async notify(id, message) { notices.push({ id, ...message }); return { status: 'accepted' }; } },
    async report(message, level) { reports.push({ message, level }); },
    async log(level, event, fields) { records.push({ level, event, fields }); },
    now: () => time, newId: () => `event-${++sequence}`,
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
