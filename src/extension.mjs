import { joinSession } from '@microsoft/copilot-sdk/extension';
import { nativeTool, slashCommand } from './commands.mjs';
import { attachPrWatch } from './runtime.mjs';

let session;
const connected = Promise.withResolvers();
const ready = connected.promise.then(value => attachPrWatch(value));
const execute = async (input, invocation) => {
  const runtime = await ready;
  if (invocation && invocation.sessionId !== session.sessionId) throw new TypeError('PR Watch belongs to another session.');
  return runtime.execute(input);
};
const command = slashCommand(() => session, execute);
const handleCommand = command.handler;
command.handler = async context => { await ready; return handleCommand(context); };
session = await joinSession({
  tools: { definitions: [nativeTool(execute)] },
  commands: [command],
});
connected.resolve(session);
const runtime = await ready;
session.on('session.shutdown', () => { void runtime.close(); });
process.once('SIGTERM', () => { void runtime.close(); });
