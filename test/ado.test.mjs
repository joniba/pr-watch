import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAdoReader, extractWriteTarget, isAuthenticationError,
  matchesWriteTarget, parseOwnWriteReceipts, parseTarget,
} from '../src/ado.mjs';
import { defaults } from '../src/settings.mjs';

const repositoryUrl = 'https://dev.azure.com/example-org/sample%20project/_git/sample-repo';
const target = parseTarget('pr', `${repositoryUrl}/pullrequest/42?_a=overview`);

test('parses repository and PR links including encoded names and legacy hosts', () => {
  assert.equal(target.project, 'sample project');
  assert.equal(target.pullRequestId, 42);
  assert.equal(target.url, `${repositoryUrl}/pullrequest/42`);
  assert.equal(parseTarget('repo', 'https://example-org.visualstudio.com/DefaultCollection/sample%20project/_git/sample-repo').url, repositoryUrl);
  assert.throws(() => parseTarget('repo', target.url), /matching the watch kind/);
  assert.throws(() => parseTarget('pr', repositoryUrl), /matching the watch kind/);
  assert.throws(() => parseTarget('repo', 'https://example.invalid/a/b/_git/c'), /Azure DevOps/);
});

test('pages repository PRs without model calls and preserves draft state', async () => {
  const calls = [];
  const reader = createAdoReader(async (name, args) => {
    calls.push({ name, args });
    return args.skip === 0
      ? [{ pullRequestId: 1, title: 'Published', status: 'Active', isDraft: false }]
      : [];
  });
  const result = await reader.repository(parseTarget('repo', repositoryUrl), { ...defaults, pageSize: 1 });
  assert.equal(result[0].isDraft, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.status, 'Active');
  assert.equal(calls[1].args.skip, 1);
});

test('reads PR fields, pages comments with includeProperties, marks system threads, and rejects incomplete snapshots', async () => {
  const threadCalls = [];
  const reader = createAdoReader(async (name, args) => {
    if (name === 'repo_pull_request') return {
      pullRequestId: 42, title: 'Sample PR', status: 'Active', isDraft: false,
      reviewers: [{ id: 'reviewer-1', displayName: 'Reviewer 1', vote: 5 }],
      lastMergeSourceCommit: { commitId: 'new-head' },
    };
    threadCalls.push(args);
    return args.skip === 0 ? [
      {
        id: 9, status: 'Active',
        comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'A comment', publishedDate: '2026-01-01T00:00:00Z' }],
        properties: { 'Microsoft.TeamFoundation.Discussion.UniqueID': 'abc' },
      },
      {
        id: 10, status: 'Unknown',
        comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'Reviewer 1 voted 5', publishedDate: '2026-01-01T00:00:01Z' }],
        properties: { CodeReviewThreadType: 'VoteUpdate' },
      },
      {
        id: 11, status: 'Unknown',
        comments: [{ id: 1, author: { displayName: 'Bot' }, content: 'Bot comment without status', publishedDate: '2026-01-01T00:00:02Z' }],
      },
      {
        id: 12, status: 'Unknown',
        threadContext: { filePath: '/src/app.mjs' },
        comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'Inline comment with unknown status', publishedDate: '2026-01-01T00:00:03Z' }],
        properties: { CodeReviewThreadType: 'Text' },
      },
      {
        id: 13, status: 'Unknown',
        comments: [{ id: 1, commentType: 'system', author: { displayName: 'TFS' }, content: 'Policy updated', publishedDate: '2026-01-01T00:00:04Z' }],
      },
      {
        id: 14, status: 'Unknown',
        comments: [{ id: 1, author: { displayName: 'TFS' }, content: 'Ref updated', publishedDate: '2026-01-01T00:00:05Z' }],
        properties: { CodeReviewThreadType: { $value: 'RefUpdate' } },
      },
    ] : [];
  });
  const result = await reader.pullRequest(target, { ...defaults, pageSize: 10 });
  assert.equal(threadCalls[0].includeProperties, true);
  assert.equal(result.reviewers[0].vote, 5);
  assert.equal(result.threads[0].comments[0].content, 'A comment');
  assert.deepEqual(
    result.threads.map(thread => [thread.id, thread.system === true]),
    [[9, false], [10, true], [11, false], [12, false], [13, true], [14, true]],
  );
  const malformed = createAdoReader(async () => ({ pullRequestId: 42, title: 'Missing state' }));
  await assert.rejects(malformed.pullRequest(target, defaults), /draft state/);
});

test('cancellation stops pagination and transient MCP failures propagate for retry', async () => {
  const controller = new AbortController();
  controller.abort();
  const reader = createAdoReader(async () => { throw new Error('Temporary connection failure'); });
  await assert.rejects(reader.repository(target, defaults, controller.signal), /abort/i);
  await assert.rejects(reader.repository(target, defaults), /Temporary connection/);
});

