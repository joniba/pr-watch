export const setupUrl = 'https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server';
export const unavailableMessage = `\u{1f534} PR Watch is not running: Azure DevOps MCP is unavailable. Setup guide: ${setupUrl}`;
export const authPausedMessage = '\u{1f534} PR Watch is paused: Azure DevOps MCP authentication expired. It will re-check automatically and resume once Azure DevOps is signed in.';
export const adoTools = Object.freeze(['repo_pull_request', 'repo_pull_request_thread']);

function payload(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  if (!Array.isArray(result?.content)) return result;
  const content = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  if (!content) throw new TypeError('Azure DevOps MCP returned no JSON data.');
  return JSON.parse(content);
}

export function isAuthenticationError(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if ([401, '401', 'UNAUTHORIZED', 'ERR_MCP_AUTH_REQUIRED'].includes(current.code)) return true;
    const message = [
      current.message,
      ...(Array.isArray(current.content) ? current.content.filter(item => item.type === 'text').map(item => item.text) : []),
    ].filter(value => typeof value === 'string').join(' ');
    if (/\b(unauthorized|authentication (?:required|failed)|please sign[\s-]?in|sign[\s-]?in (?:required|failed|expired)|login required|invalid_token|AADSTS\d+|token.{0,30}expired|oauth\s+(?:error|failed|required|expired|token))\b/i.test(message)) return true;
  }
  return false;
}

export function parseTarget(kind, text) {
  if (!['pr', 'repo'].includes(kind)) throw new TypeError('Watch kind must be pr or repo.');
  const url = new URL(text);
  let parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let org;
  if (url.protocol === 'https:' && url.hostname === 'dev.azure.com') {
    [org, ...parts] = parts;
  } else if (url.protocol === 'https:' && /^[^.]+\.visualstudio\.com$/i.test(url.hostname)) {
    org = url.hostname.split('.')[0];
    if (parts[0]?.toLowerCase() === 'defaultcollection') parts = parts.slice(1);
  }
  const [project, git, repository, marker, number, ...extra] = parts;
  const pullRequestId = Number(number);
  if (!org || !project || git?.toLowerCase() !== '_git' || !repository || extra.length
      || (kind === 'repo' && marker !== undefined)
      || (kind === 'pr' && (marker?.toLowerCase() !== 'pullrequest'
        || !/^[1-9]\d*$/.test(number ?? '') || !Number.isSafeInteger(pullRequestId)))) {
    throw new TypeError('Use an Azure DevOps repository URL or a pull request URL matching the watch kind.');
  }
  const repositoryUrl = `https://dev.azure.com/${[org, project, '_git', repository].map(encodeURIComponent).join('/')}`;
  return {
    org, project, repository,
    ...(kind === 'pr' ? { pullRequestId } : {}),
    url: kind === 'pr' ? `${repositoryUrl}/pullrequest/${pullRequestId}` : repositoryUrl,
  };
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Azure DevOps returned an invalid ${label}.`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== 'string') throw new TypeError(`Azure DevOps omitted ${label}.`);
  return value;
}

function integer(value, label) {
  if (!Number.isSafeInteger(value)) throw new TypeError(`Azure DevOps returned an invalid ${label}.`);
  return value;
}

function prSummary(value, target) {
  const pr = object(value, 'pull request');
  if (typeof pr.isDraft !== 'boolean') throw new TypeError('Azure DevOps omitted the PR draft state.');
  const id = integer(pr.pullRequestId, 'PR ID');
  return {
    id,
    url: `${target.url.replace(/\/pullrequest\/\d+$/i, '')}/pullrequest/${id}`,
    title: text(pr.title, 'PR title'),
    status: text(pr.status, 'PR status').toLowerCase(),
    isDraft: pr.isDraft,
  };
}

export function createAdoReader(invoke) {
  async function pages(toolName, args, pageSize, signal) {
    const result = [];
    const seen = new Set();
    for (let skip = 0; ; skip += pageSize) {
      signal?.throwIfAborted();
      const page = payload(await invoke(toolName, { ...args, skip, top: pageSize }, { signal }));
      if (!Array.isArray(page)) throw new TypeError(`Azure DevOps returned an invalid ${toolName} list.`);
      const signature = JSON.stringify(page.map(item => item?.pullRequestId ?? item?.id));
      if (page.length && seen.has(signature)) throw new Error('Azure DevOps pagination made no progress.');
      seen.add(signature);
      result.push(...page);
      if (page.length < pageSize) return result;
    }
  }

  function args(target) {
    return { orgName: target.org, project: target.project, repositoryId: target.repository };
  }

  return {
    async repository(target, settings, signal) {
      const values = await pages('repo_pull_request', {
        ...args(target), action: 'list', status: 'Active',
      }, settings.pageSize, signal);
      return values.map(value => prSummary(value, target));
    },

    async pullRequest(target, settings, signal) {
      const base = { ...args(target), pullRequestId: target.pullRequestId };
      const pr = object(payload(await invoke('repo_pull_request', { ...base, action: 'get' }, { signal })), 'pull request');
      const summary = prSummary(pr, target);
      if (!Array.isArray(pr.reviewers)) throw new TypeError('Azure DevOps omitted PR reviewers.');
      const reviewers = pr.reviewers.map(reviewer => ({
        id: text(reviewer.id, 'reviewer ID'),
        name: text(reviewer.displayName, 'reviewer name'),
        vote: integer(reviewer.vote, 'reviewer vote'),
      })).sort((a, b) => a.id.localeCompare(b.id));
      const threads = settings.events.includes('comments') || settings.events.includes('reviews')
        ? await pages('repo_pull_request_thread', { ...base, action: 'list' }, settings.pageSize, signal)
        : [];
      return {
        ...summary,
        head: pr.lastMergeSourceCommit?.commitId ?? null,
        reviewers,
        threads: threads.map(thread => {
          if (!Array.isArray(thread.comments)) throw new TypeError('Azure DevOps omitted thread comments.');
          return {
            id: integer(thread.id, 'thread ID'),
            status: String(thread.status ?? 'unknown').toLowerCase(),
            comments: thread.comments.map(comment => ({
              id: integer(comment.id, 'comment ID'),
              author: text(comment.author?.displayName, 'comment author'),
              content: text(comment.content ?? (comment.isDeleted ? '' : undefined), 'comment content'),
              updated: text(comment.lastContentUpdatedDate ?? comment.lastUpdatedDate ?? comment.publishedDate, 'comment date'),
              deleted: comment.isDeleted === true,
            })).sort((a, b) => a.id - b.id),
          };
        }).sort((a, b) => a.id - b.id),
      };
    },
  };
}
