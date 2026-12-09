const votes = new Map([[10, 'approved'], [5, 'approved with suggestions'], [0, 'no vote'], [-5, 'waiting for author'], [-10, 'rejected']]);

export function requiredTools(kind, settings) {
  return kind === 'pr' && (settings.events.includes('comments') || settings.events.includes('reviews'))
    ? ['repo_pull_request', 'repo_pull_request_thread']
    : ['repo_pull_request'];
}

export function repositoryChanges(previous, current) {
  const published = new Set(previous?.publishedIds ?? []);
  const events = [];
  for (const pr of current) {
    if (pr.isDraft || pr.status !== 'active') continue;
    if (previous && !published.has(pr.id)) events.push({ type: 'published', ...pr });
    published.add(pr.id);
  }
  return { checkpoint: { publishedIds: [...published].sort((a, b) => a - b) }, events };
}

export function pullRequestChanges(previous, current, enabled) {
  if (!previous) return { checkpoint: current, events: [] };
  const events = [];
  if (enabled.includes('lifecycle')) {
    if (previous.status !== current.status) {
      events.push({ type: 'lifecycle', field: 'status', before: previous.status, after: current.status });
    }
    if (previous.isDraft !== current.isDraft) {
      events.push({ type: 'lifecycle', field: 'draft', before: previous.isDraft, after: current.isDraft });
    }
  }
  if (enabled.includes('commits') && current.head !== previous.head) {
    events.push({ type: 'commits', before: previous.head, after: current.head });
  }
  if (enabled.includes('reviews')) {
    const old = new Map(previous.reviewers.map(reviewer => [reviewer.id, reviewer]));
    for (const reviewer of current.reviewers) {
      const before = old.get(reviewer.id);
      if (!before || before.vote !== reviewer.vote) {
        events.push({
          type: 'review', reviewer: reviewer.name, reviewerId: reviewer.id,
          before: before ? (votes.get(before.vote) ?? String(before.vote)) : 'not a reviewer',
          after: votes.get(reviewer.vote) ?? String(reviewer.vote),
        });
      }
      old.delete(reviewer.id);
    }
    for (const reviewer of old.values()) {
      events.push({ type: 'review', reviewer: reviewer.name, reviewerId: reviewer.id, after: 'removed' });
    }
  }
  const oldThreads = new Map(previous.threads.map(thread => [thread.id, thread]));
  for (const thread of current.threads) {
    const old = oldThreads.get(thread.id);
    if (enabled.includes('reviews') && old && old.status !== thread.status) {
      events.push({ type: 'thread', threadId: thread.id, before: old.status, after: thread.status });
    }
    if (!enabled.includes('comments')) continue;
    const comments = new Map((old?.comments ?? []).map(comment => [comment.id, comment]));
    for (const comment of thread.comments) {
      const before = comments.get(comment.id);
      if (!before || before.content !== comment.content || before.deleted !== comment.deleted) {
        events.push({
          type: 'comment', threadId: thread.id, commentId: comment.id,
          action: comment.deleted ? 'deleted' : before ? 'edited' : 'added',
          author: comment.author, content: comment.content,
        });
      }
    }
  }
  return { checkpoint: current, events };
}

export function detectChanges(watch, snapshot, settings) {
  return watch.kind === 'repo'
    ? repositoryChanges(watch.checkpoint, snapshot)
    : pullRequestChanges(watch.checkpoint, snapshot, settings.events);
}
