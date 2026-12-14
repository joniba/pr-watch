import { createHash } from 'node:crypto';
import { VOTE_LABELS } from './events.mjs';

export const setupUrl = 'https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server';
export const unavailableMessage = `\u{1f534} PR Watch is not running: Azure DevOps MCP is unavailable. Setup guide: ${setupUrl}`;
export const authPausedMessage = '\u{1f534} PR Watch is paused: Azure DevOps MCP authentication expired. It will re-check automatically and resume once Azure DevOps is signed in.';
export const adoTools = Object.freeze(['repo_pull_request', 'repo_pull_request_thread']);
export const adoWriteTools = Object.freeze(['repo_pull_request_thread_write', 'repo_pull_request_write']);

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VOTE_NAMES = new Map([...VOTE_LABELS.values()].map(label => [label.replaceAll(' ', ''), label]));

export function hashCommentContent(value) {
  if (typeof value !== 'string') return undefined;
  return createHash('sha256').update(value.replaceAll('\r\n', '\n')).digest('hex');
}

function parseJsonText(result) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [];
  if (typeof result.detailedContent === 'string' && result.detailedContent.trim()) {
    candidates.push(result.detailedContent);
  }
  if (typeof result.content === 'string' && result.content.trim()) {
    candidates.push(result.content);
  }
  if (Array.isArray(result.contents)) {
    const joined = result.contents
      .filter(item => item?.type === 'text' && typeof item.text === 'string')
      .map(item => item.text)
      .join('\n');
    if (joined.trim()) candidates.push(joined);
  }
  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object') return parsed;
    } catch {
      // Try the next content representation.
    }
  }
  return null;
}

function extractReviewerGuids(args, parsed) {
  const byLower = new Map();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (GUID_PATTERN.test(trimmed) && !byLower.has(trimmed.toLowerCase())) {
      byLower.set(trimmed.toLowerCase(), trimmed);
    }
  };
  if (Array.isArray(args.reviewerIds)) {
    for (const id of args.reviewerIds) add(id);
  }
  if (args.reviewerAction === 'add' && parsed) {
    const items = Array.isArray(parsed) ? parsed
      : Array.isArray(parsed.reviewers) ? parsed.reviewers
        : Array.isArray(parsed.added) ? parsed.added
          : Array.isArray(parsed.value) ? parsed.value
            : [parsed];
    for (const item of items) {
      if (item && typeof item === 'object') add(item.id);
    }
  }
  return [...byLower.values()];
}

export function extractWriteTarget(toolName, args) {
  if (!adoWriteTools.includes(toolName) || !args || typeof args !== 'object') return null;
  if (typeof args.orgName !== 'string' || !args.orgName.trim()) return null;
  if (toolName === 'repo_pull_request_write') {
    if (args.action === 'create' && args.isDraft === true) return null;
    if (args.action === 'update' && typeof args.isDraft !== 'boolean' && !(typeof args.status === 'string' && args.status.trim())) {
      return null;
    }
  }
  const pullRequestId = Number.isSafeInteger(args.pullRequestId) && args.pullRequestId > 0 ? args.pullRequestId : undefined;
  const watchKind = toolName === 'repo_pull_request_write' && args.action === 'create'
    ? 'repo'
    : toolName === 'repo_pull_request_write' && args.action === 'update' && args.isDraft === false
      ? 'both'
      : 'pr';
  return {
    org: args.orgName.trim(),
    watchKind,
    ...(typeof args.project === 'string' && args.project.trim() ? { project: args.project.trim() } : {}),
    ...(typeof args.repositoryId === 'string' && args.repositoryId.trim() ? { repository: args.repositoryId.trim() } : {}),
    ...(pullRequestId !== undefined ? { pullRequestId } : {}),
  };
}

export function matchesWriteTarget(watch, target) {
  if (!watch?.target || !target?.org) return false;
  if (target.watchKind && target.watchKind !== 'both' && watch.kind !== target.watchKind) return false;
  if (watch.target.org.toLowerCase() !== target.org.toLowerCase()) return false;
  if (target.project && !GUID_PATTERN.test(target.project)
    && watch.target.project.toLowerCase() !== target.project.toLowerCase()) return false;
  if (target.repository && !GUID_PATTERN.test(target.repository)
    && watch.target.repository.toLowerCase() !== target.repository.toLowerCase()) return false;
  if (watch.kind === 'pr') return target.pullRequestId === watch.target.pullRequestId;
  return true;
}

