// scripts/deploy-game.sh, the real script in a throwaway checkout, with stand-ins for rsync and ssh that only record
// their arguments: nothing leaves the machine. Holds what sethshoultes/arcade#421 added: a one-file game's picture
// ships as share.jpg, and every deploy carries version.txt with the commit it was made from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/deploy-game.sh', import.meta.url));

// A checkout with one one-file game (games/g.html and its picture) and one folder game with no build step (games/dir/).
function checkout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-game-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work'), bin = join(dir, 'bin'), calls = join(dir, 'calls');
  mkdirSync(join(work, 'scripts'), { recursive: true }); mkdirSync(join(work, 'games/dir'), { recursive: true }); mkdirSync(bin);
  copyFileSync(SCRIPT, join(work, 'scripts/deploy-game.sh'));
  writeFileSync(join(work, '.gitignore'), 'build/\n');
  writeFileSync(join(work, 'games/g.html'), '<p>one file</p>\n');
  writeFileSync(join(work, 'games/g.share.jpg'), 'JFIF');
  writeFileSync(join(work, 'games/dir/index.html'), '<p>a folder</p>\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: work, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'one');
  // A folder game with a build step (games/built/): the stand-in npm records its arguments, and its `run build`
  // writes dist/, as a real build would.
  mkdirSync(join(work, 'games/built'));
  writeFileSync(join(work, 'games/built/package.json'), '{ "scripts": { "build": "x" } }\n');
  writeFileSync(join(work, 'games/built/.gitignore'), 'dist\nnode_modules\n');
  git('add', '.'); git('commit', '-qm', 'two');
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "npm $@" >> ${JSON.stringify(calls)}\nif [ "$1 $2" = "run build" ]; then mkdir -p dist && echo '<p>built</p>' > dist/index.html && echo 'JFIF' > dist/share.jpg; fi\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  for (const tool of ['rsync', 'ssh']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $@" >> ${JSON.stringify(calls)}\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const run = (...args) => spawnSync('bash', ['scripts/deploy-game.sh', ...args], { cwd: work, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir } });
  return { work, head: git('rev-parse', 'HEAD'), run, sent: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []) };
}

test('a one-file game ships as index.html with its picture as share.jpg and version.txt naming the commit', (t) => {
  const c = checkout(t);
  const r = c.run('g', 'games/g.html');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(c.work, 'build/g')).sort(), ['index.html', 'share.jpg', 'version.txt']);
  assert.equal(readFileSync(join(c.work, 'build/g/index.html'), 'utf8'), '<p>one file</p>\n');
  assert.equal(readFileSync(join(c.work, 'build/g/share.jpg'), 'utf8'), 'JFIF');
  assert.equal(readFileSync(join(c.work, 'build/g/version.txt'), 'utf8'), `${c.head}\n`);
  const sent = c.sent();
  assert.equal(sent[0], 'rsync -avz --delete build/g/ hetzner-sites:/home/g/htdocs/g.adventurebuildr.com/');
  assert.match(sent[1], /^ssh hetzner-sites chown -R /);
  assert.equal(sent.length, 2);
});

test('a folder game with no build step ships its tree and version.txt; a game with no picture ships none', (t) => {
  const c = checkout(t);
  const r = c.run('dir-game', 'games/dir');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(c.work, 'build/dir-game')).sort(), ['index.html', 'version.txt']);
  assert.equal(readFileSync(join(c.work, 'build/dir-game/version.txt'), 'utf8'), `${c.head}\n`);
  // the site user is the slug without its hyphens
  assert.equal(c.sent()[0], 'rsync -avz --delete build/dir-game/ hetzner-sites:/home/dirgame/htdocs/dir-game.adventurebuildr.com/');
});

test('uncommitted changes to the game, or to its picture, are refused before anything is built or sent', (t) => {
  for (const [file, text] of [['games/g.html', '<p>edited</p>\n'], ['games/g.share.jpg', 'other']]) {
    const c = checkout(t);
    writeFileSync(join(c.work, file), text);
    const r = c.run('g', 'games/g.html');
    assert.notEqual(r.status, 0, file);
    assert.match(r.stderr, /uncommitted changes under games\/g\.html/);
    assert.ok(!existsSync(join(c.work, 'build')), 'nothing built');
    assert.deepEqual(c.sent(), [], 'nothing sent');
  }
});

test('an uncommitted change elsewhere in the repo does not stop a game\'s deploy', (t) => {
  const c = checkout(t);
  writeFileSync(join(c.work, 'notes.txt'), 'x\n');
  assert.equal(c.run('g', 'games/g.html').status, 0);
});

test('a folder game with a build step is installed with npm ci, built, and ships its dist/ with version.txt', (t) => {
  const c = checkout(t);
  const r = c.run('built', 'games/built');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(c.work, 'build/built')).sort(), ['index.html', 'share.jpg', 'version.txt']);
  assert.equal(readFileSync(join(c.work, 'build/built/index.html'), 'utf8'), '<p>built</p>\n');
  assert.equal(readFileSync(join(c.work, 'build/built/version.txt'), 'utf8'), `${c.head}\n`);
  // ci, never install: install may rewrite package-lock.json, and the next deploy would be refused as uncommitted
  assert.deepEqual(c.sent().slice(0, 3), ['npm ci', 'npm run build', 'rsync -avz --delete build/built/ hetzner-sites:/home/built/htdocs/built.adventurebuildr.com/']);
  // the build's own output is ignored by git, so a second deploy is not refused
  assert.equal(c.run('built', 'games/built').status, 0);
});
