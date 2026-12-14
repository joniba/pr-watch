import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { extensionVersion } from '../src/version.mjs';

const exec = promisify(execFile);
const installer = fileURLToPath(new URL('../install.mjs', import.meta.url));
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('src/version.mjs stays aligned with package.json', () => {
  assert.equal(extensionVersion, packageJson.version);
});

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
    import { writeFile } from 'node:fs/promises';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { attachPrWatch } = await import(${JSON.stringify(pathToFileURL(join(root, 'runtime.mjs')).href)});
    const notices = [];
    const receipt = ${JSON.stringify(join(root, 'installed.json'))};
    const runtime = await attachPrWatch({
      sessionId: 'install-check', rpc: { mcp: {} }, log: async () => {},
      send: async msg => { notices.push(msg); return 'reload-1'; },
    }, { home: ${JSON.stringify(home)}, versionFile: receipt, reloadPollIntervalMs: 50 });
    const status = await runtime.execute({ action: 'status' });
    if (status.watches.length !== 0) throw new Error('Expected no initial watches.');
    await sleep(120);
    if (notices.length !== 0) throw new Error('Expected no reload notice when version matches.');
    await writeFile(receipt, JSON.stringify({ version: '9.9.9' }) + '\\n');
    const deadline = Date.now() + 3_000;
    while (notices.length === 0 && Date.now() < deadline) await sleep(25);
    if (notices.length !== 1 || notices[0].mode !== 'enqueue' || notices[0].source !== 'system') {
      throw new Error('Expected one queued reload notice after installed.json changed.');
    }
    await runtime.close();
  `]);
  await run('--update');
  await appendFile(join(root, 'runtime.mjs'), '\n// Local installation drift.\n');
  await assert.rejects(run('--doctor'));
  await run('--update');
  await run('--doctor');
  assert.equal(await readFile(settings, 'utf8'), '// Retain this setting.\n{"pollIntervalMs":600000}\n');
});
