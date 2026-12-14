import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const sdkPath = process.env.PR_WATCH_SDK_PATH;
const cliPath = process.env.PR_WATCH_CLI_PATH;
const exec = promisify(execFile);

async function until(check, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail('Timed out waiting for the real host.');
}

test('real CLI host runs native slash commands and queues a change behind existing work', {
  skip: !sdkPath || !cliPath, timeout: 90_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'pr-watch-host-test-'));
  const dataPath = join(home, 'fixture.json');
  const callsPath = join(home, 'calls.txt');
  const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';
  const fixture = {
    pr: { pullRequestId: 1, title: 'Untrusted fixture PR', status: 'Active', isDraft: false, reviewers: [], lastMergeSourceCommit: { commitId: 'old-head' } },
    repository: [], threads: [],
  };
  await writeFile(dataPath, JSON.stringify(fixture));
  await writeFile(callsPath, '0');
  await exec(process.execPath, [fileURLToPath(new URL('../install.mjs', import.meta.url)), '--copilot-home', home, '--update']);
  const requests = [];
  const menuResponses = [];
  const forms = [];
  const warnings = [];
  let triggerFixtureToolCall = false;
  let triggerFixtureVoteCall = false;
  let releaseFirst;
  const firstReply = new Promise(resolve => { releaseFirst = resolve; });
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(request);
    if (requests.length === 1) await firstReply;
    const adoTool = triggerFixtureToolCall
      ? request.tools?.find(tool => tool.function?.name?.endsWith('repo_pull_request'))?.function?.name
      : undefined;
    const voteTool = triggerFixtureVoteCall
      ? request.tools?.find(tool => tool.function?.name?.endsWith('repo_pull_request_write'))?.function?.name
      : undefined;
    const toolCall = adoTool ? [{
      id: 'fixture-call-1', type: 'function',
      function: { name: adoTool, arguments: JSON.stringify({ action: 'get', orgName: 'example-org', project: 'sample-project', repositoryId: 'sample-repo', pullRequestId: 1 }) },
    }] : voteTool ? [{
      id: 'fixture-vote-1', type: 'function',
      function: { name: voteTool, arguments: JSON.stringify({ action: 'vote', orgName: 'example-org', project: 'sample-project', repositoryId: 'sample-repo', pullRequestId: 1, vote: 'Approved' }) },
    }] : undefined;
    if (adoTool) triggerFixtureToolCall = false;
    if (voteTool) triggerFixtureVoteCall = false;
    if (!request.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'fixture-response', object: 'chat.completion', created: 1, model: 'fixture',
        choices: [{
          index: 0,
          message: toolCall ? { role: 'assistant', content: null, tool_calls: toolCall } : { role: 'assistant', content: 'Fixture turn complete.' },
          finish_reason: toolCall ? 'tool_calls' : 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    const delta = toolCall
      ? { role: 'assistant', tool_calls: [{ index: 0, ...toolCall[0] }] }
      : { role: 'assistant', content: 'Fixture turn complete.' };
    const chunk = { id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] };
    const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: toolCall ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const { CopilotClient, RuntimeConnection } = await import(pathToFileURL(join(sdkPath, 'index.js')).href);
  const client = new CopilotClient({
    mode: 'coding-agent', runtime: RuntimeConnection.forSpawnedStdio({
      path: cliPath, env: { ...process.env, COPILOT_HOME: home },
    }),
    observability: { logLevel: 'error' },
  });
  t.after(async () => {
    releaseFirst();
    const errors = await client.stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(home, { recursive: true });
    assert.deepEqual(errors.map(error => error.message), []);
  });
  const options = {
    name: 'PR Watch fixture',
    configDirectory: home, workingDirectory: home, enableConfigDiscovery: true,
    extensions: { enabled: true, sdkPath }, extensionSources: { project: false, plugins: false, session: false },
    permissions: { onRequest: async () => ({ kind: 'approved' }) },
    interaction: {
      onElicitationRequest(context) {
        forms.push(context);
        assert.ok(menuResponses.length, 'Unexpected interactive prompt.');
        const response = menuResponses.shift();
        if (response === null) return { action: 'cancel' };
        return {
          action: 'accept',
          content: Object.fromEntries(Object.entries(context.requestedSchema.properties)
            .map(([key, field]) => [key, typeof response === 'number' ? field.enum[response] : response])),
        };
      },
    },
    github: { capi: { enabled: false }, fetchManagedSettings: false, telemetryEnabled: false },
    model: 'fixture/fixture',
    inference: {
      providers: [{ name: 'fixture', type: 'openai', baseUrl: `http://127.0.0.1:${provider.address().port}/v1` }],
      models: [{ id: 'fixture', provider: 'fixture', modelId: 'gpt-4.1', maxContextWindowTokens: 128_000, maxOutputTokens: 1_000 }],
    },
    mcp: { servers: { 'fixture-ado': {
      type: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('fixtures/ado-mcp.mjs', import.meta.url)), dataPath, callsPath],
      tools: ['*'],
    } } },
  };
  const session = await client.createSession(options);
  const errors = [];
  session.on('session.error', event => { errors.push(event.data); });
  session.on('session.warning', event => { warnings.push(event.data); });
  const command = async args => {
    assert.deepEqual(await session.rpc.commands.execute({ commandName: 'pr-watch', args }), {});
  };
  await command('status');
  assert.equal(await readFile(callsPath, 'utf8'), '0');
  menuResponses.push(6, 1, 1, 0, '1');
  await command('');
  assert.equal(forms.length, 5);
  await command('settings set session mcp-server fixture-ado');
  await session.rpc.mcp.startServer({ serverName: 'fixture-ado' });
  menuResponses.push(0, url, 'Read the fixture event and acknowledge it.');
  await command('');
  const statePath = join(home, 'pr-watch', 'sessions', session.sessionId, 'state.json');
  let state;
  await until(async () => {
    state = JSON.parse(await readFile(statePath, 'utf8'));
    return state.watches[0]?.checkpoint;
  });
  await session.send({ prompt: 'Begin the fixture turn.' });
  await until(() => requests.length === 1);
  fixture.pr.lastMergeSourceCommit.commitId = 'new-head';
  await writeFile(dataPath, JSON.stringify(fixture));
  await until(async () => {
    state = JSON.parse(await readFile(statePath, 'utf8'));
    return state.events[0]?.delivery === 'accepted';
  });
  assert.equal(requests.length, 1, 'A PR update must not interrupt the active turn.');
  releaseFirst();
  await until(() => requests.some(request => JSON.stringify(request.messages).includes('Read the fixture event and acknowledge it')));
  const delivered = requests.find(request => JSON.stringify(request.messages).includes('Read the fixture event and acknowledge it'));
  assert.equal(JSON.stringify(delivered.messages).includes('Untrusted fixture PR'), false);

  // Simulate expired token on the connected MCP server, then recover via a direct owning-session MCP tool call.
  const callsBeforeExpiry = Number(await readFile(callsPath, 'utf8'));
  fixture.authError = 'Authentication failed: your access token has expired. Please acquire a new token and try again.';
  await writeFile(dataPath, JSON.stringify(fixture));
  await until(async () => Number(await readFile(callsPath, 'utf8')) > callsBeforeExpiry);
  const callsAtCooldownStart = Number(await readFile(callsPath, 'utf8'));
  await sleep(1_500);
  const callsDuringCooldown = Number(await readFile(callsPath, 'utf8'));
  assert.equal(callsDuringCooldown, callsAtCooldownStart, 'Watch should stay quiet during the 60s auth cooldown.');
  assert.equal(warnings.length, 0, 'First auth failure should stay silent during the grace period.');

  fixture.authError = null;
  fixture.pr.lastMergeSourceCommit.commitId = 'recovered-head';
  await writeFile(dataPath, JSON.stringify(fixture));
  triggerFixtureToolCall = true;
  await session.sendAndWait({ prompt: 'Read the PR directly through fixture-ado.' }, 20_000);
  assert.equal(triggerFixtureToolCall, false, 'Expected the real host to execute the fixture-ado tool call.');
  await until(async () => {
    state = JSON.parse(await readFile(statePath, 'utf8'));
    return state.watches[0]?.checkpoint?.head === 'recovered-head';
  });
  assert.ok(Number(await readFile(callsPath, 'utf8')) > callsDuringCooldown + 1);
  assert.equal(warnings.length, 0);

  // Owning session votes Approved through fixture-ado: checkpoint absorbs vote + system thread without self-echo.
  const eventsBeforeVote = JSON.parse(await readFile(statePath, 'utf8')).events.length;
  triggerFixtureVoteCall = true;
  await session.sendAndWait({ prompt: 'Approve PR 1 through fixture-ado.' }, 20_000);
  assert.equal(triggerFixtureVoteCall, false, 'Expected the real host to execute the fixture-ado vote write tool.');
  await until(async () => {
    state = JSON.parse(await readFile(statePath, 'utf8'));
    return state.watches[0]?.checkpoint?.reviewers?.[0]?.vote === 10;
  });
  assert.equal(state.events.length, eventsBeforeVote, 'Owning-session vote should not record a self-echo event.');

  menuResponses.push(4, 0);
  await command('');
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).watches.length, 0);
  const before = await readFile(statePath, 'utf8');
  menuResponses.push(null);
  await command('');
  assert.equal(await readFile(statePath, 'utf8'), before);
  assert.deepEqual(errors, []);
});
