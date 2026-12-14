import assert from 'node:assert/strict';
import test from 'node:test';
import { hashCommentContent, parseOwnWriteReceipts, parseTarget } from '../src/ado.mjs';
import { createOwnWriteTracker, receiptTtlForPollInterval } from '../src/receipts.mjs';

const prWatch = {
  id: 'watch-pr-1',
  kind: 'pr',
  target: parseTarget('pr', 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/42'),
};
const repoWatchA = {
  id: 'watch-repo-a',
  kind: 'repo',
  target: parseTarget('repo', 'https://dev.azure.com/example-org/sample-project/_git/repo-a'),
};
const repoWatchB = {
  id: 'watch-repo-b',
  kind: 'repo',
  target: parseTarget('repo', 'https://dev.azure.com/example-org/sample-project/_git/repo-b'),
};
const baseArgs = { orgName: 'example-org', project: 'sample-project', repositoryId: 'sample-repo', pullRequestId: 42 };

test('matches all 5 receipt kinds and only mutates tracker state when commit() runs', () => {
  let time = 1_000;
  const tracker = createOwnWriteTracker({ now: () => time });
  const reviewerGuid = '00000000-0000-4000-8000-000000000011';
  tracker.recordWriteComplete('ado-remote', 'w1', [
    ...parseOwnWriteReceipts('repo_pull_request_thread_write', {
      ...baseArgs, action: 'update', threadId: 10, commentId: 2, content: 'Edited text',
    }, { content: JSON.stringify({ content: 'Edited text' }) }),
    ...parseOwnWriteReceipts('repo_pull_request_thread_write', {
      ...baseArgs, action: 'reply', threadId: 10, content: 'Reply text', status: 'Fixed',
    }, { content: JSON.stringify({ comment: { id: 3, content: 'Reply text' }, status: 'Fixed' }) }),
    ...parseOwnWriteReceipts('repo_pull_request_write', {
      ...baseArgs, action: 'update_reviewers', reviewerAction: 'add', reviewerIds: ['alice@example.com'],
    }, { content: JSON.stringify([{ id: reviewerGuid, displayName: 'Alice' }]) }),
    ...parseOwnWriteReceipts('repo_pull_request_write', {
      ...baseArgs, action: 'update', isDraft: false, status: 'Abandoned',
    }, { content: '{}' }),
  ]);

  const prEvents = [
    { type: 'comment', action: 'edited', threadId: 10, commentId: 2, author: 'Alice', content: 'Edited text' },
    { type: 'comment', action: 'added', threadId: 10, commentId: 3, author: 'Alice', content: 'Reply text' },
    { type: 'thread', threadId: 10, before: 'active', after: 'fixed' },
    { type: 'review', reviewer: 'Alice', reviewerId: reviewerGuid, before: 'not a reviewer', after: 'no vote' },
    { type: 'lifecycle', field: 'draft', before: true, after: false },
    { type: 'lifecycle', field: 'status', before: 'active', after: 'abandoned' },
  ];

  // Preparing without calling commit() simulates a failed or stale-revision state.update.
  const dryRun = tracker.prepareFilter(prWatch, 'ado-remote', prEvents, { pollIntervalMs: 300_000, pollStartedAt: time });
  assert.equal(dryRun.events.length, 0);
  assert.equal(dryRun.suppressed, 6);

  // Receipts remain intact until commit() is called.
  const committedRun = tracker.prepareFilter(prWatch, 'ado-remote', prEvents, { pollIntervalMs: 300_000, pollStartedAt: time });
  assert.equal(committedRun.events.length, 0);
  assert.equal(committedRun.suppressed, 6);
  committedRun.commit();

  // After commit(), matched receipts are consumed.
  const afterCommit = tracker.prepareFilter(prWatch, 'ado-remote', prEvents, { pollIntervalMs: 300_000, pollStartedAt: time });
  assert.equal(afterCommit.events.length, 6);
  assert.equal(afterCommit.suppressed, 0);
});

test('unpinned vote receipts fail open on concurrent same-vote reviewers and expire after 1 poll or baseline', () => {
  let time = 1_000;
  const tracker = createOwnWriteTracker({ now: () => time });

  // Pre-baseline vote expires when the baseline checkpoint commits.
  tracker.recordWriteComplete('ado-remote', 'pre-base', parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'vote', vote: 'Approved',
  }, { content: 'ok' }));
  time += 500;
  const baseline = tracker.prepareFilter(prWatch, 'ado-remote', [], {
    pollIntervalMs: 300_000, isBaseline: true, pollStartedAt: time,
  });
  baseline.commit();
  const externalAfterBaseline = tracker.prepareFilter(prWatch, 'ado-remote', [
    { type: 'review', reviewer: 'External', reviewerId: '00000000-0000-4000-8000-000000000099', before: 'no vote', after: 'approved' },
  ], { pollIntervalMs: 300_000, pollStartedAt: time + 1_000 });
  assert.equal(externalAfterBaseline.events.length, 1);

  // Concurrent same-vote reviewers fail open (neither suppressed) and retire the ambiguous unpinned receipt.
  time += 5_000;
  tracker.recordWriteComplete('ado-remote', 'vote-ambig', parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'vote', vote: 'Approved',
  }, { content: 'ok' }));
  const ambigEvents = [
    { type: 'review', reviewer: 'A', reviewerId: '00000000-0000-4000-8000-000000000001', before: 'no vote', after: 'approved' },
    { type: 'review', reviewer: 'B', reviewerId: '00000000-0000-4000-8000-000000000002', before: 'no vote', after: 'approved' },
  ];
  const ambig = tracker.prepareFilter(prWatch, 'ado-remote', ambigEvents, { pollIntervalMs: 300_000, pollStartedAt: time });
  assert.equal(ambig.events.length, 2);
  assert.equal(ambig.suppressed, 0);
  ambig.commit();

  // Retired receipt cannot swallow a single vote on the next poll.
  const nextSingle = tracker.prepareFilter(prWatch, 'ado-remote', [ambigEvents[0]], { pollIntervalMs: 300_000, pollStartedAt: time + 1_000 });
  assert.equal(nextSingle.events.length, 1);

  // Idempotent re-vote (0 diff on poll 1) expires after 1 poll (not 2).
  time += 5_000;
  tracker.recordWriteComplete('ado-remote', 'vote-noop', parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'vote', vote: 'Approved',
  }, { content: 'ok' }));
  const poll1 = tracker.prepareFilter(prWatch, 'ado-remote', [], { pollIntervalMs: 300_000, pollStartedAt: time });
  poll1.commit();
  const poll2 = tracker.prepareFilter(prWatch, 'ado-remote', [ambigEvents[0]], { pollIntervalMs: 300_000, pollStartedAt: time + 1_000 });
  assert.equal(poll2.events.length, 1);

  // A pinned reviewer-add receipt (before: 'not a reviewer') never swallows an approval withdrawal (before: 'approved').
  const revId = '00000000-0000-4000-8000-000000000012';
  tracker.recordWriteComplete('ado-remote', 'add-rev', parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'update_reviewers', reviewerAction: 'add', reviewerIds: [revId],
  }, { content: '[]' }));
  const withdrawal = tracker.prepareFilter(prWatch, 'ado-remote', [
    { type: 'review', reviewer: 'Existing', reviewerId: revId, before: 'approved', after: 'no vote' },
  ], { pollIntervalMs: 300_000, pollStartedAt: time + 2_000 });
  assert.equal(withdrawal.events.length, 1);
});

