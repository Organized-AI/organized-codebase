'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const runner = path.resolve(__dirname, '../.claude/hooks/task-loop-evidence.cjs');
const logs = 'planning/task-loop/save-button/verify/.stop-evidence';
const settings = require('../.claude/settings.json');

function setup(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-evidence-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Evidence test'); git('config', 'user.email', 'fixture@example.invalid');
  const write = (f, data) => fs.writeFileSync(path.join(cwd, f), data);
  write('sample.txt', 'base\n'); git('add', 'sample.txt'); git('commit', '-qm', 'Fixture');
  const call = (args, input) => {
    const r = spawnSync(process.execPath, [runner, ...args], { cwd, input, encoding: 'utf8' });
    return { status: r.status, body: r.stdout ? JSON.parse(r.stdout) : undefined, err: r.stderr };
  };
  const begin = (mode = 'enforce', ...ids) => call(['begin', 'save-button', mode, ...(ids.length ? ids : ['unit'])]);
  const run = (id = 'unit', code = 'console.log("verified")') => call(['run', id, '--', process.execPath, '-e', code]);
  const stop = (retry = false, additional = {}) => call(['stop'], JSON.stringify({
    hook_event_name: 'Stop', cwd, stop_hook_active: retry, ...additional
  }));
  return { cwd, git, write, call, begin, run, stop };
}

test('settings preserve the kata Stop and add the evidence hook next to it', () => {
  const hooks = settings.hooks.Stop.flatMap((entry) => entry.hooks);
  assert(hooks.some((entry) => entry.command === 'npx kata hook stop-conditions'));
  assert(hooks.some((entry) => entry.command === 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/task-loop-evidence.cjs" stop'));
});

test('unenrolled worktree is unchanged', (t) => {
  const x = setup(t);
  assert.equal(x.call(['check']).body.result, 'not-applicable');
  assert.deepEqual(x.stop().body, {});
});

test('missing receipt blocks, and repeated Stop ends visibly incomplete', (t) => {
  const x = setup(t); assert.equal(x.begin().status, 0);
  assert.match(x.stop().body.reason, /Missing receipt for unit/);
  assert.equal(x.stop().body.decision, 'block');
  assert.equal(x.stop(true).body.continue, false);
  assert.match(x.stop(true).body.stopReason, /INCOMPLETE/);
  assert.equal(x.call(['finish']).status, 1);
});

test('observe reports a missing result without blocking', (t) => {
  const x = setup(t); x.begin('observe');
  const { body } = x.stop();
  assert.equal(body.decision, undefined);
  assert.match(body.systemMessage, /evidence block/);
});

test('all checks on the current snapshot pass; finish disarms this worktree', (t) => {
  const x = setup(t); x.begin('enforce', 'unit', 'integration');
  assert.equal(x.run().body.result, 'pass');
  assert.match(x.call(['check']).body.reason, /Missing.*integration/);
  assert.equal(x.run('integration').body.result, 'pass');
  assert.equal(x.call(['check']).body.result, 'pass');
  assert.deepEqual(x.stop().body, {});
  assert.equal(x.call(['finish']).body.result, 'finished');
  assert.equal(x.call(['check']).body.result, 'not-applicable');
});

test('failed process and nonexistent executable do not create a passing receipt', (t) => {
  const x = setup(t); x.begin();
  assert.equal(x.run('unit', 'console.error("failed"); process.exit(3)').status, 1);
  assert.match(x.call(['check']).body.reason, /failed/);
  assert.equal(x.call(['run','unit','--','oc-no-such-program-fixture']).status, 1);
  assert.match(x.stop().body.reason, /did not finish/);
});

test('tracked, staged, untracked, and committed changes stale receipts', (t) => {
  const x = setup(t); x.begin();
  assert.equal(x.run().status, 0);
  x.write('sample.txt', 'new work');
  assert.match(x.call(['check']).body.reason, /Stale/);
  assert.equal(x.run().status, 0);
  x.git('add', 'sample.txt');
  assert.match(x.call(['check']).body.reason, /Stale/);
  assert.equal(x.run().status, 0);
  x.write('new.txt', 'new untracked work');
  assert.match(x.call(['check']).body.reason, /Stale/);
  assert.equal(x.run().status, 0);
  x.git('commit', '-qm', 'Changed');
  assert.match(x.call(['check']).body.reason, /Stale/);
});

test('a check cannot pass when its own command changes the snapshot', (t) => {
  const x = setup(t); x.begin();
  assert.equal(x.run('unit', 'require("node:fs").writeFileSync("sample.txt", "changed")').status, 1);
  assert.match(x.call(['check']).body.reason, /Stale/);
});

test('missing, malformed, wrong enrollment and modified log stay blocked', (t) => {
  const x = setup(t); x.begin(); x.run();
  x.write(`${logs}/unit.log`, 'modified');
  assert.match(x.stop().body.reason, /no longer matches/);
  x.run(); fs.unlinkSync(path.join(x.cwd, logs, 'unit.log'));
  assert.match(x.stop().body.reason, /Missing/);
  x.run(); x.write(`${logs}/unit.json`, '{bad');
  assert.match(x.stop().body.reason, /Invalid/);
  x.run(); x.call(['abandon']); x.begin();
  assert.match(x.stop().body.reason, /Wrong or malformed receipt/);
});

test('pause permits an incomplete stop without passing, then resume restores the gate', (t) => {
  const x = setup(t); x.begin();
  assert.equal(x.call(['pause','missing service']).body.result, 'paused');
  assert.match(x.stop().body.systemMessage, /Task is incomplete/);
  assert.equal(x.call(['check']).body.result, 'paused');
  assert.equal(x.call(['finish']).status, 1);
  assert.equal(x.call(['resume']).body.result, 'resumed');
  assert.equal(x.stop().body.decision, 'block');
  assert.equal(x.call(['abandon']).body.result, 'abandoned-incomplete');
});

test('separate worktrees do not share enrollment', (t) => {
  const x = setup(t);
  const another = path.join(x.cwd, 'linked');
  x.git('worktree', 'add', '-qb', 'another-pilot', another);
  x.begin();
  assert.equal(x.stop().body.decision, 'block');
  assert.deepEqual(x.stop(false, { cwd: another }).body, {});
});

test('unsafe slugs, unknown check IDs, and symlinked receipt directories are refused', (t) => {
  const x = setup(t);
  assert.equal(x.call(['begin','../outside','enforce','unit']).status, 1);
  x.begin(); assert.equal(x.run('other').status, 1);
  fs.symlinkSync(os.tmpdir(), path.join(x.cwd, 'planning'), 'dir');
  assert.equal(x.run().status, 1);
  assert.match(x.stop().body.stopReason, /Expected a real directory/);
});
