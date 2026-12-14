#!/usr/bin/env node
import { mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { applyManagedFiles, backupManagedFiles, planManagedFiles, verifyManagedFiles } from 'copilot-extension-utils/install/managed-files';
import { runInstallerCli } from 'copilot-extension-utils/install/npx';
import { createInstallProgress } from 'copilot-extension-utils/install/progress';
import { runInstallation } from 'copilot-extension-utils/install/run';
import { readTextFile } from 'copilot-extension-utils/files/atomic';

const source = dirname(fileURLToPath(import.meta.url));
const { name, version } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const reloader = dirname(fileURLToPath(import.meta.resolve('copilot-extension-reloader')));
const utils = dirname(dirname(dirname(fileURLToPath(import.meta.resolve('copilot-extension-utils/files/atomic')))));
const jsonc = dirname(dirname(dirname(createRequire(join(utils, 'package.json')).resolve('jsonc-parser'))));

async function tree(directory, accept) {
  const entries = await readdir(directory, { withFileTypes: true });
  const children = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return tree(path, accept);
    return entry.isFile() && accept(entry.name) ? [path] : [];
  }));
  return children.flat();
}

async function manifest(root) {
  const sources = [
    ...(await tree(join(source, 'src'), file => file.endsWith('.mjs'))).map(path => [relative(join(source, 'src'), path), path]),
    [join('node_modules', 'copilot-extension-reloader', 'package.json'), join(reloader, 'package.json')],
    [join('node_modules', 'copilot-extension-reloader', 'index.mjs'), join(reloader, 'index.mjs')],
    [join('node_modules', 'copilot-extension-utils', 'package.json'), join(utils, 'package.json')],
    ...(await tree(join(utils, 'src'), () => true)).map(path => [join('node_modules', 'copilot-extension-utils', relative(utils, path)), path]),
    [join('node_modules', 'jsonc-parser', 'package.json'), join(jsonc, 'package.json')],
    [join('node_modules', 'jsonc-parser', 'LICENSE.md'), join(jsonc, 'LICENSE.md')],
    ...(await tree(join(jsonc, 'lib', 'umd'), file => file.endsWith('.js'))).map(path => [join('node_modules', 'jsonc-parser', relative(jsonc, path)), path]),
  ];
  return Promise.all(sources.map(async ([target, path]) => ({ path: join(root, target), text: await readFile(path, 'utf8') })));
}

async function install({ copilotHome, update }) {
  await mkdir(copilotHome, { recursive: true });
  const home = await realpath(copilotHome);
  const root = join(home, 'extensions', name);
  const backups = join(home, name, 'installation-backups');
  await mkdir(root, { recursive: true });
  await mkdir(backups, { recursive: true });
  const files = await manifest(root);
  await Promise.all([...new Set(files.map(file => dirname(file.path)))].map(path => mkdir(path, { recursive: true })));
  let backupDirectory;
  try {
    await runInstallation({
      receiptPath: join(root, 'installed.json'), version, progress: createInstallProgress(),
      preflight: () => planManagedFiles({ root, files, update }),
      async prepare(plan) {
        ({ directory: backupDirectory } = await backupManagedFiles(plan, backups));
        return plan;
      },
      activate: plan => applyManagedFiles(plan),
      verify: plan => verifyManagedFiles(plan),
    });
  } catch (error) {
    if (error.stage) console.error(`Stage: ${error.stage}; activation: ${error.activation}; receipt: ${error.receipt}.`);
    if (backupDirectory) console.error(`Retained backup: ${backupDirectory}`);
    throw error;
  }
  console.log('PR Watch installed. Reload extensions in existing Copilot sessions.');
}

async function doctor({ copilotHome }) {
  const root = join(copilotHome, 'extensions', name);
  const receipt = await readTextFile(join(root, 'installed.json'));
  if (!receipt || JSON.parse(receipt).version !== version) return { ok: false };
  await verifyManagedFiles(await planManagedFiles({ root, files: await manifest(root), update: true }));
  console.log('PR Watch files and version verified. Live MCP readiness is shown by /pr-watch status in Copilot.');
  return { ok: true };
}

try {
  await runInstallerCli(process.argv.slice(2), { name, version, install, doctor });
} catch (error) {
  console.error(`PR Watch installer: ${error.message}`);
  process.exitCode = 1;
}
