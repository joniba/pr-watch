import assert from 'node:assert/strict';
import test from 'node:test';
import { formatResult, nativeTool, parseCommand, settingDefinitions, slashCommand, usage } from '../src/commands.mjs';
import { createController, initialState } from '../src/controller.mjs';
import { defaults } from '../src/settings.mjs';

const url = 'https://dev.azure.com/example-org/sample-project/_git/sample-repo/pullrequest/1';

function harness(selections = [], inputs = []) {
  const calls = [], prompts = [], logs = [];
  const session = {
    sessionId: 'command-test', capabilities: { ui: { elicitation: true } },
    ui: {
      async select(prompt, choices) {
        prompts.push({ prompt, choices });
        const index = selections.shift();
        return index === null ? null : choices[index];
      },
      async input(prompt, options) { prompts.push({ prompt, options }); return inputs.shift(); },
    },
    async log(message) { logs.push(message); },
  };
  const command = slashCommand(() => session, async input => {
    calls.push(input);
    if (input.action === 'status') return { watches: [{ id: 'opaque-watch-id', kind: 'pr', url, status: 'active' }] };
    return { scope: 'session', effective: defaults, overrides: {} };
  });
  return { calls, prompts, logs, session, run: args => command.handler({ sessionId: session.sessionId, args }) };
}

test('settings use typed granular input, plain messages, reset and read-only JSON display', async () => {
  assert.deepEqual(parseCommand('settings set session poll-interval 60'), {
    action: 'settings', scope: 'session', set: { pollIntervalMs: 60_000 },
  });
  assert.deepEqual(parseCommand('settings set user pr-message Summarize the changes here.'), {
    action: 'settings', scope: 'user', set: { prMessage: 'Summarize the changes here.' },
  });
  assert.deepEqual(parseCommand('settings reset session poll-interval'), {
    action: 'settings', scope: 'session', unset: ['pollIntervalMs'],
  });
  assert.deepEqual(parseCommand('settings set session events comments,reviews'), {
    action: 'settings', scope: 'session', set: { events: ['comments', 'reviews'] },
  });
  assert.throws(() => parseCommand('settings set session poll-interval 0'), /Invalid value/);
  assert.throws(() => parseCommand('settings set watch poll-interval 60'), /Unknown scope/);
  assert.equal(parseCommand('settings user {"pollIntervalMs":60000}'), null);
  assert.equal(parseCommand('settings watch opaque-watch-id'), null);
  assert.deepEqual(new Set(settingDefinitions.map(setting => setting.key)), new Set(Object.keys(defaults)));
  const h = harness();
  await h.run('settings');
  assert.equal(JSON.parse(h.logs[0]).effective.pollIntervalMs, defaults.pollIntervalMs);
  assert.equal(h.prompts.length, 0);
});

test('bare command opens the shared wizard and settings edits match inline operations', async () => {
  const h = harness([6, 1, 1, 0], ['60']);
  await h.run('');
  assert.deepEqual(h.calls, [parseCommand('settings set session poll-interval 60')]);
  assert.equal(h.prompts[2].choices.length, 2);
  assert.ok(h.prompts[2].choices.every(choice => !choice.toLowerCase().includes('watch')));
  const reset = harness([6, 2, 1, 0]);
  await reset.run('');
  assert.deepEqual(reset.calls, [parseCommand('settings reset session poll-interval')]);
});

test('wizard creates watches and selects saved watches by meaningful labels rather than identifiers', async () => {
  const add = harness([0], [url, 'Review recorded changes.']);
  await add.run('');
  assert.deepEqual(add.calls, [{ action: 'watch_pr', url, message: 'Review recorded changes.' }]);
  const inherit = harness([1], [url.replace('/pullrequest/1', ''), '']);
  await inherit.run('');
  assert.equal(Object.hasOwn(inherit.calls[0], 'message'), false);
  const remove = harness([4, 0]);
  await remove.run('');
  assert.match(remove.prompts[1].choices[0], /sample-repo\/pullrequest\/1/);
  assert.doesNotMatch(remove.prompts[1].choices[0], /opaque-watch-id/);
  assert.deepEqual(remove.calls.at(-1), { action: 'remove', watchId: 'opaque-watch-id' });
});

