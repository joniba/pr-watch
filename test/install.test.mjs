import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const installer = fileURLToPath(new URL('../install.mjs', import.meta.url));

test('installer deploys self-contained runtime imports, diagnoses drift, and preserves data on upgrade', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pr-watch-install-test-'));
  t.after(() => rm(home, { recursive: true }));
  const run = flag => exec(process.execPath, [installer, '--copilot-home', home, flag]);
  await run('--update');
  await run('--doctor');
  const root = join(home, 'extensions', 'pr-watch');
  const settings = join(home, 'pr-watch', 'settings.jsonc');
  await writeFile(settings, '// Retain this setting.\n{"pollIntervalMs":600000}\n');
  await exec(process.execPath, ['--input-type=module', '-e', `
    const { attachPrWatch } = await import(${JSON.stringify(pathToFileURL(join(root, 'runtime.mjs')).href)});
    const runtime = await attachPrWatch({ sessionId: 'install-check', rpc: { mcp: {} }, log: async () => {}, send: async () => {} }, { home: ${JSON.stringify(home)} });
    const status = await runtime.execute({ action: 'status' });
    if (status.watches.length !== 0) throw new Error('Expected no initial watches.');
    await runtime.close();
  `]);
  await appendFile(join(root, 'runtime.mjs'), '\n// Local installation drift.\n');
  await assert.rejects(run('--doctor'));
  await run('--update');
  await run('--doctor');
  assert.equal(await readFile(settings, 'utf8'), '// Retain this setting.\n{"pollIntervalMs":600000}\n');
});