test('a provider ignoring pagination cannot trap the watcher in an infinite request loop', async () => {
  let calls = 0;
  const reader = createAdoReader(async () => {
    calls++;
    return [{ pullRequestId: 1, title: 'Published', status: 'Active', isDraft: false }];
  });
  await assert.rejects(reader.repository(target, { ...defaults, pageSize: 1 }), /no progress/);
  assert.equal(calls, 2);
});

test('authentication error classifier matches expired tokens and auth failures without false positives on repo names', () => {
  assert.equal(isAuthenticationError(new Error('Authentication failed: your access token has expired.')), true);
  assert.equal(isAuthenticationError(new Error('OAuth token expired')), true);
  assert.equal(isAuthenticationError(new Error('Please sign-in to continue')), true);
  assert.equal(isAuthenticationError(new Error('Repository oauth-service or sign-in-ui does not exist')), false);
});

test('parseOwnWriteReceipts extracts thread, comment, vote, lifecycle, and repo receipts and isolates watch kinds', () => {
  const baseArgs = { orgName: 'Example-Org', project: 'Sample Project', repositoryId: 'sample-repo', pullRequestId: 42 };
  const prWatch = { kind: 'pr', target: parseTarget('pr', 'https://dev.azure.com/example-org/sample%20project/_git/sample-repo/pullrequest/42') };
  const repoWatch = { kind: 'repo', target: parseTarget('repo', 'https://dev.azure.com/example-org/sample%20project/_git/sample-repo') };

  const created = parseOwnWriteReceipts('repo_pull_request_thread_write', {
    ...baseArgs, action: 'create', content: 'Line 1\r\nLine 2', status: 'Closed',
  }, { content: JSON.stringify({ id: 501, status: 'Closed', comments: [{ id: 1, content: 'Line 1\nLine 2' }] }) });
  assert.equal(created.length, 1);
  assert.equal(created[0].kind, 'comment');
  assert.equal(created[0].threadId, 501);
  assert.equal(created[0].commentId, 1);
  assert.equal(matchesWriteTarget(prWatch, created[0].target), true);
  assert.equal(matchesWriteTarget(repoWatch, created[0].target), false);

  const replied = parseOwnWriteReceipts('repo_pull_request_thread_write', {
    ...baseArgs, action: 'reply', threadId: 501, content: 'Verified fixed', status: 'Fixed',
  }, {
    detailedContent: 'non-json summary line',
    content: JSON.stringify({ comment: { id: 3, content: 'Verified fixed' }, status: 'Fixed' }),
  });
  assert.deepEqual(replied.map(r => r.kind), ['comment', 'thread']);
  assert.equal(replied[0].commentId, 3);
  assert.equal(replied[1].after, 'fixed');

  const emptyReply = parseOwnWriteReceipts('repo_pull_request_thread_write', {
    ...baseArgs, action: 'reply', threadId: 501,
  }, { content: '{}' });
  assert.deepEqual(emptyReply, []);

  const voted = parseOwnWriteReceipts('repo_pull_request_write', {
    orgName: 'example-org', repositoryId: '00000000-0000-4000-8000-000000000001', pullRequestId: 42,
    action: 'vote', vote: 'ApprovedWithSuggestions',
  }, { content: "Successfully cast vote 'ApprovedWithSuggestions' on PR #42." });
  assert.equal(voted.length, 1);
  assert.equal(voted[0].after, 'approved with suggestions');
  assert.equal(matchesWriteTarget(prWatch, voted[0].target), true);
  assert.equal(matchesWriteTarget(repoWatch, voted[0].target), false);

  const addedReviewers = parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'update_reviewers', reviewerAction: 'add', reviewerIds: ['reviewer@example.com'],
  }, { content: JSON.stringify([{ id: '00000000-0000-4000-8000-000000000002', displayName: 'Reviewer' }]) });
  assert.deepEqual(addedReviewers.map(r => ({ reviewerId: r.reviewerId, before: r.before, after: r.after })), [{
    reviewerId: '00000000-0000-4000-8000-000000000002', before: 'not a reviewer', after: 'no vote',
  }]);

  const unpinnedAdd = parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'update_reviewers', reviewerAction: 'add', reviewerIds: ['reviewer@example.com'],
  }, { content: 'Added 1 reviewer.' });
  assert.deepEqual(unpinnedAdd, []);

  const published = parseOwnWriteReceipts('repo_pull_request_write', {
    ...baseArgs, action: 'update', isDraft: false,
  }, { content: '{}' });
  assert.deepEqual(published.map(r => [r.kind, r.target.watchKind]), [['lifecycle', 'pr'], ['published', 'repo']]);
  assert.equal(matchesWriteTarget(repoWatch, published[1].target), true);
  assert.equal(matchesWriteTarget(prWatch, published[1].target), false);

  assert.equal(extractWriteTarget('repo_pull_request', baseArgs), null);
  assert.equal(extractWriteTarget('repo_pull_request_write', { ...baseArgs, action: 'create', isDraft: true }), null);
  assert.equal(extractWriteTarget('repo_pull_request_write', { ...baseArgs, action: 'update', title: 'Renamed' }), null);
});