test('GUID repositoryId receipts track polls per watch so unrelated repo watches cannot age them out', () => {
  let time = 1_000;
  const tracker = createOwnWriteTracker({ now: () => time });
  tracker.recordWriteComplete('ado-remote', 'create-pr', parseOwnWriteReceipts('repo_pull_request_write', {
    orgName: 'example-org', repositoryId: '00000000-0000-4000-8000-0000000000aa', action: 'create', isDraft: false,
  }, { content: JSON.stringify({ pullRequestId: 77 }) }));

  // Unrelated repoWatchA polls 3 times without seeing PR #77.
  for (let i = 0; i < 3; i++) {
    time += 1_000;
    tracker.prepareFilter(repoWatchA, 'ado-remote', [], { pollIntervalMs: 300_000, pollStartedAt: time }).commit();
  }

  // Intended repoWatchB still matches and suppresses PR #77 on its first poll.
  const filtered = tracker.prepareFilter(repoWatchB, 'ado-remote', [
    { type: 'published', id: 77, title: 'Created by session', status: 'active', isDraft: false },
  ], { pollIntervalMs: 300_000, pollStartedAt: time });
  assert.equal(filtered.events.length, 0);
  assert.equal(filtered.suppressed, 1);
  filtered.commit();
});

test('receipt TTL scales with pollIntervalMs above 15 minutes and enforces bounds and cleanup', () => {
  assert.equal(receiptTtlForPollInterval(300_000), 15 * 60_000);
  assert.equal(receiptTtlForPollInterval(3_600_000), 7_200_000);
  assert.equal(receiptTtlForPollInterval(20 * 3_600_000), 24 * 60 * 60_000);

  let time = 0;
  const tracker = createOwnWriteTracker({ now: () => time });
  tracker.setWatchTtl(prWatch.id, 3_600_000);
  tracker.setWatchTtl(repoWatchA.id, 300_000);
  tracker.recordWriteComplete('ado-remote', 'w-long', parseOwnWriteReceipts('repo_pull_request_thread_write', {
    ...baseArgs, action: 'create', content: 'Long interval comment',
  }, { content: JSON.stringify({ id: 500, comments: [{ id: 1, content: 'Long interval comment' }] }) }));

  // 45 minutes later, a sibling 5-minute watch polls, then the 60-minute watch polls and still suppresses its write.
  time += 45 * 60_000;
  tracker.prepareFilter(repoWatchA, 'ado-remote', [], { pollIntervalMs: 300_000, pollStartedAt: time }).commit();
  const filtered = tracker.prepareFilter(prWatch, 'ado-remote', [
    { type: 'comment', action: 'added', threadId: 500, commentId: 1, author: 'Alice', content: 'Long interval comment' },
  ], { pollIntervalMs: 3_600_000, pollStartedAt: time });
  assert.equal(filtered.events.length, 0);
  assert.equal(filtered.suppressed, 1);

  // Cap at 128 own-writes and 64 in-flight writes, plus clearServer cleanup.
  for (let i = 1; i <= 140; i++) {
    tracker.recordWriteComplete('ado-remote', `cap-${i}`, [{
      target: { org: 'example-org', project: 'sample-project', repository: 'sample-repo', pullRequestId: 42, watchKind: 'pr' },
      kind: 'comment', action: 'added', threadId: i, commentId: 1, contentHash: hashCommentContent(`msg-${i}`),
    }]);
  }
  const evicted = tracker.prepareFilter(prWatch, 'ado-remote', [
    { type: 'comment', action: 'added', threadId: 1, commentId: 1, author: 'Alice', content: 'msg-1' },
    { type: 'comment', action: 'added', threadId: 140, commentId: 1, author: 'Alice', content: 'msg-140' },
  ], { pollIntervalMs: 3_600_000, pollStartedAt: time });
  assert.deepEqual(evicted.events.map(e => e.threadId), [1]);

  tracker.recordWriteStart('ado-remote', 'flight-1', { org: 'example-org', project: 'sample-project', repository: 'sample-repo', pullRequestId: 42, watchKind: 'pr' });
  assert.equal(tracker.hasInFlightWrite('ado-remote', prWatch), true);
  tracker.clearServer('ado-remote');
  assert.equal(tracker.hasInFlightWrite('ado-remote', prWatch), false);
});