export function parseOwnWriteReceipts(toolName, args, result) {
  const baseTarget = extractWriteTarget(toolName, args);
  if (!baseTarget) return [];
  const prTarget = { ...baseTarget, watchKind: 'pr' };
  const repoTarget = { ...baseTarget, watchKind: 'repo' };
  const parsed = parseJsonText(result);
  const parsedObject = parsed && !Array.isArray(parsed) ? parsed : null;
  const receipts = [];

  if (toolName === 'repo_pull_request_thread_write') {
    if (baseTarget.pullRequestId === undefined) return [];
    const action = args.action;
    if (action === 'create') {
      const threadId = Number.isSafeInteger(parsedObject?.id) ? parsedObject.id
        : Number.isSafeInteger(parsedObject?.threadId) ? parsedObject.threadId : undefined;
      const firstComment = Array.isArray(parsedObject?.comments) ? parsedObject.comments[0] : undefined;
      const commentId = Number.isSafeInteger(firstComment?.id) ? firstComment.id
        : Number.isSafeInteger(parsedObject?.commentId) ? parsedObject.commentId : 1;
      const contentHash = hashCommentContent(firstComment?.content ?? args.content);
      if (threadId !== undefined || contentHash !== undefined) {
        receipts.push({
          target: prTarget, kind: 'comment', action: 'added',
          ...(threadId !== undefined ? { threadId } : {}),
          commentId,
          ...(contentHash !== undefined ? { contentHash } : {}),
        });
      }
    } else if (action === 'reply') {
      const threadId = Number.isSafeInteger(args.threadId) ? args.threadId
        : Number.isSafeInteger(parsedObject?.threadId) ? parsedObject.threadId : undefined;
      if (threadId === undefined) return [];
      const comment = parsedObject?.comment;
      const commentId = Number.isSafeInteger(comment?.id) ? comment.id
        : Number.isSafeInteger(parsedObject?.commentId) ? parsedObject.commentId
          : Number.isSafeInteger(parsedObject?.id) ? parsedObject.id : undefined;
      const contentHash = hashCommentContent(comment?.content ?? args.content);
      if (commentId !== undefined || contentHash !== undefined) {
        receipts.push({
          target: prTarget, kind: 'comment', action: 'added', threadId,
          ...(commentId !== undefined ? { commentId } : {}),
          ...(contentHash !== undefined ? { contentHash } : {}),
        });
      }
      const status = typeof parsedObject?.status === 'string' ? parsedObject.status
        : typeof args.status === 'string' ? args.status : undefined;
      if (status?.trim()) {
        receipts.push({ target: prTarget, kind: 'thread', threadId, after: status.trim().toLowerCase() });
      }
    } else if (action === 'update') {
      const threadId = Number.isSafeInteger(args.threadId) ? args.threadId
        : Number.isSafeInteger(parsedObject?.threadId) ? parsedObject.threadId : undefined;
      const commentId = Number.isSafeInteger(args.commentId) ? args.commentId
        : Number.isSafeInteger(parsedObject?.commentId) ? parsedObject.commentId : undefined;
      if (threadId === undefined || commentId === undefined) return [];
      const contentHash = hashCommentContent(parsedObject?.content ?? parsedObject?.comment?.content ?? args.content);
      receipts.push({
        target: prTarget, kind: 'comment', action: 'edited', threadId, commentId,
        ...(contentHash !== undefined ? { contentHash } : {}),
      });
    } else if (action === 'update_status') {
      const threadId = Number.isSafeInteger(parsedObject?.id) ? parsedObject.id
        : Number.isSafeInteger(parsedObject?.threadId) ? parsedObject.threadId
          : Number.isSafeInteger(args.threadId) ? args.threadId : undefined;
      const status = typeof parsedObject?.status === 'string' ? parsedObject.status
        : typeof args.status === 'string' ? args.status : undefined;
      if (threadId !== undefined && status?.trim()) {
        receipts.push({ target: prTarget, kind: 'thread', threadId, after: status.trim().toLowerCase() });
      }
    }
    return receipts;
  }

  if (toolName === 'repo_pull_request_write') {
    const action = args.action;
    if (action === 'vote' && baseTarget.pullRequestId !== undefined && typeof args.vote === 'string') {
      const normalized = VOTE_NAMES.get(args.vote.trim().toLowerCase());
      if (normalized) receipts.push({ target: prTarget, kind: 'review', after: normalized });
    } else if (action === 'update' && baseTarget.pullRequestId !== undefined) {
      if (typeof args.isDraft === 'boolean') {
        receipts.push({ target: prTarget, kind: 'lifecycle', field: 'draft', after: args.isDraft });
        if (args.isDraft === false) {
          receipts.push({ target: repoTarget, kind: 'published', id: baseTarget.pullRequestId });
        }
      }
      if (typeof args.status === 'string' && args.status.trim()) {
        receipts.push({ target: prTarget, kind: 'lifecycle', field: 'status', after: args.status.trim().toLowerCase() });
      }
    } else if (action === 'update_reviewers' && baseTarget.pullRequestId !== undefined) {
      const reviewerGuids = extractReviewerGuids(args, parsed);
      if (args.reviewerAction === 'add') {
        for (const reviewerId of reviewerGuids) {
          receipts.push({ target: prTarget, kind: 'review', reviewerId, before: 'not a reviewer', after: 'no vote' });
        }
      } else if (args.reviewerAction === 'remove') {
        for (const reviewerId of reviewerGuids) {
          receipts.push({ target: prTarget, kind: 'review', reviewerId, after: 'removed' });
        }
      }
    } else if (action === 'create' && args.isDraft !== true) {
      const createdId = Number.isSafeInteger(parsedObject?.pullRequestId) ? parsedObject.pullRequestId : undefined;
      if (createdId !== undefined) {
        receipts.push({ target: { ...repoTarget, pullRequestId: createdId }, kind: 'published', id: createdId });
      }
    }
  }
  return receipts;
}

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

function isSystemThread(thread) {
  if (thread.threadContext != null) return false;
  const commentTypes = thread.comments.map(comment =>
    typeof comment.commentType === 'string' ? comment.commentType.toLowerCase() : null);
  if (commentTypes.some(type => type && type !== 'system')) return false;
  if (commentTypes.length > 0 && commentTypes.every(type => type === 'system')) return true;
  const rawType = thread.properties?.CodeReviewThreadType;
  const threadType = typeof rawType === 'string' ? rawType
    : typeof rawType?.$value === 'string' ? rawType.$value : '';
  return Boolean(threadType.trim());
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
        ? await pages('repo_pull_request_thread', { ...base, action: 'list', includeProperties: true }, settings.pageSize, signal)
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
            ...(isSystemThread(thread) ? { system: true } : {}),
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
