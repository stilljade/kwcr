import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gitEnvironment } from '../src/repo/git.js';

export function fixtureEnvironment(home?: string): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), ...(home === undefined ? {} : { HOME: home, USERPROFILE: home }) };
}

export const nonNeutral = /(?:tp-|fp-|bug|double-spend|leak|trap)/i;
export type Snapshot = Record<string, string>;
export type Fixture = { base: Snapshot; head: Snapshot };

export const synthetic = {
  access: ['AK', 'IA', '0SAMPLEKEY123456'].join(''),
  secret: ['sk', '-', 'syntheticFixture9271048635'].join(''),
};

export function expand(text: string): string {
  return text.replaceAll('{{SAMPLE_ACCESS}}', synthetic.access).replaceAll('{{SAMPLE_SECRET}}', synthetic.secret);
}

export function initializeFixture(fixture: Fixture, directory = process.cwd()) {
  const root = mkdtempSync(join(resolve(directory), '.eval-'));
  function git(args: string[], input?: string): string {
    const env = fixtureEnvironment();
    return execFileSync('git', ['-c', `core.hooksPath=${env.GIT_CONFIG_GLOBAL}`, '-c', 'core.autocrlf=false', ...args], {
      cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }).trim();
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  function storeSnapshot(files: Snapshot, message: string, parents: string[] = []): string {
    git(['read-tree', '--empty']);
    for (const [path, text] of Object.entries(files)) {
      const oid = git(['hash-object', '-w', '--stdin'], expand(text));
      git(['update-index', '--add', '--cacheinfo', `100644,${oid},${path}`]);
    }
    return storeIndex(message, parents);
  }
  function storeIndex(message: string, parents: string[]): string {
    const tree = git(['write-tree']);
    const identity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
    const data = `tree ${tree}\n${parents.map(parent => `parent ${parent}\n`).join('')}`
      + `author ${identity}\ncommitter ${identity}\n\n${message}\n`;
    return git(['hash-object', '-w', '-t', 'commit', '--stdin'], data);
  }
  try {
    git(['init', '-q', '--template=']);
    const base = storeSnapshot(fixture.base, 'chore: initial snapshot');
    const head = storeSnapshot(fixture.head, 'feat: update module logic', [base]);
    git(['update-ref', 'HEAD', base]);
    git(['read-tree', head]);
    for (const [path, text] of Object.entries(fixture.head)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, expand(text));
    }
    return { root, base, head, git, cleanup, storeSnapshot, storeIndex };
  } catch (error) {
    cleanup();
    throw error;
  }
}
