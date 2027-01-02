import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const fixtureIdentity = 'Fixture <fixture@example.invalid> 1000000000 +0000';
const temporaryRef = 'refs/kwcr-fixture/tmp';

function quotePath(path: string): string {
  let out = '"';
  for (const byte of Buffer.from(path, 'utf8')) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x0a) out += '\\n';
    else if (byte === 0x0d) out += '\\r';
    else if (byte === 0x09) out += '\\t';
    else if (byte < 0x20 || byte >= 0x7f) out += '\\' + byte.toString(8).padStart(3, '0');
    else out += String.fromCharCode(byte);
  }
  return out + '"';
}

function dataBlock(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from('\n')]);
}

export function initializeFixture(fixture: Fixture, directory = process.cwd()) {
  const root = mkdtempSync(join(resolve(directory), '.eval-'));
  function git(args: string[], input?: string | Buffer): string {
    const env = fixtureEnvironment();
    return execFileSync('git', ['-c', `core.hooksPath=${env.GIT_CONFIG_GLOBAL}`, '-c', 'core.autocrlf=false', ...args], {
      cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }).trim();
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  function importCommits(commits: { files: Snapshot; message: string; parents: string[] }[]): string[] {
    const parts: Buffer[] = [];
    commits.forEach((commit, index) => {
      const mark = index + 1;
      parts.push(Buffer.from(`commit ${temporaryRef}\nmark :${mark}\nauthor ${fixtureIdentity}\ncommitter ${fixtureIdentity}\n`));
      parts.push(dataBlock(commit.message));
      if (commit.parents.length) {
        parts.push(Buffer.from(`from ${commit.parents[0]}\n`));
        for (const parent of commit.parents.slice(1)) parts.push(Buffer.from(`merge ${parent}\n`));
      }
      parts.push(Buffer.from('deleteall\n'));
      for (const [path, text] of Object.entries(commit.files)) {
        parts.push(Buffer.from(`M 100644 inline ${quotePath(path)}\n`));
        parts.push(dataBlock(expand(text)));
      }
    });
    parts.push(Buffer.from('done\n'));
    const marksFile = join(root, '.git', 'kwcr-fixture-marks');
    try {
      git(['fast-import', '--quiet', '--done', `--export-marks=${marksFile}`], Buffer.concat(parts));
      const marks = new Map<string, string>();
      for (const line of readFileSync(marksFile, 'utf8').trim().split('\n')) {
        const [mark, sha] = line.trim().split(' ');
        if (mark && sha) marks.set(mark, sha);
      }
      const shas = commits.map((_, index) => {
        const sha = marks.get(`:${index + 1}`);
        if (!sha) throw new Error('Missing fast-import mark');
        return sha;
      });
      git(['update-ref', '-d', temporaryRef]);
      return shas;
    } finally {
      rmSync(marksFile, { force: true });
    }
  }
  function storeSnapshot(files: Snapshot, message: string, parents: string[] = []): string {
    return importCommits([{ files, message, parents }])[0];
  }
  function storeIndex(message: string, parents: string[]): string {
    const tree = git(['write-tree']);
    const data = `tree ${tree}\n${parents.map(parent => `parent ${parent}\n`).join('')}`
      + `author ${fixtureIdentity}\ncommitter ${fixtureIdentity}\n\n${message}\n`;
    return git(['hash-object', '-w', '-t', 'commit', '--stdin'], data);
  }
  try {
    git(['init', '-q', '--template=']);
    const [base, head] = importCommits([
      { files: fixture.base, message: 'chore: initial snapshot', parents: [] },
      { files: fixture.head, message: 'feat: update module logic', parents: [':1'] },
    ]);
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
