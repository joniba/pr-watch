import { hashCommentContent, matchesWriteTarget } from './ado.mjs';

export const DEFAULT_OWN_WRITE_TTL_MS = 15 * 60_000;
export const MAX_OWN_WRITE_TTL_MS = 24 * 60 * 60_000;
const MAX_OWN_WRITES = 128;
const MAX_IN_FLIGHT_WRITES = 64;
const IN_FLIGHT_WRITE_TTL_MS = 120_000;

export function receiptTtlForPollInterval(pollIntervalMs) {
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) return DEFAULT_OWN_WRITE_TTL_MS;
  return Math.max(DEFAULT_OWN_WRITE_TTL_MS, Math.min(2 * pollIntervalMs, MAX_OWN_WRITE_TTL_MS));
}

function isUnpinnedReview(receipt) {
  return receipt.kind === 'review' && receipt.reviewerId === undefined;
}

function maxPollsForReceipt(receipt) {
  return isUnpinnedReview(receipt) ? 1 : 2;
}

function receiptMatchesEvent(receipt, event) {
  if (receipt.kind === 'comment' && event.type === 'comment') {
    return receipt.action === event.action
      && (receipt.threadId === undefined || receipt.threadId === event.threadId)
      && (receipt.commentId === undefined || receipt.commentId === event.commentId)
      && (receipt.contentHash === undefined || receipt.contentHash === hashCommentContent(event.content));
  }
  if (receipt.kind === 'thread' && event.type === 'thread') {
    return receipt.threadId === event.threadId && receipt.after === event.after;
  }
  if (receipt.kind === 'review' && event.type === 'review') {
    return receipt.after === event.after
      && (receipt.before === undefined || receipt.before === event.before)
      && (receipt.reviewerId === undefined || receipt.reviewerId.toLowerCase() === event.reviewerId?.toLowerCase());
  }
  if (receipt.kind === 'lifecycle' && event.type === 'lifecycle') {
    return receipt.field === event.field && receipt.after === event.after;
  }
  if (receipt.kind === 'published' && event.type === 'published') {
    return receipt.id === event.id;
  }
  return false;
}

