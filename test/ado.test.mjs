import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdoReader, isAuthenticationError, parseTarget } from '../src/ado.mjs';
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

test('reads PR fields, pages comments, and rejects incomplete snapshots instead of advancing them', async () => {
  const reader = createAdoReader(async (name, args) => {
    if (name === 'repo_pull_request') return {
      pullRequestId: 42, title: 'Sample PR', status: 'Active', isDraft: false,
      reviewers: [{ id: 'reviewer-1', displayName: 'Reviewer 1', vote: 5 }],
      lastMergeSourceCommit: { commitId: 'new-head' },
    };
    return args.skip === 0 ? [{
      id: 9, status: 'Active',
      comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'A comment', publishedDate: '2026-01-01T00:00:00Z' }],
    }] : [];
  });
  const result = await reader.pullRequest(target, { ...defaults, pageSize: 1 });
  assert.equal(result.reviewers[0].vote, 5);
  assert.equal(result.threads[0].comments[0].content, 'A comment');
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
