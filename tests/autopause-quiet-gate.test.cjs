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
const { PROBE_TIMEOUT_MS, GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const shared = require('../hooks/lib/autopause-shared.js');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const PAUSE = path.join(__dirname, '..', 'hooks', 'gsd-pause-hook.js');
const pauseHook = require('../hooks/gsd-pause-hook.js');
// What a session really says right after its pause is done (the 2026-11-12 incident: these
// last words matched a project's Japanese quiet_waiting_re and held a done pause for 20+ min).
const PAUSE_REPORTS = [
  '区切りの記録を .planning に書き、コミットしました（8407e4b7）。このあと自動で /clear が入るのを待ちます',
  'このまま /clear が自動で入るのを待ちます',
  '区切りをやり直し、記録を書き直してコミットしました。このまま /clear が自動で入るのを待ちます',
];
const JA_WAITING_RE = '^(waiting\\b|still waiting\\b|i will wait\\b)|待ち|待って|待つ';
const RESUME = path.join(__dirname, '..', 'hooks', 'gsd-resume-hook.js');
const HOOK_TIMEOUT_MS = 60000;
const NOW = Date.parse('2026-11-12T00:00:00Z');
// A live pid for the host record: the gate treats a dead Claude pid as "the session is gone".
const LIVE = process.pid;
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

describe('resolveProjectRoot: bounded', () => {
  const git = (cwd, ...args) => require('node:child_process').execFileSync('git', args, { cwd, stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
  function outer(t) {
    const root = tmp(t, 'gsd-ap-outer-');
    fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), '{"autopause":{"enabled":true}}');
    git(root, 'init', '-q', '.');
    return root;
  }
  test('a nested repository does not pick up the enclosing project', (t) => {
    const root = outer(t);
    const nested = path.join(root, 'sub', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q', '.');
    assert.equal(shared.resolveProjectRoot(nested, {}).found, false, 'git toplevel bounds the walk');
    assert.equal(shared.resolveProjectRoot(nested, { CLAUDE_PROJECT_DIR: nested }).found, false, 'CLAUDE_PROJECT_DIR bounds the walk');
    assert.equal(shared.resolveProjectRoot(path.join(root, 'sub'), {}).root, root, 'a plain subdirectory of the project still finds it');
  });
  test('a session started in .claude/worktrees/<x> (no .planning there) does not act on the main checkout', (t) => {
    const root = outer(t);
    const wt = path.join(root, '.claude', 'worktrees', 'x');
    fs.mkdirSync(wt, { recursive: true });
    assert.equal(shared.resolveProjectRoot(wt, { CLAUDE_PROJECT_DIR: wt }).found, false);
    assert.equal(shared.resolveProjectRoot(path.join(root, '.planning'), { CLAUDE_PROJECT_DIR: root }).root, root, 'cwd = .planning inside CLAUDE_PROJECT_DIR');
  });
  test('$HOME/.planning/config.json is not picked up from below $HOME', (t) => {
    const home = tmp(t, 'gsd-ap-home-');
    fs.mkdirSync(path.join(home, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(home, '.planning', 'config.json'), '{}');
    const proj = path.join(home, 'work', 'p');
    fs.mkdirSync(proj, { recursive: true });
    assert.equal(shared.resolveProjectRoot(proj, { HOME: home }).found, false);
    assert.equal(shared.resolveProjectRoot(proj, { HOME: home, CLAUDE_PROJECT_DIR: home }).found, false, 'not even with CLAUDE_PROJECT_DIR = $HOME from below');
    assert.equal(shared.resolveProjectRoot(home, { HOME: home }).found, true, 'only when cwd is $HOME itself');
  });
  test('a .planning that is its own git repository: the walk reaches the project above it', (t) => {
    const root = outer(t);
    git(path.join(root, '.planning'), 'init', '-q', '.');
    assert.equal(shared.resolveProjectRoot(path.join(root, '.planning'), {}).root, root);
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
    assert.equal(shared.resumePrompt(shared.readAutopauseConfig('', { autopause: { resume_skill: 'acme-resume' } })), '/acme-resume');
    assert.equal(shared.resumePrompt(shared.readAutopauseConfig('', { autopause: { resume_skill: 'x', resume_prompt: 'go on' } })), 'go on');
    assert.equal(shared.resumePrompt(d), shared.DEFAULT_RESUME_PROMPT);
  });
});

describe('transcriptFacts / assessQuiet', () => {
  function setup(t, lines, session) {
    const cfg = tmp(t, 'gsd-ap-cfg-');
    fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'sessions', `${LIVE}.json`), JSON.stringify(Object.assign({ sessionId: 'QGSID', status: 'idle', statusUpdatedAt: NOW - 600000 }, session || {})));
    const tp = path.join(cfg, 'QGSID.jsonl');
    fs.writeFileSync(tp, jsonl(lines));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
    return { cfg, tp };
  }
  const settings = (over) => shared.quietSettings(shared.readAutopauseConfig('', { autopause: Object.assign({ quiet_checks: 'status,human,queue,progress,subagents,waiting' }, over || {}) }));
  const assess = (tp, since, over) => shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: tp, sinceMs: since, settings: settings(over), nowMs: NOW });

  test('facts: human vs peer prompts, tool results are not prompts, queue balance, activity since', (t) => {
    const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000), peer(NOW - 800000), tool(NOW - 700000), toolResult(NOW - 690000), queue(NOW - 100, 'enqueue'), queue(NOW - 90, 'enqueue'), queue(NOW - 80, 'dequeue')]);
    const f = shared.transcriptFacts(tp, NOW - 750000);
    assert.equal(f.lastHumanMs, NOW - 900000);
    assert.equal(f.lastPromptMs, NOW - 800000);
    assert.equal(f.queued, 1);
    assert.equal(f.toolUseSince, 0); // the tool call answers a non-human (peer) prompt
    assert.equal(f.nonhumanToolUseSince, 1);
    assert.equal(f.humanSince, 0);
    assert.equal(shared.transcriptFacts(path.join(os.tmpdir(), 'nope-none.jsonl'), 0), null);
  });

  test('quiet: idle long enough, old human input, nothing queued, no activity since', (t) => {
    const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000)]);
    const a = assess(tp, NOW - 60000);
    assert.equal(a.quiet, true, a.reasons.join('; '));
    assert.equal(a.progressed, false);
  });

  test('not quiet: busy / idle too short; session id changed → gone (stop waiting)', (t) => {
    let { tp } = setup(t, [human(NOW - 900000)], { status: 'busy' });
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /status busy/);
    ({ tp } = setup(t, [human(NOW - 900000)], { statusUpdatedAt: NOW - 5000 }));
    assert.match(assess(tp, NOW - 60000).reasons.join(';'), /idle 5 s < 60 s/);
    ({ tp } = setup(t, [human(NOW - 900000)], { sessionId: 'OTHER' }));
    assert.match(assess(tp, NOW - 60000).gone, /session id changed/);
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

  test('subagents: only a running one (no finished:true) counts; finished with "Waiting…" does not; stale ones ignored', (t) => {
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
    agent('waitja', { finished: true }, [say(NOW - 1000, '通知を待ちます')]);
    assert.deepEqual(live(), [], 'a FINISHED subagent is done whatever its last words are');
    assert.deepEqual(shared.liveSubagents(tp, settings({ quiet_waiting_re: JA_WAITING_RE }), Date.now()), [], 'also with a waiting pattern that matches them');
    agent('run', {}, [say(NOW - 1000, 'Waiting for the job notification.')]);
    assert.deepEqual(live(), ['run (running)'], 'the meta has no finished:true → running');
    agent('run2', { finished: false }, [say(NOW - 1000, 'working')]);
    assert.equal(live().length, 2);
    const old = (Date.now() - 7 * 3600000) / 1000;
    fs.utimesSync(path.join(sub, 'agent-run.jsonl'), old, old);
    fs.utimesSync(path.join(sub, 'agent-run2.jsonl'), old, old);
    assert.deepEqual(live(), [], 'older than quiet_subagent_stale_h → not counted');
  });

  test('quiet_ignore_subagents / quiet_ignore_children: false defers as before, true only records the facts', (t) => {
    const { tp } = setup(t, [human(NOW - 900000)]);
    const sub = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-run.meta.json'), '{}');
    fs.writeFileSync(path.join(sub, 'agent-run.jsonl'), jsonl([say(Date.now() - 1000, 'working')]));
    const bin = tmp(t, 'gsd-ap-ign-');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nprintf "  11  ' + LIVE + ' /bin/bash -c source /h/.claude/shell-snapshots/s.sh && sleep 99\\n"\n');
    fs.chmodSync(path.join(bin, 'ps'), 0o755);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prev}`;
    t.after(() => { process.env.PATH = prev; });
    const run = (over) => shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: tp, sinceMs: NOW - 60000, settings: settings(Object.assign({ quiet_checks: 'children,subagents' }, over)), nowMs: Date.now() });
    const def = run({});
    assert.equal(def.quiet, false);
    assert.equal(def.reasons.length, 2, def.reasons.join('; '));
    assert.equal(run({ quiet_ignore_subagents: false, quiet_ignore_children: false }).reasons.length, 2);
    const noSub = run({ quiet_ignore_subagents: true });
    assert.equal(noSub.reasons.length, 1);
    assert.match(noSub.reasons[0], /background shell/);
    assert.match(noSub.facts.subagents_ignored, /run \(running\)/);
    const noKids = run({ quiet_ignore_children: true });
    assert.equal(noKids.reasons.length, 1);
    assert.match(noKids.reasons[0], /subagent/);
    assert.match(noKids.facts.children_ignored, /background shell/);
    const both = run({ quiet_ignore_subagents: true, quiet_ignore_children: true });
    assert.equal(both.quiet, true, both.reasons.join('; '));
    assert.deepEqual(both.facts.children, [11]);
    assert.ok(both.facts.subagents.length === 1);
  });

  test('unknown material is skipped, never keeps the gate shut', (t) => {
    setup(t, [human(NOW - 900000)]);
    const a = shared.assessQuiet({ sid: 'QGSID', pid: null, transcriptPath: '', sinceMs: NOW - 60000, settings: settings(), nowMs: NOW });
    assert.equal(a.quiet, true, a.reasons.join('; '));
    assert.match(a.unknown.join('; '), /transcript path unknown/);
    assert.match(a.unknown.join('; '), /status: no sessions\/<pid>\.json/);
    const b = shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: path.join(os.tmpdir(), 'no-such-transcript.jsonl'), sinceMs: NOW - 60000, settings: settings(), nowMs: NOW });
    assert.match(b.unknown.join('; '), /transcript unreadable/);
    const bin = tmp(t, 'gsd-ap-nops-');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(bin, 'ps'), 0o755);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prev}`;
    t.after(() => { process.env.PATH = prev; });
    const c = shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: '', sinceMs: NOW, settings: settings({ quiet_checks: 'children' }), nowMs: NOW });
    assert.equal(c.quiet, true);
    assert.match(c.unknown.join(';'), /children: ps unavailable/);
  });

  test("waiting: the session's own last words; the pattern is a setting (any language)", (t) => {
    let { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000, 'Waiting for the job notification.')]);
    assert.match(assess(tp, NOW - 1).reasons.join(';'), /last words say it is waiting/);
    ({ tp } = setup(t, [human(NOW - 900000), say(NOW - 890000, 'ジョブの通知を待ちます')]));
    assert.equal(assess(tp, NOW - 1).quiet, true, 'the default pattern is English only');
    assert.equal(assess(tp, NOW - 1, { quiet_waiting_re: '待ち|待って|待つ|waiting' }).quiet, false);
  });

  test('waiting: after the pause is done the last words are its report — never a reason (any pattern)', (t) => {
    for (const words of [...PAUSE_REPORTS, 'Waiting for the automatic /clear.']) {
      const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000, words)]);
      const before = shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: tp, sinceMs: NOW - 1, settings: settings({ quiet_waiting_re: JA_WAITING_RE }), nowMs: NOW });
      assert.equal(before.quiet, false, `the pattern does match: ${words}`);
      const a = shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: tp, sinceMs: NOW - 1, settings: settings({ quiet_waiting_re: JA_WAITING_RE }), nowMs: NOW, pauseDone: true });
      assert.equal(a.quiet, true, `${words}: ${a.reasons.join('; ')}`);
      assert.equal(a.facts.last_words_waiting, 'ignored (pause done)');
    }
    // a text-only reply AFTER the pause was done (answering a task notification) is no reason either
    const { tp } = setup(t, [human(NOW - 900000), say(NOW - 890000, PAUSE_REPORTS[0]), peer(NOW - 40000), say(NOW - 30000, PAUSE_REPORTS[1])]);
    const a = shared.assessQuiet({ sid: 'QGSID', pid: LIVE, transcriptPath: tp, sinceMs: NOW - 60000, settings: settings({ quiet_waiting_re: JA_WAITING_RE }), nowMs: NOW, pauseDone: true });
    assert.equal(a.quiet, true, a.reasons.join('; '));
    assert.equal(a.progressed, false);
  });

  test('repauseVerdict: at or above the threshold the gap and the human-quiet conditions are skipped; the limit is not', (t) => {
    const { tp } = setup(t, [human(NOW - 1000)]);
    const q = settings();
    const recent = { repause_count: 1, last_repause_at: iso(NOW - 60000) };
    assert.match(pauseHook.repauseVerdict(recent, q, tp, NOW).why, /last repause 1 min ago/);
    assert.match(pauseHook.repauseVerdict({}, q, tp, NOW).why, /the human is active/);
    assert.equal(pauseHook.repauseVerdict(recent, q, tp, NOW, true).ask, true);
    assert.equal(pauseHook.repauseVerdict({}, q, tp, NOW, true).ask, true);
    const v = pauseHook.repauseVerdict({ repause_count: 2 }, q, tp, NOW, true);
    assert.equal(v.ask, false);
    assert.equal(v.limit, true);
  });

  test('transcript is read from its tail: a human prompt before the tail counts as old', (t) => {
    const { tp } = setup(t, [human(NOW - 900000), ...Array.from({ length: 50 }, (_, i) => say(NOW - 800000 + i, 'x'.repeat(100))), tool(NOW - 10)]);
    const out = require('node:child_process').execFileSync(process.execPath, ['-e', `const s=require(${JSON.stringify(require.resolve('../hooks/lib/autopause-shared.js'))}); console.log(JSON.stringify(s.transcriptFacts(${JSON.stringify(tp)}, ${NOW - 1000})))`], { env: { ...process.env, GSD_AUTOPAUSE_TAIL_BYTES: '2000' }, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    const f = JSON.parse(out);
    assert.equal(f.tailOnly, true);
    assert.equal(f.lastHumanMs, null);
    assert.equal(f.toolUseSince, 1);
  });

  test('runNotify: the message is not expanded by the shell', (t) => {
    const d = tmp(t, 'gsd-ap-notify-');
    const out = path.join(d, 'out.txt');
    const msg = `$(touch ${path.join(d, 'pwned1')}) \`touch ${path.join(d, 'pwned2')}\` $HOME "q"`;
    shared.runNotify(`printf %s >> ${JSON.stringify(out)}`, msg, { cwd: d });
    assert.equal(fs.readFileSync(out, 'utf8'), msg);
    assert.ok(!fs.existsSync(path.join(d, 'pwned1')) && !fs.existsSync(path.join(d, 'pwned2')));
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

describe('non-human input (peer, task-notification, injections)', () => {
  const peerMeta = (ms) => ({ type: 'user', timestamp: iso(ms), isMeta: true, origin: { kind: 'peer', from: 'bridge:x', body: 'hi' }, message: { role: 'user', content: 'Another Claude session sent a message: <cross-session-message from="bridge:x">hi</cross-session-message>' } });
  const taskNote = (ms) => ({ type: 'user', timestamp: iso(ms), origin: { kind: 'task-notification', producer: 'session-task' }, message: { role: 'user', content: '<task-notification><task-id>a1</task-id></task-notification>' } });
  const reminderOnly = (ms) => ({ type: 'user', timestamp: iso(ms), origin: { kind: 'human' }, message: { role: 'user', content: '<system-reminder>\nnote\n</system-reminder>' } });
  const csm = (ms) => ({ type: 'user', timestamp: iso(ms), isMeta: true, message: { role: 'user', content: '[csm] cloud session message' } });
  const stopFeedback = (ms) => ({ type: 'user', timestamp: iso(ms), isMeta: true, message: { role: 'user', content: 'Stop hook feedback: [gsd-pause-hook] run the pause again' } });
  const settings = (over) => shared.quietSettings(shared.readAutopauseConfig('', { autopause: Object.assign({ quiet_checks: 'human,progress' }, over || {}) }));
  const facts = (lines, since, t, over) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-ap-nh-'));
    t.after(() => cleanup(d));
    const tp = path.join(d, 'x.jsonl');
    fs.writeFileSync(tp, jsonl(lines));
    return shared.assessQuiet({ sid: 'S', pid: null, transcriptPath: tp, sinceMs: since, settings: settings(over), nowMs: NOW });
  };
  const PAUSE_DONE = NOW - 600000;

  test('a human prompt after the pause: progressed, and human not quiet', (t) => {
    const a = facts([human(PAUSE_DONE - 1000), say(PAUSE_DONE - 500), human(NOW - 100000), tool(NOW - 90000), say(NOW - 80000)], PAUSE_DONE, t);
    assert.equal(a.progressed, true);
    assert.equal(a.facts.human_since, 1);
    assert.ok(a.reasons.some((r) => /human's last input/.test(r)));
  });

  for (const [name, mk] of [['peer message', peerMeta], ['task-notification', taskNote], ['system-reminder-only line', reminderOnly], ['csm injection', csm]]) {
    test(`${name} answered with tool calls: not progress, the human stays quiet`, (t) => {
      const a = facts([human(PAUSE_DONE - 9000000), say(PAUSE_DONE - 8990000), mk(NOW - 100000), tool(NOW - 90000), toolResult(NOW - 85000), tool(NOW - 80000), say(NOW - 70000)], PAUSE_DONE, t);
      assert.equal(a.progressed, false, a.reasons.join('; '));
      assert.equal(a.quiet, true, a.reasons.join('; '));
      assert.match(a.facts.nonhuman_since, /2 tool call/);
    });
  }

  test('the reply to a peer message does not extend the human check; the reply to a human does', (t) => {
    // human input 400 s ago (quiet_human_s 300), peer answered 10 s ago
    const quiet = facts([human(NOW - 400000), say(NOW - 390000), peerMeta(NOW - 20000), say(NOW - 10000, 'noted')], NOW - 1000, t);
    assert.equal(quiet.quiet, true, quiet.reasons.join('; '));
    const busy = facts([human(NOW - 400000), say(NOW - 10000, 'reply')], NOW - 1000, t);
    assert.equal(busy.quiet, false);
    assert.match(busy.reasons.join(';'), /or its reply/);
  });

  test('a human turn after a peer message still counts; text-only replies do not void', (t) => {
    const a = facts([peerMeta(PAUSE_DONE + 1000), say(PAUSE_DONE + 2000, 'noted'), human(NOW - 100000), tool(NOW - 90000)], PAUSE_DONE, t);
    assert.equal(a.progressed, true);
    assert.equal(a.facts.tool_use_since, 1);
    const b = facts([peerMeta(PAUSE_DONE + 1000), say(PAUSE_DONE + 2000, 'noted')], PAUSE_DONE, t);
    assert.equal(b.progressed, false);
  });

  test('the pause hook\'s own Stop feedback does not start a non-human turn', (t) => {
    const a = facts([human(PAUSE_DONE - 1000), stopFeedback(PAUSE_DONE + 1000), tool(PAUSE_DONE + 2000)], PAUSE_DONE, t);
    assert.equal(a.progressed, true);
  });

  const toolN = (ms, name, input = {}) => ({ type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });

  test('an image-only human input stays human', (t) => {
    const img = { type: 'user', timestamp: iso(NOW - 100000), origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'image', source: {} }] } };
    const a = facts([human(PAUSE_DONE - 5000), img, tool(NOW - 90000)], PAUSE_DONE, t);
    assert.equal(a.progressed, true);
    assert.equal(a.facts.human_since, 1);
  });

  test('a meta system-reminder line (no origin) in the middle of a human turn does not hand the turn to non-human', (t) => {
    const note = { type: 'user', timestamp: iso(NOW - 95000), isMeta: true, message: { role: 'user', content: '<system-reminder>The user named this session</system-reminder>' } };
    const a = facts([human(NOW - 100000), note, tool(NOW - 90000)], PAUSE_DONE, t);
    assert.equal(a.progressed, true);
  });

  test('non-human turn: Edit and git commit void the pause; Read and SendMessage do not', (t) => {
    const run = (call) => facts([human(PAUSE_DONE - 5000), peerMeta(NOW - 100000), call], PAUSE_DONE, t);
    assert.equal(run(toolN(NOW - 90000, 'Edit')).progressed, true);
    assert.equal(run(toolN(NOW - 90000, 'Bash', { command: 'cd x && git commit -m y' })).progressed, true);
    assert.equal(run(toolN(NOW - 90000, 'Bash', { command: 'git status' })).progressed, false);
    assert.equal(run(toolN(NOW - 90000, 'Read')).progressed, false);
    assert.equal(run(toolN(NOW - 90000, 'SendMessage')).progressed, false);
    // the lists are configurable
    assert.equal(facts([human(PAUSE_DONE - 5000), peerMeta(NOW - 100000), toolN(NOW - 90000, 'Edit')], PAUSE_DONE, t, { quiet_nonhuman_void_tools: '' }).progressed, false);
  });

  test('non-human turn: git -C/-c, Agent, sed -i, tee, redirects, MCP update void; /dev/null and 2>&1 do not', (t) => {
    const bash = (c) => toolN(NOW - 90000, 'Bash', { command: c });
    const run = (call, over) => facts([human(PAUSE_DONE - 5000), peerMeta(NOW - 100000), call], PAUSE_DONE, t, over).progressed;
    for (const c of ['git -C .planning commit -m x', 'git -c user.name=a commit -m x', 'git -C .planning push', 'sed -i s/a/b/ f', 'echo x | tee f', 'echo x > f', 'echo x >> f', 'mv a b', 'gh pr create -t x', 'git add -A', 'git tag v1', 'git branch feature', 'git --git-dir=/x/.git commit -m y', 'perl -pi -e s/a/b/ f', 'touch f', 'curl -o f http://x', 'python3 -c "open(\'f\',\'w\').write(1)"']) assert.equal(run(bash(c)), true, c);
    for (const c of ['ls > /dev/null', 'ls 2>&1', 'ls 2>&1 | head', 'git log', 'cat f', 'git branch', 'git branch -a', 'git branch --list', 'git tag -l', 'git worktree list', 'curl http://x', 'python3 -c "print(1)"']) assert.equal(run(bash(c)), false, c);
    assert.equal(run(toolN(NOW - 90000, 'Agent')), true);
    assert.equal(run(toolN(NOW - 90000, 'Agent'), { quiet_ignore_subagents: true }), true);
    assert.equal(run(toolN(NOW - 90000, 'mcp__claude_ai_Claude_Docs__update')), true);
    assert.equal(run(toolN(NOW - 90000, 'mcp__claude_ai_Claude_Docs__read')), false);
    assert.equal(run(toolN(NOW - 90000, 'ArtifactData')), true);
  });

  test('non-human turn: wider writes void; read-only look-alikes do not', (t) => {
    const run = (c) => facts([human(PAUSE_DONE - 5000), peerMeta(NOW - 100000), toolN(NOW - 90000, 'Bash', { command: c })], PAUSE_DONE, t).progressed;
    for (const c of ['ls 2>f', 'ls &>f', 'git revert abc', 'git pull', 'git update-ref refs/x abc', 'git config user.name foo', 'git config --global --add k v',
      'git -C "/path with space" commit -m x', "python3 - <<EOF\nprint(1)\nEOF", 'python3 -c "\nopen(\'f\',\'w\').write(\'x\')\n"', 'python3 -c "import pathlib; pathlib.Path(\'f\').write_text(\'x\')"',
      'node -e "require(\'fs\').writeFileSync(\'f\',\'x\')"', 'tmux send-keys -t x:0 hi Enter', 'uv run python scripts/dev/sched_server.py submit -- cmd', 'cd x && rm f', 'sudo rm f']) assert.equal(run(c), true, c);
    for (const c of ['curl -s -o /dev/null -w "%{http_code}" http://x', "python3 -c \"import json; d=json.load(open('weights.json')); print(d['agents'])\"", 'git branch 2>/dev/null', 'git config --get user.name', 'git config user.name',
      'docker run --rm img', 'node -e "console.log(1)"', 'git tag 2>/dev/null', 'ls -l 2>&1 | head']) assert.equal(run(c), false, c);
  });

  test('void regexp: command-position prefixes, >> /dev/null, and no catastrophic backtracking', () => {
    const re = shared.quietSettings(shared.readAutopauseConfig('', { autopause: {} })).nonhumanVoid.bashRe;
    for (const c of ["ssh egan 'rm -rf x'", "bash -c 'rm x'", 'xargs -0 rm', 'sudo -n rm f', 'env X=1 rm f', 'X=1 rm f', 'find . -exec rm {} \\;', 'ssh egan "mv a b"', 'echo `rm f`', "ssh -p 22 egan 'rm x'", "sh -c 'rm x'", 'eval "rm x"', "bash -lc 'mv a b'", 'command rm f', 'exec mv a b', 'xargs rm', 'env X=1 rm f']) assert.ok(re.test(c), c);
    for (const c of ['ls >>/dev/null', 'ls 2>>/dev/null', 'grep -r "rm " .', 'echo "rm -rf is dangerous"', 'echo "mkdir foo"', "echo 'mv a b'", 'git -C "x" log', 'docker run --rm img']) assert.ok(!re.test(c), c);
    const t1 = process.hrtime.bigint();
    re.test('git -C "x" '.repeat(40) + 'log');
    assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 50, 'slow on repeated git -C "x"');
    for (const unit of ['git -C "x" ', "git --git-dir='x' ", 'git -C x ', 'X=1 ', 'sudo -n ', '2>&1 ', 'echo a ']) {
      for (const input of [unit.repeat(30) + 'status', unit.repeat(5000)]) {
        const t0 = process.hrtime.bigint();
        re.test(input);
        assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 50, `slow on ${unit}`);
      }
    }
  });

  test('void regexp default in JS equals the capability.json default and the registry', () => {
    const js = shared.quietSettings(shared.readAutopauseConfig('', { autopause: {} })).nonhumanVoid.bashRe.source;
    const key = 'autopause.quiet_nonhuman_void_bash_re';
    const cap = require('../capabilities/autopause/capability.json').config[key].default;
    assert.equal(new RegExp(cap).source, js);
    const reg = fs.readFileSync(path.join(__dirname, '..', 'gsd-core/bin/lib/capability-registry.cjs'), 'utf8');
    assert.equal(reg.split(JSON.stringify(cap)).length - 1, 2);
  });

  test('an invalid void regexp is logged once and the default is used', (t) => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-ap-bad-'));
    t.after(() => cleanup(cfg));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
    const q = settings({ quiet_nonhuman_void_tool_re: '(' });
    settings({ quiet_nonhuman_void_tool_re: '(' });
    assert.ok(q.nonhumanVoid.toolRe && q.nonhumanVoid.toolRe.test('Artifact'));
    assert.ok(q.nonhumanVoid.bashRe.test('git commit'));
    const log = fs.readFileSync(path.join(cfg, 'logs', 'gsd-autopause.log'), 'utf8');
    assert.equal(log.split('quiet_nonhuman_void_tool_re').length - 1, 1);
  });

  test('quiet_ignore_nonhuman_input: false keeps the old behaviour', (t) => {
    const lines = [human(PAUSE_DONE - 400000), say(PAUSE_DONE - 390000), taskNote(NOW - 100000), tool(NOW - 90000), say(NOW - 10000)];
    const off = facts(lines, PAUSE_DONE, t, { quiet_ignore_nonhuman_input: false });
    assert.equal(off.progressed, true);
    const on = facts(lines, PAUSE_DONE, t, { quiet_ignore_nonhuman_input: true });
    assert.equal(on.progressed, false);
    assert.equal(shared.AUTOPAUSE_DEFAULTS.quiet_ignore_nonhuman_input, true);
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
    const tp = path.join(cfg, 'projects', 'p', 'QGSID.jsonl');
    fs.writeFileSync(tp, jsonl([human(Date.now() - 600000), say(Date.now() - 590000)]));
    return { dir, cfg, tp };
  }
  function writeSession(cfg, over) {
    fs.writeFileSync(path.join(cfg, 'sessions', `${LIVE}.json`), JSON.stringify(Object.assign({ sessionId: 'QGSID', name: 'pane', status: 'idle', statusUpdatedAt: Date.now() - 600000 }, over)));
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
  const readState = (dir) => JSON.parse(fs.readFileSync(path.join(sdir(dir), 'state.QGSID.json'), 'utf8'));
  const writeState = (dir, st) => { fs.mkdirSync(sdir(dir), { recursive: true }); fs.writeFileSync(path.join(sdir(dir), 'state.QGSID.json'), JSON.stringify(st)); };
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
    const ctx = path.join(os.tmpdir(), 'claude-ctx-QGSID.json');
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 40 }));
    t.after(() => { try { fs.unlinkSync(ctx); } catch { /* gone */ } });
    const r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false }, {}, path.join(dir, '.planning'));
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
    assert.ok(!fs.readdirSync(os.tmpdir()).some((n) => n.startsWith('gsd-autopause-off-') && n.includes(`SID-OFF-${process.pid}`)), 'no marker files left in tmp');
    assert.ok(fs.existsSync(path.join(cfg, 'logs', 'gsd-autopause-seen.json')));
  });

  test('done → clear deferred; a Stop while waiting is a no-op; quiet → clear_command with GSD_CLEAR_RESUME_PROMPT', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, done_command: doneCmd(dir), clear_command: cmd, resume_skill: 'acme-resume' } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    const r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', r.stderr);
    let st = readState(dir);
    assert.equal(st.phase, 'clear-deferred');
    assert.ok(st.await_pid > 0);
    await waitFor(() => /status busy/.test(readState(dir).reason || ''), { timeoutMs: PROBE_TIMEOUT_MS, message: 'deferral reason not recorded' });
    assert.ok(!fs.existsSync(marker), 'busy → not cleared');
    const again = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(again.stdout.trim(), '');
    assert.match(readLog(dir), /no-op: clear deferred \(waiter \d+: .*status busy/);
    writeSession(cfg, { status: 'idle', statusUpdatedAt: Date.now() - 1000 });
    await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: 'quiet → clear_command not spawned' });
    const env = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(env.GSD_CLEAR_SESSION_ID, 'QGSID');
    assert.equal(env.GSD_CLEAR_CLAUDE_PID, String(LIVE));
    assert.equal(env.GSD_CLEAR_RESUME_PROMPT, '/acme-resume');
    assert.equal(env.GSD_CLEAR_PROJECT_DIR, dir);
    st = readState(dir);
    assert.equal(st.phase, 'clear-spawned');
    assert.match(readLog(dir), /clear-deferred: status busy/);
    assert.match(readLog(dir), /quiet gate passed after/);
  });

  test('activity after the pause → repause-needed → the next Stop blocks with "pause again" and re-arms', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, done_command: doneCmd(dir), clear_command: cmd, pause_skill: 'acme-pause' } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(readState(dir).phase, 'clear-deferred');
    fs.appendFileSync(tp, jsonl([tool(Date.now() + 1000)]));
    await waitFor(() => readState(dir).phase === 'repause-needed', { timeoutMs: PROBE_TIMEOUT_MS, message: 'waiter did not void the pause' });
    assert.ok(!fs.existsSync(marker), 'never cleared');
    const r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.json && r.json.decision, 'block', r.stdout + r.stderr);
    assert.match(r.json.reason, /The pause written earlier is void: conversation progressed/);
    assert.match(r.json.reason, /run the `acme-pause` skill again/);
    const st = readState(dir);
    assert.equal(st.phase, 'pause-requested');
    assert.equal(st.repause, true);
    assert.ok(Date.parse(st.requested_at) > Date.now() - 10000, 'a fresh request: the old pause-ready no longer counts');
  });

  test('a Stop with activity voids the pause even before the waiter polls; while the human is active it does not ask again', (t) => {
    const { dir, cfg, tp } = makeProject(t, { quiet_human_s: 300 });
    writeState(dir, { phase: 'clear-deferred', deferred_at: new Date(Date.now() - 5000).toISOString(), await_pid: process.pid, await_token: 'tok', requested_at: new Date(Date.now() - 60000).toISOString() });
    fs.appendFileSync(tp, jsonl([human(Date.now() - 1000, 'one more thing')]));
    const r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', 'no block while the human is talking');
    assert.equal(readState(dir).phase, 'repause-needed');
    assert.match(readLog(dir), /Stop: conversation progressed .*1 human prompt/);
    assert.match(readLog(dir), /repause waits — the human is active/);
    const ctx = path.join(os.tmpdir(), 'claude-ctx-QGSID.json');
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 99 }));
    t.after(() => { try { fs.unlinkSync(ctx); } catch { /* gone */ } });
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 50 }));
    const again = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(again.stdout.trim(), '', 'below the threshold the repause still waits for the human');
    // the human goes quiet → the next Stop asks once
    fs.writeFileSync(tp, jsonl([human(Date.now() - 900000), say(Date.now() - 890000), peer(Date.now() - 2000), say(Date.now() - 1000)]));
    const later = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(later.json && later.json.decision, 'block', later.stdout + later.stderr);
    assert.match(later.json.reason, /The pause written earlier is void/);
    const st = readState(dir);
    assert.equal(st.repause_count, 1);
    assert.ok(st.last_repause_at);
  });

  test('repause-needed at or above the threshold: asked at once — the human being active and the gap do not hold it back', (t) => {
    const { dir, cfg, tp } = makeProject(t, { quiet_human_s: 300, threshold_used_pct: 30 });
    const ctx = path.join(os.tmpdir(), 'claude-ctx-QGSID.json');
    t.after(() => { try { fs.unlinkSync(ctx); } catch { /* gone */ } });
    fs.appendFileSync(tp, jsonl([human(Date.now() - 1000, 'one more thing')]));
    const voided = () => writeState(dir, { phase: 'repause-needed', reason: 'conversation progressed', repause_count: 1, last_repause_at: new Date(Date.now() - 60000).toISOString(), requested_at: new Date(Date.now() - 60000).toISOString() });
    voided();
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 29 }));
    let r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', 'below the threshold: waits');
    assert.match(readLog(dir), /repause waits — last repause 1 min ago < 20 min/);
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 31 }));
    r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.json && r.json.decision, 'block', r.stdout + r.stderr);
    assert.match(r.json.reason, /The pause written earlier is void/);
    assert.equal(readState(dir).repause_count, 2);
    assert.match(readLog(dir), /repause requested \(2\/2, used=31% ≥ 30%: gap and human-quiet skipped\)/);
    voided();
    r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: true, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', 'never inside the Stop that follows our own block');
  });

  test('after the repause limit the Stop is back on the normal decision: threshold request, one per 30 min, count carried', (t) => {
    const { dir, cfg, tp } = makeProject(t, { quiet_human_s: 300, threshold_used_pct: 30 });
    const ctx = path.join(os.tmpdir(), 'claude-ctx-QGSID.json');
    t.after(() => { try { fs.unlinkSync(ctx); } catch { /* gone */ } });
    fs.appendFileSync(tp, jsonl([human(Date.now() - 1000, 'still talking')]));
    const limit = (agoMin) => writeState(dir, { phase: 'repause-needed', reason: 'x', repause_count: 2, last_repause_at: new Date(Date.now() - agoMin * 60000).toISOString(), requested_at: new Date(Date.now() - agoMin * 60000).toISOString(), spawned_at: new Date(Date.now() - 1000).toISOString() });
    limit(40);
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 20 }));
    let r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', 'below the threshold: nothing');
    assert.equal(readState(dir).phase, 'repause-needed');
    limit(5);
    fs.writeFileSync(ctx, JSON.stringify({ used_pct: 99 }));
    r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '', 'the last request is 5 min old: the 30-min rule of the normal path');
    assert.match(readLog(dir), /after the repause limit, but the last pause request was 5 min ago < 30 min/);
    limit(40);
    r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.json && r.json.decision, 'block', r.stdout + r.stderr);
    assert.match(r.json.reason, /Context is at 99% used \(threshold 30%\)/, 'the normal threshold request, not a repause');
    const st = readState(dir);
    assert.equal(st.phase, 'pause-requested');
    assert.equal(st.repause_count, 2, 'carried: a further void does not start a new round of repauses');
    assert.ok(st.spawned_at, 'the deferral instant is kept (an older handoff still cannot clear)');
  });

  test('repause: spaced by quiet_repause_gap_min and bounded by quiet_repause_max (then one notification)', (t) => {
    const { dir, cfg, tp } = makeProject(t, {});
    const note = path.join(dir, 'notified.txt');
    const ns = path.join(dir, 'notify.cjs');
    fs.writeFileSync(ns, `require('fs').appendFileSync(${JSON.stringify(note)}, process.argv[2] + '\\n');\n`);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_human_s: 1, notify_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(ns)}` } }));
    writeState(dir, { phase: 'repause-needed', reason: 'x', repause_count: 1, last_repause_at: new Date(Date.now() - 60000).toISOString() });
    let r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(r.stdout.trim(), '');
    assert.match(readLog(dir), /repause waits — last repause 1 min ago < 20 min/);
    writeState(dir, { phase: 'repause-needed', reason: 'x', repause_count: 2, last_repause_at: new Date(Date.now() - 3600000).toISOString() });
    for (let i = 0; i < 2; i += 1) {
      r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
      assert.equal(r.stdout.trim(), '');
    }
    assert.match(readLog(dir), /repause limit reached \(2\/2\) — back to the normal decision/);
    const lines = fs.readFileSync(note, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 1, 'notified once');
    assert.match(lines[0], /went void 2 time\(s\)/);
    assert.match(lines[0], /--request-now/);
  });

  test('incident 2026-11-12: a done pause whose report says "…を待ちます" and a finished "Waiting…" subagent → cleared (Japanese quiet_waiting_re set)', async (t) => {
    for (const words of PAUSE_REPORTS) {
      const { dir, cfg, tp } = makeProject(t, {});
      const { marker, cmd } = markerCmd(t, dir);
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, quiet_waiting_re: JA_WAITING_RE, done_command: doneCmd(dir), clear_command: cmd } }));
      fs.writeFileSync(tp, jsonl([human(Date.now() - 600000), tool(Date.now() - 400000), toolResult(Date.now() - 399000), say(Date.now() - 300000, words)]));
      const sub = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'agent-a6419bb1945304e4b.meta.json'), JSON.stringify({ agentType: 'general-purpose', finished: true }));
      fs.writeFileSync(path.join(sub, 'agent-a6419bb1945304e4b.jsonl'), jsonl([say(Date.now() - 350000, 'Waiting for the job to finish; I will be notified.')]));
      writeState(dir, requested());
      const r = run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
      assert.equal(r.stdout.trim(), '', r.stderr);
      await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: `not cleared: ${words} — ${readLog(dir)}` });
      assert.equal(readState(dir).phase, 'clear-spawned');
      assert.match(readLog(dir), /quiet gate passed after .*"last_words_waiting":"ignored \(pause done\)"/);
      assert.doesNotMatch(readLog(dir), /clear-deferred: .*(last words|subagent)/);
    }
  });

  test('a RUNNING subagent (meta without finished) still defers a done pause; once it finishes the clear goes', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {});
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, quiet_human_s: 1, done_command: doneCmd(dir), clear_command: cmd } }));
    const sub = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-run.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
    fs.writeFileSync(path.join(sub, 'agent-run.jsonl'), jsonl([say(Date.now() - 1000, 'working')]));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    await waitFor(() => /subagent\(s\) not done: run \(running\)/.test(readState(dir).reason || ''), { timeoutMs: PROBE_TIMEOUT_MS, message: 'running subagent not counted' });
    assert.ok(!fs.existsSync(marker));
    fs.writeFileSync(path.join(sub, 'agent-run.meta.json'), JSON.stringify({ agentType: 'general-purpose', finished: true }));
    await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: 'finished subagent kept the gate shut' });
  });

  test('done but still deferred → notify_command after quiet_defer_notify_min (sid, reason, elapsed), then every quiet_defer_renotify_min', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    const note = path.join(dir, 'notified.txt');
    const ns = path.join(dir, 'notify.cjs');
    fs.writeFileSync(ns, `require('fs').appendFileSync(${JSON.stringify(note)}, process.argv[2] + '\\n');\n`);
    const conf = (over) => fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: Object.assign({ enabled: true, done_command: doneCmd(dir), clear_command: cmd, quiet_defer_notify_min: 0.01, quiet_defer_renotify_min: 0, notify_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(ns)}` }, over) }));
    conf({});
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    const notes = () => { try { return fs.readFileSync(note, 'utf8').trim().split(/\r?\n/).filter(Boolean); } catch { return []; } };
    assert.deepEqual(notes(), [], 'nothing before quiet_defer_notify_min');
    await waitFor(() => notes().length >= 1, { timeoutMs: PROBE_TIMEOUT_MS, message: 'deferral not reported' });
    assert.match(notes()[0], /autopause \[QGSID\] session QGSID: the pause is done but \/clear has been deferred for \d+ min \(\d+ s\) — status busy/);
    await waitFor(() => readState(dir).defer_notify_count === 1, { timeoutMs: PROBE_TIMEOUT_MS, message: 'not recorded in the state' });
    assert.equal(readState(dir).phase, 'clear-deferred', 'the notification does not end the wait');
    // renotify 0 → no repeat; then switch the repeats on (the waiter re-reads the config every poll)
    await new Promise((res) => setTimeout(res, 600));
    assert.equal(notes().length, 1, 'quiet_defer_renotify_min: 0 → once');
    conf({ quiet_defer_renotify_min: 0.005 });
    await waitFor(() => notes().length >= 3, { timeoutMs: PROBE_TIMEOUT_MS, message: 'no repeated notification' });
    assert.ok(!fs.existsSync(marker), 'still not cleared while busy');
    writeSession(cfg, { status: 'idle', statusUpdatedAt: Date.now() - 1000 });
    conf({ quiet_idle_s: 0, quiet_human_s: 1 });
    await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: 'quiet → clear_command not spawned' });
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
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    await waitFor(() => readState(dir).phase === 'clear-abandoned', { timeoutMs: PROBE_TIMEOUT_MS, message: 'waiter did not give up' });
    assert.ok(!fs.existsSync(marker));
    await waitFor(() => fs.existsSync(note), { timeoutMs: PROBE_TIMEOUT_MS, message: 'not notified' });
    assert.match(fs.readFileSync(note, 'utf8'), /not cleared — the session did not become quiet within/);
  });

  test('a dead waiter does not wedge the session: clear-abandoned, then the normal request path', (t) => {
    const { dir, cfg, tp } = makeProject(t, {});
    writeState(dir, { phase: 'clear-deferred', deferred_at: new Date().toISOString(), await_pid: 2147483646 });
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(readState(dir).phase, 'clear-abandoned');
    assert.match(readLog(dir), /waiter 2147483646 is gone/);
  });

  test('the session cleared by hand while waiting → the waiter stops quietly (no false "not cleared")', async (t) => {
    const { dir, cfg, tp } = makeProject(t, {}, { status: 'busy', statusUpdatedAt: Date.now() });
    const { marker, cmd } = markerCmd(t, dir);
    const note = path.join(dir, 'notified.txt');
    fs.writeFileSync(path.join(dir, 'n.cjs'), `require('fs').writeFileSync(${JSON.stringify(note)}, 'x');\n`);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, done_command: doneCmd(dir), clear_command: cmd, notify_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(dir, 'n.cjs'))}` } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false, transcript_path: tp });
    assert.equal(readState(dir).phase, 'clear-deferred');
    assert.ok(readState(dir).await_token, 'the waiter is identified by a token written before the spawn');
    writeSession(cfg, { sessionId: 'NEWSID', status: 'idle' });
    await waitFor(() => readState(dir).phase === 'clear-abandoned', { timeoutMs: PROBE_TIMEOUT_MS, message: 'waiter did not stop' });
    assert.match(readState(dir).reason, /session id changed/);
    assert.ok(!fs.existsSync(marker) && !fs.existsSync(note), 'no clear, no notification');
  });

  test('a material the gate cannot read (no transcript path) is skipped and logged; the clear still happens', async (t) => {
    const { dir, cfg } = makeProject(t, {});
    const { marker, cmd } = markerCmd(t, dir);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, quiet_idle_s: 0, done_command: doneCmd(dir), clear_command: cmd } }));
    writeState(dir, requested());
    t.after(() => killWaiter(dir));
    run(PAUSE, dir, cfg, { session_id: 'QGSID', stop_hook_active: false });
    await waitFor(() => fs.existsSync(marker), { timeoutMs: PROBE_TIMEOUT_MS, message: 'unknown material kept the gate shut' });
    assert.match(readLog(dir), /quiet gate: unknown, skipped: .*transcript path unknown/);
  });

  test('resume hook with cwd = .planning still consumes the pending record (project-owned resume)', (t) => {
    const { dir, cfg } = makeProject(t, {});
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ autopause: { enabled: true, resume_skill: 'acme-resume' } }));
    writeSession(cfg, { sessionId: 'NEW' });
    fs.mkdirSync(sdir(dir), { recursive: true });
    fs.writeFileSync(path.join(sdir(dir), 'pending.json'), JSON.stringify({ version: 1, at: new Date().toISOString(), claude_pid: LIVE, old_sid: 'QGSID', only_clear: true }));
    const r = run(RESUME, dir, cfg, { source: 'clear', session_id: 'NEW' }, {}, path.join(dir, '.planning'));
    assert.match((r.json && r.json.hookSpecificOutput.additionalContext) || '', /Run `\/acme-resume` first/, r.stdout + r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sdir(dir), 'resumed.json'), 'utf8')).new_sid, 'NEW');
  });
});
