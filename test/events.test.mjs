import assert from 'node:assert/strict';
import test from 'node:test';
import { pullRequestChanges, repositoryChanges } from '../src/events.mjs';
import { defaults, validateSettings } from '../src/settings.mjs';

const pr = (overrides = {}) => ({
  id: 1, url: 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1',
  title: 'Sample change', status: 'active', isDraft: false, head: 'old-head',
  reviewers: [{ id: 'reviewer-1', name: 'Reviewer 1', vote: 0 }],
  threads: [{ id: 2, status: 'active', comments: [{ id: 3, author: 'Reviewer 1', content: 'Original comment', deleted: false }] }],
  ...overrides,
});

test('PR baseline and unchanged polls do not replay history', () => {
  assert.deepEqual(pullRequestChanges(undefined, pr(), defaults.events).events, []);
  assert.deepEqual(pullRequestChanges(pr(), pr(), defaults.events).events, []);
});

test('detects approvals, comment edits, commits, lifecycle, and resolved review threads together', () => {
  const next = pr({
    status: 'abandoned', isDraft: true, head: 'new-head',
    reviewers: [{ id: 'reviewer-1', name: 'Reviewer 1', vote: 10 }],
    threads: [{ id: 2, status: 'fixed', comments: [
      { id: 3, author: 'Reviewer 1', content: 'Edited comment', deleted: false },
      { id: 4, author: 'Reviewer 2', content: 'New reply', deleted: false },
    ] }],
  });
  const result = pullRequestChanges(pr(), next, defaults.events);
  assert.deepEqual(result.events.map(event => event.type), ['lifecycle', 'lifecycle', 'commits', 'review', 'thread', 'comment', 'comment']);
  assert.equal(result.events[3].after, 'approved');
  assert.deepEqual(result.events.filter(event => event.type === 'comment').map(event => event.action), ['edited', 'added']);
  assert.deepEqual(pullRequestChanges(result.checkpoint, next, defaults.events).events, []);
});

test('honors event selection, vote resets, reviewer removal, and source rewrites', () => {
  const before = pr({ reviewers: [{ id: 'reviewer-1', name: 'Reviewer 1', vote: 10 }] });
  assert.deepEqual(pullRequestChanges(before, pr(), ['comments']).events, []);
  assert.equal(pullRequestChanges(before, pr(), ['reviews']).events[0].after, 'no vote');
  assert.equal(pullRequestChanges(before, pr({ reviewers: [] }), ['reviews']).events[0].after, 'removed');
  assert.equal(pullRequestChanges(before, pr({ head: 'rewritten-head' }), ['commits']).events[0].after, 'rewritten-head');
});

test('ignores Azure DevOps system audit threads while still delivering human or bot comments with unknown status', () => {
  const before = pr();
  const next = pr({
    reviewers: [{ id: 'reviewer-1', name: 'Reviewer 1', vote: 10 }],
    threads: [
      ...before.threads,
      { id: 99, status: 'unknown', system: true, comments: [{ id: 1, author: 'Reviewer 1', content: 'Reviewer 1 voted 10', deleted: false }] },
      { id: 100, status: 'unknown', system: true, comments: [{ id: 1, author: 'Reviewer 1', content: 'Policy status has been updated', deleted: false }] },
      { id: 101, status: 'unknown', comments: [{ id: 1, author: 'Bot', content: 'Automated build report', deleted: false }] },
    ],
  });
  const result = pullRequestChanges(before, next, defaults.events);
  assert.deepEqual(result.events.map(event => [event.type, event.threadId ?? null]), [['review', null], ['comment', 101]]);
});

test('repo baseline ignores existing published PRs but detects drafts first published later once', () => {
  const baseline = repositoryChanges(undefined, [pr(), pr({ id: 2, isDraft: true })]);
  assert.deepEqual(baseline.events, []);
  const next = repositoryChanges(baseline.checkpoint, [pr(), pr({ id: 2 }), pr({ id: 3, isDraft: true }), pr({ id: 4 })]);
  assert.deepEqual(next.events.map(event => event.id), [2, 4]);
  assert.deepEqual(repositoryChanges(next.checkpoint, [pr({ id: 2 }), pr({ id: 4 })]).events, []);
  assert.deepEqual(repositoryChanges(next.checkpoint, [pr({ id: 1 })]).events, []);
});

test('every configured default accepts an override and invalid settings fail clearly', () => {
  validateSettings(defaults);
  validateSettings({ pollIntervalMs: 1_000, prMessage: 'Run the configured action.', events: [] });
  assert.throws(() => validateSettings({ pageSize: 101 }), /at most 100/);
  assert.throws(() => validateSettings({ pollIntervalMs: 0 }), /positive integer/);
  assert.throws(() => validateSettings({ pollIntervalMs: 2_147_483_648 }), /at most 2147483647/);
  assert.throws(() => validateSettings({ unknown: true }), /Unknown setting/);
});