export function createOwnWriteTracker({ now = Date.now } = {}) {
  const ownWrites = [];
  const inFlightWrites = new Map();
  const watchTtls = new Map();

  function prune() {
    let maxTtl = DEFAULT_OWN_WRITE_TTL_MS;
    for (const ttl of watchTtls.values()) if (ttl > maxTtl) maxTtl = ttl;
    const cutoff = now() - maxTtl;
    for (let i = ownWrites.length - 1; i >= 0; i--) {
      if (ownWrites[i].recordedAt < cutoff) ownWrites.splice(i, 1);
    }
    const flightCutoff = now() - IN_FLIGHT_WRITE_TTL_MS;
    for (const [id, entry] of inFlightWrites) {
      if (entry.startedAt < flightCutoff) inFlightWrites.delete(id);
    }
  }

  function setWatchTtl(watchId, pollIntervalMs) {
    if (watchId) watchTtls.set(watchId, receiptTtlForPollInterval(pollIntervalMs));
  }

  function removeWatch(watchId) {
    if (!watchId) return;
    watchTtls.delete(watchId);
    for (const receipt of ownWrites) receipt.pollsSeenByWatch.delete(watchId);
  }

  function clearServer(serverName) {
    if (!serverName) return;
    for (let i = ownWrites.length - 1; i >= 0; i--) {
      if (ownWrites[i].serverName === serverName) ownWrites.splice(i, 1);
    }
    for (const [id, entry] of inFlightWrites) {
      if (entry.serverName === serverName) inFlightWrites.delete(id);
    }
  }

  function recordWriteStart(serverName, toolCallId, target) {
    if (!serverName || !toolCallId || !target) return;
    prune();
    inFlightWrites.set(toolCallId, { serverName, target, startedAt: now() });
    if (inFlightWrites.size > MAX_IN_FLIGHT_WRITES) {
      inFlightWrites.delete(inFlightWrites.keys().next().value);
    }
  }

  function recordWriteComplete(serverName, toolCallId, receipts = []) {
    if (toolCallId) inFlightWrites.delete(toolCallId);
    if (!serverName || !Array.isArray(receipts) || receipts.length === 0) return;
    prune();
    const recordedAt = now();
    for (const receipt of receipts) {
      ownWrites.push({ ...receipt, serverName, recordedAt, pollsSeenByWatch: new Map() });
    }
    if (ownWrites.length > MAX_OWN_WRITES) {
      ownWrites.splice(0, ownWrites.length - MAX_OWN_WRITES);
    }
  }

  function hasInFlightWrite(serverName, watch) {
    prune();
    for (const entry of inFlightWrites.values()) {
      if (entry.serverName === serverName && matchesWriteTarget(watch, entry.target)) return true;
    }
    return false;
  }

  function prepareFilter(watch, serverName, events, {
    pollIntervalMs,
    isBaseline = false,
    pollStartedAt = now(),
  } = {}) {
    const ttlMs = receiptTtlForPollInterval(pollIntervalMs);
    setWatchTtl(watch.id, pollIntervalMs);
    prune();
    const watchCutoff = now() - ttlMs;
    const eligible = ownWrites.filter(receipt =>
      receipt.serverName === serverName
      && receipt.recordedAt >= watchCutoff
      && matchesWriteTarget(watch, receipt.target)
      && (receipt.pollsSeenByWatch.get(watch.id) ?? 0) < maxPollsForReceipt(receipt));

    if (isBaseline) {
      const expireOnBaseline = eligible.filter(receipt => receipt.recordedAt <= pollStartedAt);
      return {
        events,
        suppressed: 0,
        commit() {
          for (const receipt of expireOnBaseline) {
            receipt.pollsSeenByWatch.set(watch.id, maxPollsForReceipt(receipt));
          }
        },
      };
    }

    const matchedReceipts = new Set();
    const retiredForWatch = new Set();
    const suppressedIndices = new Set();

    // Pass 1: match pinned receipts before unpinned vote receipts.
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const receipt = eligible.find(candidate =>
        !matchedReceipts.has(candidate)
        && !isUnpinnedReview(candidate)
        && receiptMatchesEvent(candidate, event));
      if (receipt) {
        matchedReceipts.add(receipt);
        suppressedIndices.add(i);
      }
    }

    // Pass 2: match unpinned review receipts only when a single review event shares the vote value.
    const unpinnedByAfter = new Map();
    for (const receipt of eligible) {
      if (!isUnpinnedReview(receipt) || matchedReceipts.has(receipt)) continue;
      if (!unpinnedByAfter.has(receipt.after)) unpinnedByAfter.set(receipt.after, []);
      unpinnedByAfter.get(receipt.after).push(receipt);
    }
    for (const [after, group] of unpinnedByAfter) {
      const candidateEventIndices = [];
      for (let i = 0; i < events.length; i++) {
        if (suppressedIndices.has(i)) continue;
        if (events[i].type === 'review' && events[i].after === after) candidateEventIndices.push(i);
      }
      if (candidateEventIndices.length === 1) {
        matchedReceipts.add(group[0]);
        suppressedIndices.add(candidateEventIndices[0]);
        for (let i = 1; i < group.length; i++) retiredForWatch.add(group[i]);
      } else if (candidateEventIndices.length > 1) {
        // Fail open when multiple reviewers cast the same vote in one poll window.
        for (const receipt of group) retiredForWatch.add(receipt);
      }
    }

    const kept = events.filter((_, index) => !suppressedIndices.has(index));
    const suppressed = suppressedIndices.size;
    const unconsumed = eligible.filter(receipt => !matchedReceipts.has(receipt));
    return {
      events: kept,
      suppressed,
      commit() {
        for (const receipt of matchedReceipts) {
          const index = ownWrites.indexOf(receipt);
          if (index !== -1) ownWrites.splice(index, 1);
        }
        for (const receipt of retiredForWatch) {
          receipt.pollsSeenByWatch.set(watch.id, maxPollsForReceipt(receipt));
        }
        for (const receipt of unconsumed) {
          if (retiredForWatch.has(receipt)) continue;
          if (receipt.recordedAt <= pollStartedAt) {
            receipt.pollsSeenByWatch.set(watch.id, (receipt.pollsSeenByWatch.get(watch.id) ?? 0) + 1);
          }
        }
      },
    };
  }

  return {
    setWatchTtl,
    removeWatch,
    clearServer,
    recordWriteStart,
    recordWriteComplete,
    hasInFlightWrite,
    prepareFilter,
  };
}