test('help describes each operation separately and cancellation never changes settings or watches', async () => {
  const help = harness();
  await help.run('help');
  assert.equal(help.prompts.length, 0);
  assert.equal(help.logs[0], usage);
  assert.ok(usage.split('\n\n')[0].split('\n').every(line => line.includes(' - ')));
  assert.doesNotMatch(usage, /JSON overrides|Use null|settings watch|status \|/);
  const cancelled = harness([null]);
  await cancelled.run('');
  assert.equal(cancelled.calls.length, 0);
  const inputCancelled = harness([0], [null]);
  await inputCancelled.run('');
  assert.equal(inputCancelled.calls.length, 0);
  const noninteractive = harness();
  noninteractive.session.capabilities.ui.elicitation = false;
  await noninteractive.run('');
  assert.equal(noninteractive.prompts.length, 0);
  assert.equal(noninteractive.logs[0], usage);
});

test('retry supports optional watchId, wizard offers retry-all, and waiting results retain watchId', async () => {
  assert.deepEqual(parseCommand('retry'), { action: 'retry' });
  assert.deepEqual(parseCommand('retry watch-1'), { action: 'retry', watchId: 'watch-1' });
  const waiting = { watchId: 'w-1', status: 'waiting', reason: 'needs-auth', warning: 'Paused for auth.' };
  assert.deepEqual(JSON.parse(formatResult(waiting)), waiting);

  const calls = [], prompts = [], logs = [];
  const selections = [5, 0];
  const session = {
    sessionId: 'retry-wizard', capabilities: { ui: { elicitation: true } },
    ui: {
      async select(prompt, choices) { prompts.push({ prompt, choices }); return choices[selections.shift()]; },
      async input() { return null; },
    },
    async log(message) { logs.push(message); },
  };
  const command = slashCommand(() => session, async input => {
    calls.push(input);
    if (input.action === 'status') return { watches: [{ id: 'w-1', kind: 'pr', url, status: 'waiting' }] };
    if (input.action === 'watch_pr') return waiting;
    return { retried: ['w-1'], status: 'starting' };
  });
  await command.handler({ sessionId: session.sessionId, args: '' });
  assert.match(prompts[1].choices[0], /All paused watches/);
  assert.deepEqual(calls.at(-1), { action: 'retry' });

  await command.handler({ sessionId: session.sessionId, args: `watch-pr ${url}` });
  assert.match(logs.at(-1), /Paused for auth\./);
  assert.match(logs.at(-1), /Saved watch w-1 \(status: waiting\)/);

  const tool = nativeTool(async () => waiting);
  const toolResult = await tool.handler({ action: 'watch_pr', url });
  assert.equal(toolResult.resultType, 'success');
  assert.deepEqual(JSON.parse(toolResult.textResultForLlm), waiting);
});

test('slash command with real controller emits only one warning when MCP is not configured', async () => {
  let saved = initialState();
  const logs = [];
  const session = {
    sessionId: 'combined-slash', capabilities: { ui: { elicitation: false } },
    async log(message, options) { logs.push({ message, ...options }); },
  };
  const controller = createController({
    state: {
      async read() { return structuredClone(saved); },
      async update(update) { saved = await update(structuredClone(saved)); return structuredClone(saved); },
    },
    userSettings: { async read() { return {}; }, async update() {} },
    createMcpClient: () => ({
      async checkAvailability() { return { status: 'not-configured' }; },
      async callTool() { assert.fail('Should not call tool when not configured'); },
      resetAuthenticationBlock() {},
    }),
    notifier: { async notify() { return { status: 'accepted' }; } },
    async report(message, level) { logs.push({ message, level }); },
    async log() {},
  });
  const command = slashCommand(() => session, controller.execute);
  await command.handler({ sessionId: session.sessionId, args: `watch-pr ${url}` });
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /Azure DevOps MCP is unavailable/);
  assert.match(logs[0].message, /Saved watch .+ \(status: waiting\)/);
  await controller.poll();
  assert.equal(logs.length, 1);
});
