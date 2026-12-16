#!/usr/bin/env node
// Packages Otto for this machine's platform: otto-<version>-<os>-<arch>.tar.gz, everything a machine runs (the CLI,
// the device, the eyes MCP server, the adapters, the desktop helpers), their production dependencies (node-datachannel
// built for this platform) and the Node running this, with bin/otto and install.sh (install/package/). No repo and no
// Node needed where it's installed: unpack it and run its install.sh.
//
//   node tools/package.mjs [--out DIR] [--install]     --install: install it here once it's made
//
// The hub (box/relay, box/bots) isn't in it: the deploy box runs those from source.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = n => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : (process.argv[i + 1] ?? true); };
const OUT = path.resolve(String(arg('out') ?? path.join(REPO, 'dist-packages')));
const run = (cmd, args, cwd = REPO) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' }).trim();

// Version: the day and the commit (dirty: built from changes not committed)
const sha = git('rev-parse', '--short', 'HEAD');
const dirty = git('status', '--porcelain', '--untracked-files=no', '--', 'cli', 'box/device', 'mcp', 'adapters', 'install', 'web') ? '-dirty' : '';
const day = new Date().toISOString().slice(0, 10).replaceAll('-', '.');
const VER = `${day}-${sha}${dirty}`;
const NAME = `otto-${VER}-${process.platform}-${process.arch}`;

console.log(`building ${VER}`);
run('npm', ['run', 'build', '-w', 'cli', '-w', 'box/device', '-w', 'mcp']);

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-package-'));
const root = path.join(stage, `otto-${VER}`);
fs.mkdirSync(root);
const copy = (rel, filter = () => true) => {
  const from = path.join(REPO, rel);
  if (!fs.existsSync(from)) throw new Error(`missing ${rel}`);
  fs.cpSync(from, path.join(root, rel), { recursive: true, filter: f => !/[/\\](node_modules|test|\.git)([/\\]|$)/.test(path.relative(REPO, f)) && filter(f) });
};
for (const w of ['cli', 'box/device', 'mcp']) { copy(`${w}/package.json`); copy(`${w}/dist`); }
copy('adapters');
copy('web/vendor/novnc/core');
copy('install/desktop', f => !f.endsWith('/otto-display')); // the Mac's display helper is built there, from its .m
if (process.platform === 'darwin' && !fs.existsSync(path.join(REPO, 'install/macos/otto-mac'))) throw new Error('install/macos/otto-mac was not built (swiftc: xcode-select --install)');
copy('install/macos');
copy('LICENSE');
copy('package-lock.json');
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
  name: 'otto', version: '0.0.0', private: true, license: 'MIT', workspaces: ['cli', 'box/device', 'mcp', 'adapters'],
}, null, 2) + '\n');
fs.writeFileSync(path.join(root, 'VERSION'), VER + '\n');

console.log('dependencies (production only)');
run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], root);
fs.rmSync(path.join(root, 'package-lock.json'));

// Its Node, its command, its installer
fs.mkdirSync(path.join(root, 'runtime'));
fs.copyFileSync(process.execPath, path.join(root, 'runtime/node'));
fs.chmodSync(path.join(root, 'runtime/node'), 0o755);
fs.mkdirSync(path.join(root, 'bin'));
fs.copyFileSync(path.join(REPO, 'install/package/otto'), path.join(root, 'bin/otto'));
fs.copyFileSync(path.join(REPO, 'install/package/install.sh'), path.join(root, 'install.sh'));
fs.chmodSync(path.join(root, 'bin/otto'), 0o755);
fs.chmodSync(path.join(root, 'install.sh'), 0o755);

// It runs: its own CLI with its own Node, from the stage
execFileSync(path.join(root, 'bin/otto'), ['help'], { stdio: 'ignore' });

fs.mkdirSync(OUT, { recursive: true });
const tarball = path.join(OUT, `${NAME}.tar.gz`);
run('tar', ['-czf', tarball, '-C', stage, `otto-${VER}`]);
console.log(`${tarball} (${(fs.statSync(tarball).size / 1e6).toFixed(0)} MB)`);

if (arg('install')) run('/bin/sh', [path.join(root, 'install.sh'), ...(arg('install') === 'no-service' ? ['--no-service'] : [])]);
fs.rmSync(stage, { recursive: true, force: true });
