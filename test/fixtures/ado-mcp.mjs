import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const [dataPath, callsPath] = process.argv.slice(2);
let calls = 0;
const tools = ['repo_pull_request', 'repo_pull_request_thread', 'repo_pull_request_write'].map(name => ({
  name, description: 'Synthetic PR data for the local test.',
  inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'], additionalProperties: true },
}));

async function handle(request) {
  if (request.method === 'initialize') return {
    protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: 'pr-watch-fixture', version: '1' },
  };
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') return { tools };
  if (request.method === 'tools/call') {
    await writeFile(callsPath, String(++calls));
    const data = JSON.parse(await readFile(dataPath, 'utf8'));
    if (data.authError) return { isError: true, content: [{ type: 'text', text: data.authError }] };
    if (request.params.name === 'repo_pull_request_write' && request.params.arguments.action === 'vote') {
      data.pr.reviewers = [{ id: 'rev-1', displayName: 'Reviewer 1', vote: 10 }];
      data.threads.push({
        id: 901, status: 'Unknown', properties: { CodeReviewThreadType: 'VoteUpdate' },
        comments: [{ id: 1, author: { displayName: 'Reviewer 1' }, content: 'Reviewer 1 voted 10', publishedDate: '2026-01-01T00:00:00Z' }],
      });
      await writeFile(dataPath, JSON.stringify(data));
      return { content: [{ type: 'text', text: "Successfully cast vote 'Approved' on PR #1." }] };
    }
    const value = request.params.name === 'repo_pull_request_thread' ? data.threads
      : request.params.arguments.action === 'list' ? data.repository : data.pr;
    return { content: [{ type: 'text', text: JSON.stringify(value) }] };
  }
  throw new Error(`Unsupported fixture method: ${request.method}`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  try {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: await handle(request) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: error.message } })}\n`);
  }
}
