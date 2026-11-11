'use strict';

/**
 * autopause: project-root resolution, the "disabled" log line, the quiet gate
 * (clear only when the session is inactive) and the resume prompt handed to
 * the clear command.
 *
 * Contract (docs/reference/autopause-contract.md#quiet-gate):
 *  - the hooks act on CLAUDE_PROJECT_DIR or the nearest ancestor of cwd with
 *    .planning/config.json — a session that `cd .planning` keeps working;
 *  - a done pause is NOT cleared at once: a detached waiter clears only when
 *    every enabled check is quiet, re-checking without needing a Stop;
 *  - activity after the pause was done voids it (repause-needed → the next
 *    Stop blocks with "pause again"); a bounded wait gives up without clearing.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup, waitFor } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const shared = require('../hooks/lib/autopause-shared.js');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const PAUSE = path.join(__dirname, '..', 'hooks', 'gsd-pause-hook.js');
const RESUME = path.join(__dirname, '..', 'hooks', 'gsd-resume-hook.js');
const HOOK_TIMEOUT_MS = 60000;
const NOW = Date.parse('2026-11-12T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function tmp(t, prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => cleanup(d));
  return d;
}

function jsonl(lines) { return lines.map((o) => JSON.stringify(o)).join('\n') + '\n'; }
const human = (ms, text = 'hi') => ({ type: 'user', timestamp: iso(ms), origin: { kind: 'human' }, message: { role: 'user', content: text } });
const peer = (ms) => ({ type: 'user', timestamp: iso(ms), origin: { kind: 'peer' }, message: { role: 'user', content: '<task-notification>' } });
const toolResult = (ms) => ({ type: 'user', timestamp: iso(ms), message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } });
const say = (ms, text = 'ok') => ({ type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tool = (ms) => ({ type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
const queue = (ms, operation) => ({ type: 'queue-operation', timestamp: iso(ms), operation });

describe('resolveProjectRoot', () => {
  test('CLAUDE_PROJECT_DIR, else the nearest ancestor of cwd with .planning/config.json, else cwd', (t) => {
    const root = tmp(t, 'gsd-ap-root-');
    fs.mkdirSync(path.join(root, '.planning', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), '{}');
    const sub = path.join(root, '.planning');
    assert.deepEqual(shared.resolveProjectRoot(root, {}), { root, how: 'cwd', found: true });
    const r = shared.resolveProjectRoot(sub, {});
    assert.equal(r.root, root, 'cwd = .planning resolves to the project');
    assert.match(r.how, /ancestor of cwd/);
    assert.equal(shared.resolveProjectRoot(path.join(sub, 'sessions'), {}).root, root);
    const other = tmp(t, 'gsd-ap-other-');
    assert.equal(shared.resolveProjectRoot(other, { CLAUDE_PROJECT_DIR: root }).root, root, 'CLAUDE_PROJECT_DIR wins');
    assert.equal(shared.resolveProjectRoot(other, { CLAUDE_PROJECT_DIR: other }).found, false, 'a CLAUDE_PROJECT_DIR without config is ignored');
    assert.equal(shared.resolveProjectRoot(other, {}).root, other);
  });
});

describe('config view', () => {
  test('quiet_* keys: numbers ≥ 0, booleans, checks as a list or a string; resume_prompt derivation', () => {
    const d = shared.readAutopauseConfig('', {});
    assert.equal(d.quiet_gate, true);
    assert.equal(d.quiet_idle_s, 60);
    const c = shared.readAutopauseConfig('', { autopause: { quiet_gate: false, quiet_idle_s: '5', quiet_human_s: -1, quiet_max_wait_min: 'x', quiet_checks: ['status', 'queue'] } });
    assert.equal(c.quiet_gate, false);
    assert.equal(c.quiet_idle_s, 5);
    assert.equal(c.quiet_human_s, 300, 'negative → default');
    assert.equal(c.quiet_max_wait_min, 120, 'not a number → default');
    assert.deepEqual([...shared.quietSettings(c).checks].sort(), ['queue', 'status']);
    assert.deepEqual([...shared.quietSettings(shared.readAutopauseConfig('', { autopause: { quiet_checks: 'status, bogus' } })).checks], ['status']);
    assert.equal(shared.resumePrompt(shared.readAutopauseConfig('', { autopause: { resume_skill: 'kagefumi-resume' } })), '/kagefumi-resume');
    assert.equal(shared.resumePrompt(shared.readAutopauseConfig('', { autopause: { resume_skill: 'x', resume_prompt: 'go on' } })), 'go on');
    assert.equal(shared.resumePrompt(d), shared.DEFAULT_RESUME_PROMPT);
  });
});

describe('transcriptFacts / assessQuiet', () => {
  function setup(t, lines, session) {
    const cfg = tmp(t, 'gsd-ap-cfg-');
    fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'sessions', '4242.json'), JSON.stringify(Object.assign({ sessionId: 'SID', status: 'idle', statusUpdatedAt: NOW - 600000 }, session || {})));
    const tp = path.join(cfg, 'SID.jsonl');
    fs.writeFileSync(tp, jsonl(lines));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
    return { cfg, tp };
  }
  const settings = (over) => shared.quietSettings(shared.readAutopauseConfig('', { autopause: Object.assign({ quiet_checks: 'status,human,queue,progress,subagents' }, over || {}) }));
  const assess = (tp, since, over) => shared.assessQuiet({ sid: 'SID', pid: 4242, transcriptPath: tp, sinceMs: since, settings: settings(over), nowMs: NOW });

  test('facts: human vs peer prompts, tool results are not prompts, queue balance, activity since', (t) => {
    const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000), peer(NOW - 800000), tool(NOW - 700000), toolResult(NOW - 690000), queue(NOW - 100, 'enqueue'), queue(NOW - 90, 'enqueue'), queue(NOW - 80, 'dequeue')]);
    const f = shared.transcriptFacts(tp, NOW - 750000);
    assert.equal(f.lastHumanMs, NOW - 900000);
    assert.equal(f.lastPromptMs, NOW - 800000);
    assert.equal(f.queued, 1);
    assert.equal(f.toolUseSince, 1);
    assert.equal(f.humanSince, 0);
    assert.equal(shared.transcriptFacts(path.join(os.tmpdir(), 'nope-none.jsonl'), 0), null);
  });

  test('quiet: idle long enough, old human input, nothing queued, no activity since', (t) => {
    const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000)]);
    const a = assess(tp, NOW - 60000);
    assert.equal(a.quiet, true, a.reasons.join('; '));
    assert.equal(a.progressed, false);
  });

  test('not quiet: busy / idle too short / session id changed / no record', (t) => {
    let { tp } = setup(t, [human(NOW - 900000)], { status: 'busy' });
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /status busy/);
    ({ tp } = setup(t, [human(NOW - 900000)], { statusUpdatedAt: NOW - 5000 }));
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /idle 5 s < 60 s/);
    ({ tp } = setup(t, [human(NOW - 900000)], { sessionId: 'OTHER' }));
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /session id changed/);
  });

  test('human: input just now → not quiet; the reply as the last turn counts from its end; a later automated turn does not', (t) => {
    let { tp } = setup(t, [human(NOW - 60000)]);
    assert.match(assess(tp, NOW - 600000 * 10).reasons.join(';'), /since the human's last input/);
    ({ tp } = setup(t, [human(NOW - 900000), say(NOW - 30000)]));
    assert.match(assess(tp, NOW - 1).reasons.join(';'), /30 s since the human's last input or its reply/);
    ({ tp } = setup(t, [human(NOW - 900000), say(NOW - 890000), peer(NOW - 40000), say(NOW - 30000)]));
    assert.equal(assess(tp, NOW - 1).quiet, true, 'the last turn answers a task notification, not the human');
  });

  test('queued message → not quiet; progress after the pause → progressed', (t) => {
    let { tp } = setup(t, [human(NOW - 900000), queue(NOW - 100, 'enqueue')]);
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /1 queued message/);
    ({ tp } = setup(t, [human(NOW - 900000), tool(NOW - 1000)]));
    const a = assess(tp, NOW - 60000);
    assert.equal(a.progressed, true);
    assert.match(a.reasons[0], /conversation progressed after the pause was done \(0 human prompt\(s\), 1 tool call\(s\)\)/);
    ({ tp } = setup(t, [human(NOW - 1000)]));
    assert.equal(assess(tp, NOW - 60000).progressed, true, 'a human prompt after the pause');
    assert.equal(assess(tp, NOW - 60000, { quiet_checks: 'status' }).quiet, true, 'checks are switchable');
  });

  test('subagents: running, finished with "Waiting…", stale ones ignored', (t) => {
    const { tp } = setup(t, [human(NOW - 900000)]);
    const sub = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const agent = (id, meta, lines) => {
      fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify(meta));
      fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), jsonl(lines));
    };
    agent('done', { finished: true }, [say(NOW - 1000, 'Report: all good')]);
    const live = () => shared.liveSubagents(tp, settings(), Date.now());
    assert.deepEqual(live(), []);
    agent('wait', { finished: true }, [say(NOW - 1000, 'Waiting for the job notification.')]);
    assert.deepEqual(live(), ['wait (finished with "Waiting…")']);
    agent('run', {}, [say(NOW - 1000, 'working')]);
    assert.equal(live().length, 2);
    const old = (Date.now() - 7 * 3600000) / 1000;
    fs.utimesSync(path.join(sub, 'agent-run.jsonl'), old, old);
    fs.utimesSync(path.join(sub, 'agent-wait.jsonl'), old, old);
    assert.deepEqual(live(), [], 'older than quiet_subagent_stale_h → not counted');
  });

  test('children: only tool shells (quiet_child_match) not ignored (quiet_child_ignore)', (t) => {
    const bin = tmp(t, 'gsd-ap-ps-');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nprintf "  11  4242 /bin/bash -c source /h/.claude/shell-snapshots/s.sh && sleep 99\\n  12  4242 npm exec some-mcp\\n  13  999 /bin/bash -c source /h/.claude/shell-snapshots/s.sh\\n  14  4242 /bin/bash -c source /h/.claude/shell-snapshots/s.sh && tail -f resident.log\\n"\n');
    fs.chmodSync(path.join(bin, 'ps'), 0o755);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prev}`;
    t.after(() => { process.env.PATH = prev; });
    assert.deepEqual(shared.liveToolChildren(4242, settings()).map((k) => k.pid), [11, 14]);
    assert.deepEqual(shared.liveToolChildren(4242, settings({ quiet_child_ignore: 'resident\\.log' })).map((k) => k.pid), [11]);
  });
});

describe('end to end', () => {
  function makeProject(t, autopause, session) {
    const dir = tmp(t, 'gsd-ap-gate-');
    const cfg = tmp(t, 'gsd-ap-gate-cfg-');
    fs.mkdirSync(path.join(dir, '.planning', 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(cfg, 'projects', 'p'), { recursive: true });
    writeSession(cfg, session || {});
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: Object.assign({ enabled: true, quiet_idle_s: 0, quiet_human_s: 1, quiet_checks: 'status,human,queue,progress,subagents' }, autopause) }));
    const tp = path.join(cfg, 'projects', 'p', 'SID.jsonl');
    fs.writeFileSync(tp, jsonl([human(Date.now() - 600000), say(Date.now() - 590000)]));
    return { dir, cfg, tp };
  }
  function writeSession(cfg, over) {
    fs.writeFileSync(path.join(cfg, 'sessions', '4242.json'), JSON.stringify(Object.assign({ sessionId: 'SID', name: 'pane', status: 'idle', statusUpdatedAt: Date.now() - 600000 }, over)));
  }
  function run(hook, dir, cfg, input, extraEnv = {}, cwd = dir) {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, GSD_AUTOPAUSE_QUIET_POLL_MS: '150', ...extraEnv };
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.CLAUDE_PROJECT_DIR;
    const r = runHook(hook, [], { input: JSON.stringify({ cwd, ...input }), env, timeoutMs: HOOK_TIMEOUT_MS, cwd });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { json = null; }
    return { ...r, json };
  }
  const sdir = (dir) => path.join(dir, '.claude', 'gsd-resume');
  const readState = (dir) => JSON.parse(fs.readFileSync(path.join(sdir(dir), 'state.SID.json'), 'utf8'));
  const writeState = (dir, st) => { fs.mkdirSync(sdir(dir), { recursive: true }); fs.writeFileSync(path.join(sdir(dir), 'state.SID.json'), JSON.stringify(st)); };
  const readLog = (dir) => { try { return fs.readFileSync(path.join(sdir(dir), 'gsd-pause-hook.log'), 'utf8'); } catch { return ''; } };
  function markerCmd(t, dir) {
    const marker = path.join(dir, 'clear-marker.json');
    const script = path.join(dir, 'clear.cjs');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GSD_CLEAR_')))));\n`);
    return { marker, cmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` };
  }
  function doneCmd(dir) {
    const script = path.join(dir, 'done.cjs');
    fs.writeFileSync(script, 'process.exit(0);\n');
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  }
  const requested = () => ({ phase: 'pause-requested', requested_at: new Date(Date.now() - 60000).toISOString() });
  const killWaiter = (dir) => { try { const st = readState(dir); if (st.await_pid) process.kill(st.await_pid); } catch { /* gone */ } };

  test('cwd = .planning: the Stop still finds the project and requests the pause', (t) => {
    const { dir, cfg } = makeProject(t, { threshold_used_pct: 30 });
    const ctx = path.join(os.tmpdir(), 'claude-ctx-SID.json');
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 40 }));
    t.after(() => { try { fs.unlinkSync(ctx); } catch { /* gone */ } });
    const r = run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false }, {}, path.join(dir, '.planning'));
    assert.equal(r.json && r.json.decision, 'block', r.stderr);
    assert.equal(readState(dir).phase, 'pause-requested');
    assert.ok(!fs.existsSync(path.join(dir, '.planning', '.claude')), 'nothing written under cwd');
  });

  test('autopause off in a project with config → one line in <config>/logs, once per session', (t) => {
    const { dir, cfg } = makeProject(t, { enabled: false });
    for (let i = 0; i < 2; i += 1) run(PAUSE, dir, cfg, { session_id: `SID-OFF-${process.pid}`, stop_hook_active: false }, {}, path.join(dir, '.planning'));
    const log = fs.readFileSync(path.join(cfg, 'logs', 'gsd-autopause.log'), 'utf8');
    assert.equal(splitLines(log.trim()).length, 1, log);
    assert.match(log, /gsd-pause-hook .* autopause\.enabled is not true: root=.* \(ancestor of cwd .*\) cwd=.*\.planning config=/);
    assert.ok(!fs.existsSync(sdir(dir)), 'nothing written into the project');
  });

  test('done → clear deferred; a Stop while waiting is a no-op; quiet → clear_command with GSD_CLEAR_RESUME_PROMPT', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, done_command: doneCmd(dir), clear_command: cmd, resume_skill: 'kagefumi-resume' } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    const r = run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', r.stderr);
    let st = readState(dir);
    assert.equal(st.phase, 'clear-deferred');
    assert.ok(st.await_pid > 0);
    await waitFor(() => /status busy/.test(readState(dir).reason || ''), { timeoutMs: PROBE_TIMEOUT_MS, message: 'deferral reason not recorded' });
    assert.ok(!fs.existsSync(marker), 'busy → not cleared');
    const again = run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(again.stdout.trim(), '');
    assert.match(readLog(dir), /no-op: clear deferred \(waiter \d+: .*status busy/);
    writeSession(cfg, { status: 'idle', statusUpdatedAt: Date.now() - 1000 });
    await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: 'quiet → clear_command not spawned' });
    const env = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(env.GSD_CLEAR_SESSION_ID, 'SID');
    assert.equal(env.GSD_CLEAR_CLAUDE_PID, '4242');
    assert.equal(env.GSD_CLEAR_RESUME_PROMPT, '/kagefumi-resume');
    assert.equal(env.GSD_CLEAR_PROJECT_DIR, dir);
    st = readState(dir);
    assert.equal(st.phase, 'clear-spawned');
    assert.match(readLog(dir), /clear-deferred: status busy/);
    assert.match(readLog(dir), /quiet gate passed after/);
  });

  test('activity after the pause → repause-needed → the next Stop blocks with "pause again" and re-arms', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, done_command: doneCmd(dir), clear_command: cmd, pause_skill: 'kagefumi-pause' } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(readState(dir).phase, 'clear-deferred');
    fs.appendFileSync(tp, jsonl([tool(Date.now() + 1000)]));
    await waitFor(() => readState(dir).phase === 'repause-needed', { timeoutMs: PROBE_TIMEOUT_MS, message: 'waiter did not void the pause' });
    assert.ok(!fs.existsSync(marker), 'never cleared');
    const r = run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.json && r.json.decision, 'block', r.stdout + r.stderr);
    assert.match(r.json.reason, /The pause written earlier is void: conversation progressed/);
    assert.match(r.json.reason, /run the `kagefumi-pause` skill again/);
    const st = readState(dir);
    assert.equal(st.phase, 'pause-requested');
    assert.equal(st.repause, true);
    assert.ok(Date.parse(st.requested_at) > Date.now() - 10000, 'a fresh request: the old pause-ready no longer counts');
  });

  test('a Stop that ends a turn with activity voids the pause even before the waiter polls', (t) => {
    const { dir, cfg, tp } = makeProject(t, {});
    writeState(dir, { phase: 'clear-deferred', deferred_at: new Date(Date.now() - 5000).toISOString(), await_pid: process.pid, requested_at: new Date(Date.now() - 60000).toISOString() });
    fs.appendFileSync(tp, jsonl([human(Date.now() - 1000, 'one more thing')]));
    const r = run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.json && r.json.decision, 'block', r.stdout + r.stderr);
    assert.match(r.json.reason, /1 human prompt/);
  });

  test('never quiet → gives up after quiet_max_wait_min without clearing, notifies', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    const note = path.join(dir, 'notified.txt');
    const ns = path.join(dir, 'notify.cjs');
    fs.writeFileSync(ns, `require('fs').writeFileSync(${JSON.stringify(note)}, process.env.GSD_PAUSE_MESSAGE);\n`);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, done_command: doneCmd(dir), clear_command: cmd, quiet_max_wait_min: 0.005, notify_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(ns)}` } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    await waitFor(() => readState(dir).phase === 'clear-abandoned', { timeoutMs: PROBE_TIMEOUT_MS, message: 'waiter did not give up' });
    assert.ok(!fs.existsSync(marker));
    await waitFor(() => fs.existsSync(note), { timeoutMs: PROBE_TIMEOUT_MS, message: 'not notified' });
    assert.match(fs.readFileSync(note, 'utf8'), /not cleared — the session did not become quiet within/);
  });

  test('a dead waiter does not wedge the session: clear-abandoned, then the normal request path', (t) => {
    const { dir, cfg, tp } = makeProject(t, {});
    writeState(dir, { phase: 'clear-deferred', deferred_at: new Date().toISOString(), await_pid: 2147483646 });
    run(PAUSE, dir, cfg, { session_id: 'SID', stop_hook_active: false, transcript_path: tp });
    assert.equal(readState(dir).phase, 'clear-abandoned');
    assert.match(readLog(dir), /waiter 2147483646 is gone/);
  });

  test('resume hook with cwd = .planning still consumes the pending record (project-owned resume)', (t) => {
    const { dir, cfg } = makeProject(t, {});
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, resume_skill: 'kagefumi-resume' } }));
    writeSession(cfg, { sessionId: 'NEW' });
    fs.mkdirSync(sdir(dir), { recursive: true });
    fs.writeFileSync(path.join(sdir(dir), 'pending.json'), JSON.stringify({ version: 1, at: new Date().toISOString(), claude_pid: 4242, old_sid: 'SID', only_clear: true }));
    const r = run(RESUME, dir, cfg, { source: 'clear', session_id: 'NEW' }, {}, path.join(dir, '.planning'));
    assert.match((r.json && r.json.hookSpecificOutput.additionalContext) || '', /Run `\/kagefumi-resume` first/, r.stdout + r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sdir(dir), 'resumed.json'), 'utf8')).new_sid, 'NEW');
  });
});
