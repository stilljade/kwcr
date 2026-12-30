import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const { name, version: release } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const archive = name.replace(/^@/, '').replace('/', '-') + '-' + release + '.tgz';
assert.match(archive, /^[a-zA-Z0-9_.+-]+$/);
const root = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'kwcr-pack-smoke-'));
if (process.argv[2]) mkdirSync(root);
const npm = (args, cwd, env = process.env) => {
  const options = { cwd, env, stdio: 'inherit' };
  // The Windows npm shim is a batch file. Validate the dynamic archive name above.
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], options);
  else execFileSync('npm', args, options);
};

try {
  writeFileSync(join(root, 'package.json'), '{"private":true}\n');
  npm(['pack'], repo, { ...process.env, npm_config_pack_destination: root });
  const tar = (...args) => execFileSync('tar', args, { cwd: root, encoding: 'utf8' });
  const entries = tar('-tzf', archive).split(/\r?\n/);
  assert(entries.includes('package/bin/kwcr.mjs'));
  for (const template of ['github-action-kwcr.yml', 'gitlab-ci-kwcr.yml']) {
    assert(entries.includes('package/templates/' + template), template);
  }
  assert(!entries.some(path => /^package\/(eval|tests|scripts)\//.test(path)));
  const entry = tar('-xOzf', archive, 'package/bin/kwcr.mjs');
  assert(entry.startsWith('#!/usr/bin/env node\n') && !entry.includes('\r'));
  npm(['install', '--no-audit', '--no-fund', '--prefer-offline', './' + archive], root);
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|KWCR_|DEEPSEEK_|OPENAI_|ANTHROPIC_)/i.test(key)) delete env[key];
  }
  const options = { cwd: root, env, encoding: 'utf8', stdio: 'pipe' };
  execFileSync('git', ['init', '-q'], options);
  const bin = join(root, 'node_modules', name, 'bin', 'kwcr.mjs');
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], options);
  const version = run('--version').trim();
  assert.equal(version, `kwcr v${release}`);
  assert.match(run('check', '--help'), /kwcr check/);
  const shim = join('node_modules', '.bin', process.platform === 'win32' ? 'kwcr.cmd' : 'kwcr');
  const invoke = (...args) => {
    return process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', shim, ...args], options)
      : execFileSync(shim, args, options);
  };
  assert.equal(invoke('--version').trim(), version);
  assert.equal(invoke('-h'), invoke('--help'));
  assert.match(invoke('check', '--help'), /kwcr check/);
  const result = JSON.parse(invoke('check', '--staged', '--json', '--no-save'));
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.meta.mode, 'staged');
  assert.deepEqual(result.findings, []);
  assert.equal(result.usage.requests, 0);
  assert.throws(() => invoke('eval', '--suite', 'dev', '--dry-run'), error =>
    error.status === 3 && /Evaluation suites run from a source checkout/.test(error.stderr + error.stdout));
  console.log(`${version} passed archive, version, help, empty staged review and eval checks.`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
