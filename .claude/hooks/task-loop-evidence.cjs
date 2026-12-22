#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const TOKEN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_OUTPUT = 2 * 1024 * 1024;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const validID = (value) => typeof value === 'string' && TOKEN.test(value);
const fail = (condition, message) => { if (!condition) throw new Error(message); };
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, maxBuffer: 16 * MAX_OUTPUT, timeout: 4000 });
  fail(r.status === 0, 'Cannot read the Git worktree. Use an initialized worktree and retry.');
  return r.stdout;
}

function context(cwd) {
  const root = git(cwd, 'rev-parse', '--show-toplevel').toString().replace(/\n$/, '');
  const gitDir = git(root, 'rev-parse', '--absolute-git-dir').toString().replace(/\n$/, '');
  return { root, active: path.join(gitDir, 'oc-task-loop-evidence.json') };
}

function state(ctx) {
  let data;
  try { data = fs.readFileSync(ctx.active, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const s = JSON.parse(data);
  fail(s?.version === 1 && validID(s.slug) && typeof s.run === 'string'
    && /^[a-f0-9-]{36}$/.test(s.run) && ['observe', 'enforce'].includes(s.mode)
    && Array.isArray(s.required) && s.required.length > 0 && s.required.every(validID)
    && s.required.length === new Set(s.required).size,
  'The active evidence setup is malformed. Inspect it before continuing.');
  return s;
}

function atomic(file, data) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

function checksDirectory(ctx, s, create = false) {
  let dir = ctx.root;
  for (const name of ['planning', 'task-loop', s.slug, 'verify', '.stop-evidence']) {
    dir = path.join(dir, name);
    if (create) {
      try { fs.mkdirSync(dir); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    } else if (!fs.existsSync(dir)) {
      return null;
    }
    fail(fs.lstatSync(dir).isDirectory(), `Expected a real directory at ${path.relative(ctx.root, dir)}.`);
  }
  return dir;
}

// Git-index state plus tracked and non-ignored untracked worktree entries. Only the
// checker-owned receipt directory is excluded, so the runner cannot stale its own receipts.
function snapshot(ctx, s) {
  const exclude = `:(exclude)planning/task-loop/${s.slug}/verify/.stop-evidence/**`;
  const hash = createHash('sha256');
  const field = (v) => hash.update(`${v.length}:`).update(v);
  field(git(ctx.root, 'rev-parse', 'HEAD'));
  field(git(ctx.root, 'ls-files', '--stage', '-z', '--', '.', exclude));
  const raw = git(ctx.root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.', exclude);
  const names = raw.toString('utf8');
  fail(Buffer.from(names, 'utf8').equals(raw), 'Snapshot cannot validate a non-UTF-8 filename.');
  const filenames = [...new Set(names.split('\0').filter(Boolean))].sort();
  for (const filename of filenames) {
    const full = path.join(ctx.root, filename);
    field(Buffer.from(filename));
    let info;
    try { info = fs.lstatSync(full); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { field(Buffer.from('missing')); continue; } throw e; }
    if (info.isSymbolicLink()) {
      field(Buffer.from('symlink'));
      field(fs.readlinkSync(full, { encoding: 'buffer' }));
    } else {
      fail(info.isFile(), `Snapshot cannot validate ${filename}; use a pilot without submodules.`);
      field(Buffer.from(info.mode & 0o111 ? 'executable' : 'file'));
      field(Buffer.from(digest(fs.readFileSync(full))));
    }
  }
  return hash.digest('hex');
}

function readPlain(file) {
  const info = fs.lstatSync(file);
  fail(info.isFile() && info.size <= 3 * MAX_OUTPUT, `Invalid evidence file: ${path.basename(file)}.`);
  return fs.readFileSync(file);
}

function evaluate(ctx, s) {
  if (!s) return { result: 'not-applicable', reason: 'No task-loop evidence pilot is enrolled.' };
  const out = (result, reason) => ({ result, mode: s.mode, task: s.slug, reason });
  if (s.paused) return out('paused', `Task is incomplete: ${s.paused}`);
  const dir = checksDirectory(ctx, s);
  if (!dir) return out('block', `Missing receipt for ${s.required[0]}. Run the required check through the evidence runner.`);
  const current = snapshot(ctx, s);
  for (const id of s.required) {
    try {
      const p = JSON.parse(readPlain(path.join(dir, `${id}.json`)));
      if (p?.version !== 1 || p.run !== s.run || p.slug !== s.slug || p.id !== id) {
        return out('block', `Wrong or malformed receipt for ${id}. Run it for this enrollment.`);
      }
      if (p.before !== current || p.after !== current) return out('block', `Stale receipt for ${id}. Rerun it on the current worktree.`);
      if (p.status !== 0) return out('block', `Check ${id} failed or did not finish. Inspect its log and rerun it.`);
      const log = readPlain(path.join(dir, `${id}.log`));
      if (p.log !== digest(log)) return out('block', `Log for ${id} no longer matches its receipt. Rerun it.`);
    } catch (error) {
      const state = error.code === 'ENOENT' ? 'Missing' : 'Invalid';
      return out('block', `${state} receipt or log for ${id}. Run the required check through the evidence runner.`);
    }
  }
  return out('pass', 'All enrolled checks passed against the current worktree snapshot.');
}

function hook() {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  fail(event?.hook_event_name === 'Stop' && typeof event.cwd === 'string', 'Invalid Claude Code Stop event.');
  const ctx = context(event.cwd);
  const result = evaluate(ctx, state(ctx));
  if (result.result === 'block' && result.mode === 'enforce') {
    const reason = `OC EVIDENCE INCOMPLETE: ${result.reason}`;
    // One retry is enough. A second stop still isn't a passing evidence verdict.
    print(event.stop_hook_active ? { continue: false, stopReason: reason } : { decision: 'block', reason });
  } else if (result.result === 'paused' || result.mode === 'observe') {
    print({ systemMessage: `OC evidence ${result.result}: ${result.reason}` });
  } else {
    print({});
  }
}

function command([action, ...args]) {
  if (action === 'stop') return hook();
  const ctx = context(process.cwd());
  const s = state(ctx);
  if (action === 'begin') {
    const [slug, mode, ...required] = args;
    fail(!s, 'This worktree has an enrolled task. Run finish or abandon before starting another.');
    fail(validID(slug) && ['observe', 'enforce'].includes(mode) && required.length > 0
      && required.every(validID) && required.length === new Set(required).size,
    'Usage: begin <task-slug> <observe|enforce> <check-id> [...]');
    fs.writeFileSync(ctx.active, `${JSON.stringify({ version: 1, slug, mode, required, run: randomUUID() })}\n`,
      { flag: 'wx', mode: 0o600 });
    return print({ result: 'enrolled', slug, mode, required });
  }
  if (action === 'check') {
    const decision = evaluate(ctx, s);
    print(decision);
    if (decision.result === 'block') process.exitCode = 1;
    return;
  }
  fail(s, 'No task-loop evidence pilot is enrolled in this worktree.');
  if (action === 'run') {
    const [id, sep, executable, ...argv] = args;
    fail(!s.paused && s.required.includes(id) && sep === '--' && executable,
      'Resume first if paused. Usage: run <required-check-id> -- <executable> [args...]');
    const dir = checksDirectory(ctx, s, true);
    const before = snapshot(ctx, s);
    // Never evaluate a command from a receipt, the hook payload, or the task spec.
    const child = spawnSync(executable, argv, { cwd: ctx.root, maxBuffer: MAX_OUTPUT, timeout: 120000 });
    const log = Buffer.concat([Buffer.from('STDOUT\n'),child.stdout || Buffer.alloc(0),
      Buffer.from('\nSTDERR\n'),child.stderr || Buffer.alloc(0),
      Buffer.from(child.error ? `\nRunner error: ${child.error.code || 'unknown'}\n` : '')]);
    const after = snapshot(ctx, s);
    fail(state(ctx)?.run === s.run, 'This enrollment changed while the check was running.');
    atomic(path.join(dir, `${id}.log`), log);
    atomic(path.join(dir, `${id}.json`), `${JSON.stringify({ version: 1, run: s.run, slug: s.slug,
      id, before, after, status: child.error ? null : child.status, log: digest(log) })}\n`);
    const passed = !child.error && child.status === 0 && before === after;
    print({ result: passed ? 'pass' : 'block', id, log: path.relative(ctx.root, path.join(dir, `${id}.log`)) });
    if (!passed) process.exitCode = 1;
    return;
  }
  if (action === 'pause') {
    const reason = args.join(' ').trim();
    fail(reason && reason.length <= 500, 'Usage: pause <reason the work is incomplete>');
    atomic(ctx.active, `${JSON.stringify({ ...s, paused: reason })}\n`);
    return print({ result: 'paused', task: s.slug, reason });
  }
  if (action === 'resume') {
    delete s.paused;
    atomic(ctx.active, `${JSON.stringify(s)}\n`);
    return print({ result: 'resumed', task: s.slug });
  }
  if (action === 'finish' || action === 'abandon') {
    if (action === 'finish') {
      const report = evaluate(ctx, s);
      fail(report.result === 'pass', report.reason);
    }
    fs.unlinkSync(ctx.active);
    return print({ result: action === 'finish' ? 'finished' : 'abandoned-incomplete', task: s.slug });
  }
  throw new Error('Use begin, run, check, pause, resume, finish, or abandon.');
}

try { command(process.argv.slice(2)); }
catch (error) {
  if (process.argv[2] === 'stop') {
    print({ continue: false, stopReason: `OC evidence check unavailable: ${error.message}` });
  } else {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
