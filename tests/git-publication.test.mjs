import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const publish = fileURLToPath(new URL('../scripts/publish-schedules.sh', import.meta.url));
const testEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: testEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
const shell = (cwd, env, ...args) => execFileSync('bash', args, {
  cwd, env: { ...testEnv, ...env }, encoding: 'utf8', stdio: 'pipe',
});

async function repository(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outage-publication-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '--bare', '--initial-branch=main', origin);
  git(dir, 'clone', origin, work);
  git(work, 'config', 'user.name', 'Local test');
  git(work, 'config', 'user.email', 'test@example.invalid');
  await mkdir(path.join(work, 'data'));
  await mkdir(path.join(work, 'images', 'kyiv'), { recursive: true });
  const write = (name, data) => writeFile(path.join(work, name), data);
  await write('README.md', 'initial');
  await write('data/kyiv.json', '{}');
  await write('data/odesa.json', '{}');
  await write('images/kyiv/gpv-all-today.png', 'initial PNG');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'Initial commit');
  git(work, 'push', 'origin', 'HEAD:main');
  return { dir, origin, work, initial: git(work, 'rev-parse', 'HEAD'), write };
}

test('a pipeline publication writes the changed JSON and PNG in one commit', async t => {
  const { origin, work, initial, write } = await repository(t);
  await write('data/kyiv.json', '{"contentHash":"new"}');
  await write('data/odesa.json', '{"lastUpdated":"new"}');
  await write('images/kyiv/gpv-all-today.png', 'new PNG');
  await write('README.md', 'unrelated');
  shell(work, { GITHUB_RUN_ID: '42' }, publish);
  const head = git(origin, 'rev-parse', 'main');
  assert.equal(git(origin, 'rev-list', 'main'), `${head}\n${initial}`);
  assert.deepEqual(git(origin, 'diff', '--name-only', initial, head).split('\n'), [
    'data/kyiv.json', 'data/odesa.json', 'images/kyiv/gpv-all-today.png',
  ]);
  assert.equal(git(origin, 'show', 'main:README.md'), 'initial');
  shell(work, { GITHUB_RUN_ID: '43' }, publish);
  assert.equal(git(origin, 'rev-parse', 'main'), head);
});
