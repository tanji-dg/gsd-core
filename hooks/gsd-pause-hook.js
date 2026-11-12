#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// Pause hook - Stop hook (runs at the end of every turn; nothing resident).
// Part of the `autopause` capability (capabilities/autopause/capability.json):
// every setting is an `autopause.*` key and the hook is a no-op unless
// `autopause.enabled` is true. Shared pieces (config view, state directory,
// handoff lookup) live in hooks/lib/autopause-shared.js.
//
// The pause half of the unattended "pause → /clear → resume" cycle
// (docs/reference/autopause-contract.md; the resume half is gsd-resume-hook.js).
// stdin: { session_id, stop_hook_active, cwd, transcript_path }
//
//   (a) context used% ≥ threshold ∧ not already requested (30 min TTL)
//       ∧ !stop_hook_active ∧ `autopause.guard_command` allows
//       → record `pause-requested` in the state file and answer
//         {"decision":"block","reason":"…"} so THIS session runs
//         /gsd-pause-work now (unattended: no questions, measured state).
//   (b) OUR pause is WRITTEN — a HANDOFF.latest.<role_id>.json with
//       session_id == ours, its .continue-here.latest.<role_id>.md twin present
//       and non-empty, both files settled (mtime ≥ 10 s old — the hook waits
//       out the remainder inside the Stop rather than miss the only Stop of an
//       idle session), and the JSON timestamp NEWER than this session
//       (timestamp > max(<config>/sessions/<pid>.json.startedAt, state.spawned_at,
//       state.resumed_at)) → spawn `autopause.clear_command` DETACHED (stdio
//       ignore, unref) and record `clear-spawned`. The command is the project's
//       way of typing /clear into this session (tmux send-keys, …) — GSD ships
//       no such thing. git is NOT consulted: pause-work's WIP commit is GSD's
//       default behaviour, not this capability's contract — a pause whose
//       commit failed, or a project without git, hands over exactly the same
//       (the log notes whether the files happen to be committed). Whether the
//       pause was hook-requested or hand-run does not matter either: a handoff
//       written in this session IS the decision to hand over (the arm step in
//       pause-work.md is a courtesy, not a precondition). The lower bound is
//       what keeps an older handoff (a previous session's, or one already
//       spawned for) from clearing us. Only `keep-session` (30 min) opts out.
//       When NEITHER startedAt nor resumed_at is known the hook falls back to
//       the stricter "requested pause" rule (timestamp ≥ requested_at − 60 s).
//       A half-written handoff (JSON without its MD, or still changing) is
//       logged as "handoff in progress"; a request that has not completed
//       after 10 min is reported once through autopause.notify_command.
//       No clear_command → logged ("set autopause.clear_command …"), the manual
//       /clear → /gsd-resume-work path applies.
//   (c) `--request-now` (CLI, no stdin; CLAUDE_CODE_SESSION_ID): arm the
//       automatic path for a pause that is about to be written — writes
//       `pause-requested` (manual: true) unless a live request already exists
//       (idempotent, so the hook-initiated request is kept). pause-work.md
//       runs it at its start whenever autopause is enabled, so EVERY pause —
//       hook-initiated or hand-started — is cleared and resumed by (b).
//       `--keep-session` instead writes `keep-session` (30 min): (b) will
//       not spawn the clear command — the explicit "stay paused" opt-out
//       (`/gsd-pause-work --keep-session`). Both are no-ops with a message
//       when autopause.enabled is false.
//
//   (d) QUIET GATE (autopause.quiet_gate, default on): (b) does not type /clear
//       the moment the pause is done. It spawns this hook again as a detached
//       waiter (`--await-quiet <job>`), records `clear-deferred` (with the
//       reason) and the waiter re-assesses every autopause.quiet_poll_s until
//       the session is quiet (assessQuiet in lib/autopause-shared.js: host
//       status idle ≥ quiet_idle_s, no live tool shell under the Claude pid, no
//       unfinished subagent, quiet_human_s since the human's last input — and
//       its reply when that was the last turn —, nothing queued), then spawns
//       autopause.clear_command. A Stop does not have to come for this. If the
//       conversation moves on meanwhile (a human prompt or a tool call after
//       the pause was done) the pause is void: `repause-needed`; a later Stop
//       blocks with "run the pause again" — only once the human has been quiet
//       for quiet_human_s, quiet_repause_gap_min after the previous repause (both
//       skipped at or above the threshold) and at most quiet_repause_max times
//       (then one notify_command message and the normal threshold decision).
//       Done but still deferred after quiet_defer_notify_min: a notify_command
//       message (session id, reason, elapsed), repeated every quiet_defer_renotify_min.
//       What the session or a FINISHED subagent said last ("waiting …") never
//       defers a done pause — only running things do.
//       A material the gate cannot read is "unknown": logged, notified once,
//       skipped. A session cleared or closed by hand ends the wait silently. After quiet_max_wait_min the
//       waiter gives up without clearing (`clear-abandoned`, notify_command).
//       quiet_high_used_pct > 0: one notification while deferred above it.
//
// root: CLAUDE_PROJECT_DIR, else the nearest ancestor of the hook's cwd with
// .planning/config.json (a session that `cd .planning` keeps working); a
// project whose config has autopause off logs one line per session to
// <config>/logs/gsd-autopause.log.
//
// stop_hook_active == true is the Stop that follows our own block; blocking
// again there would loop, so (a) is skipped — (b) still runs (the Stop after
// a completed pause is exactly that one).
//
// used% comes from <tmpdir>/claude-ctx-<sid>.json (written by gsd-statusline.js,
// raw used_pct). Threshold: autopause.threshold_used_pct, else
// 100 − hooks.context_critical_threshold (the monitor's CRITICAL point), else
// 75 — one signal: WARNING means "wrap up", CRITICAL means "the pause runs".
//
// State + log live next to autopause.pending_file (default
// .claude/gsd-resume/): state.<sid>.json { phase, requested_at, used,
// threshold, manual?, spawned_at?, child_pid? } and gsd-pause-hook.log.
// Never throws, never blocks a session by accident: an exception logs and
// exits 0 with no decision.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { HOOK_ON_CRASH, allow, crash } = require('./lib/hook-exit.js');
const {
  DEFAULT_THRESHOLD_USED_PCT, DEFAULT_PAUSE_SKILL, HANDOFF_LATEST_RE,
  readJson, writeJsonAtomic, sid8, toPosix, claudeHome, makeLogger, sleepMs, readStdinJson, readProjectConfig,
  readAutopauseConfig, resolveThreshold, stateDir, statePathFor, findLatestContinueHere, commitDocsEnabled, trackedAndClean,
  resolveProjectRoot, logDisabledOnce, quietSettings, assessQuiet, resumePrompt, runNotify, transcriptFacts,
} = require('./lib/autopause-shared.js');
const crypto = require('crypto');

const ON_CRASH = HOOK_ON_CRASH.ALLOW;

const REQUEST_TTL_MS = 30 * 60 * 1000;
const HANDOFF_SLACK_MS = 60 * 1000;
const GUARD_TIMEOUT_MS = 30000;
const DONE_TIMEOUT_MS = 10000;
// A handoff counts as written once neither file has changed for this long;
// a Stop that arrives earlier waits out the remainder (bounded by SETTLE_MS).
const SETTLE_MS = (Number(process.env.GSD_AUTOPAUSE_SETTLE_MS) > 0) ? Number(process.env.GSD_AUTOPAUSE_SETTLE_MS) : 10000; // env: test seam only
// A requested pause that has produced no complete handoff after this long is
// reported once through autopause.notify_command (the TTL stays 30 min).
const STALL_NOTIFY_MS = 10 * 60 * 1000;
const NOTIFY_TIMEOUT_MS = 20000;

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

// ---------------------------------------------------------------------------
// pure pieces (exported for tests)
// ---------------------------------------------------------------------------

/** Is there a live (non-expired) pause request — or keep-session opt-out — in this state? */
function isRequested(state, nowMs) {
  if (!state || (state.phase !== 'pause-requested' && state.phase !== 'clear-spawned' && state.phase !== 'keep-session')) return false;
  const at = Date.parse(state.requested_at || '');
  return Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < REQUEST_TTL_MS;
}

/**
 * Was this handoff written for the pause we requested (not an older manual
 * one)? The fallback rule of isHandoffToClear when no session floor is known.
 */
function isHandoffForRequest(handoffJson, state, nowMs) {
  if (!isRequested(state, nowMs)) return false;
  const at = Date.parse((handoffJson && handoffJson.timestamp) || '');
  const requestedAt = Date.parse(state.requested_at || '');
  return Number.isFinite(at) && at >= requestedAt - HANDOFF_SLACK_MS;
}

/**
 * Is this handoff one that should clear us? With a known session floor:
 * strictly newer than it. Without one: the requested-pause rule.
 */
function isHandoffToClear(handoffJson, state, floorMs, nowMs) {
  const at = Date.parse((handoffJson && handoffJson.timestamp) || '');
  if (!Number.isFinite(at)) return false;
  if (floorMs !== null && floorMs !== undefined) return at > floorMs;
  return isHandoffForRequest(handoffJson, state, nowMs);
}

/**
 * Decide the turn's action from already-gathered facts. Returns one of
 *   { kind: 'spawn-clear' } | { kind: 'request', used, threshold }
 *   | { kind: 'none', reason }
 * `floorMs` is sessionFloorMs(); null means "unknown" (fallback rule).
 */
function decide({ stopHookActive, state, handoff, used, threshold, nowMs, floorMs = null }) {
  const requested = isRequested(state, nowMs);
  if (handoff && !handoff.complete) {
    if (isHandoffToClear(handoff.json, state, floorMs, nowMs) || requested) return { kind: 'none', reason: `handoff in progress (${handoff.file}: ${handoff.reason})` };
    handoff = null; // an older, incomplete leftover: ignore it below
  }
  if (handoff && isHandoffToClear(handoff.json, state, floorMs, nowMs)) {
    if (requested && state.phase === 'keep-session') return { kind: 'none', reason: `keep-session (${handoff.file}) — staying paused by request` };
    if (floorMs === null && state.phase === 'clear-spawned') return { kind: 'none', reason: 'clear already spawned' };
    return { kind: 'spawn-clear' };
  }
  if (stopHookActive) return { kind: 'none', reason: 'stop_hook_active (the Stop after our own block)' };
  if (requested) return { kind: 'none', reason: `pause already requested at ${state.requested_at}` };
  if (used === null || !(used >= threshold)) {
    if (handoff) return { kind: 'none', reason: `manual pause on disk (${handoff.file}) and used=${used}% < ${threshold}% — staying paused` };
    return { kind: 'none', reason: `used=${used}% < ${threshold}%` };
  }
  return { kind: 'request', used, threshold };
}

/** The block reason: what the session must do now (generic, unattended). */
function blockReason(used, threshold, manualHandoffFile, custom) {
  const skill = (custom && custom.skill) || DEFAULT_PAUSE_SKILL;
  const instructions = (custom && custom.instructions) || '';
  if (skill !== DEFAULT_PAUSE_SKILL || instructions) {
    // The project owns the pause procedure: name its skill, add its instructions, keep only the generic rules.
    return `[gsd-pause-hook] Context is at ${used}% used (threshold ${threshold}%). `
      + `Run the \`${skill}\` skill NOW; do nothing else this turn. `
      + 'Do not ask the user anything — write `unknown` for what you do not know. '
      + 'Do not describe state from memory: measure it now (processes, files, devices, last output). '
      + (instructions ? `${instructions} ` : '')
      + 'When it is done the session is cleared automatically.';
  }
  return `[gsd-pause-hook] Context is at ${used}% used (threshold ${threshold}%). `
    + 'Run the `gsd-pause-work` skill NOW and finish through the WIP commit; do nothing else this turn. '
    + 'Do not ask the user anything — write `unknown` for what you do not know. '
    + 'Do not describe state from memory: measure it now (processes, files, devices, last output) — state changes within minutes even after a manual pause. '
    + (manualHandoffFile ? `An older handoff (${manualHandoffFile}) exists; overwrite it with the current state. ` : '')
    + 'After the commit the session is cleared automatically and the handoff is injected into the next session.';
}

// ---------------------------------------------------------------------------
// facts (fs / git)
// ---------------------------------------------------------------------------

function readUsedPct(sid) {
  const j = readJson(path.join(os.tmpdir(), `claude-ctx-${sid}.json`));
  return j && Number.isFinite(j.used_pct) ? j.used_pct : null;
}

/**
 * Claude Code's own record of the host process running session `sid`
 * (<config>/sessions/<pid>.json): { pid, name, startedAt }. `name` is the
 * session's optional display name (empty when never set) — passed through to
 * clear_command as a convenience, never relied on. null when no record exists.
 */
function findSession(sid) {
  let names = [];
  try { names = fs.readdirSync(path.join(claudeHome(), 'sessions')); } catch (e) { return null; }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    const j = readJson(path.join(claudeHome(), 'sessions', n));
    if (j && j.sessionId === sid) {
      const started = Number(j.startedAt);
      return { pid: Number(n.slice(0, -5)), name: typeof j.name === 'string' ? j.name : '', startedAt: Number.isFinite(started) && started > 0 ? started : null };
    }
  }
  return null;
}

/**
 * The instant this session "began" for (b)'s purposes: the latest of the
 * host's startedAt, the last clear we spawned and the resume that created
 * this session. A handoff must be NEWER than this to clear us. null when
 * none is known → the caller falls back to the requested-pause rule.
 */
function sessionFloorMs(session, state) {
  const cands = [
    session && session.startedAt,
    state && Date.parse(state.spawned_at || ''),
    state && Date.parse(state.resumed_at || ''),
  ].filter((v) => Number.isFinite(v) && v > 0);
  return cands.length ? Math.max(...cands) : null;
}

/**
 * 'yes' | 'no' | 'n/a (commit_docs off)' — whether the handoff happens to be
 * committed, for the log line only: the completion rule never depends on it,
 * and no git call is made for a project that does not commit its docs.
 */
function gitState(root, rel, config) {
  if (!commitDocsEnabled(root, config)) return 'n/a (commit_docs off)';
  return trackedAndClean(root, rel) ? 'yes' : 'no';
}

function mtimeMs(p) {
  try { return fs.statSync(p).mtimeMs; } catch (e) { return null; }
}

/**
 * Assess our own HANDOFF.latest.<role_id>.json (session_id == sid) without
 * git: complete when the JSON parses, the .continue-here twin exists and is
 * non-empty, and neither file has changed for SETTLE_MS. Returns null when
 * we have no handoff at all; otherwise
 *   { file, rel, role_id, json, mdPath, complete, reason, settleWaitMs }
 * where settleWaitMs > 0 means "complete once this much time has passed
 * without a change" (the caller waits, then re-assesses).
 */
function assessHandoff(root, sid, nowMs) {
  const planning = path.join(root, '.planning');
  let names = [];
  try { names = fs.readdirSync(planning); } catch (e) { return null; }
  for (const n of names.sort()) {
    const m = HANDOFF_LATEST_RE.exec(n);
    if (!m) continue;
    const jsonPath = path.join(planning, n);
    let rawText = null;
    try { rawText = fs.readFileSync(jsonPath, 'utf8'); } catch (e) { continue; }
    let json = null;
    try { json = JSON.parse(rawText); } catch (e) { json = null; }
    // A JSON that does not parse yet may be ours mid-write: only claim it as
    // ours when the session id is visible in the raw text.
    const ours = json ? json.session_id === sid : (sid && rawText.indexOf(sid) !== -1);
    if (!ours) continue;
    const base = { file: n, rel: `.planning/${n}`, role_id: m[1], json: json || {}, mdPath: null, complete: false, reason: '', settleWaitMs: 0 };
    if (!json) return Object.assign(base, { reason: 'JSON not parseable yet' });
    const md = findLatestContinueHere(root, m[1], typeof json.phase_dir === 'string' ? json.phase_dir : null);
    if (!md) return Object.assign(base, { reason: `.continue-here.latest.${m[1]}.md not written yet` });
    base.mdPath = md;
    let mdSize = 0;
    try { mdSize = fs.statSync(md).size; } catch (e) { mdSize = 0; }
    if (mdSize === 0) return Object.assign(base, { reason: 'markdown twin is empty' });
    const newest = Math.max(mtimeMs(jsonPath) || 0, mtimeMs(md) || 0);
    const age = nowMs - newest;
    if (age < SETTLE_MS) return Object.assign(base, { reason: `still being written (last change ${Math.round(age / 1000)} s ago)`, settleWaitMs: SETTLE_MS - age });
    return Object.assign(base, { complete: true });
  }
  return null;
}

/** assessHandoff, waiting out an in-flight settle window inside this Stop. */
function handoffFor(root, sid, log) {
  let h = assessHandoff(root, sid, Date.now());
  if (h && !h.complete && h.settleWaitMs > 0) {
    // The only Stop of an idle session may be this one; a few seconds of
    // waiting is cheaper than stranding the session until its next turn.
    sleepMs(Math.min(SETTLE_MS, Math.ceil(h.settleWaitMs) + 250));
    h = assessHandoff(root, sid, Date.now());
    if (log) log(`${sid8(sid)} waited for the handoff to settle → ${h && h.complete ? 'complete' : (h ? h.reason : 'gone')}`);
  }
  return h;
}

/** Run autopause.notify_command with one message (logged either way). */
function notify(root, autopause, sid, msg, log) {
  if (!autopause.notify_command) { log(`${sid8(sid)} (no autopause.notify_command) ${msg}`); return; }
  const r = runNotify(autopause.notify_command, msg, { cwd: root, timeoutMs: NOTIFY_TIMEOUT_MS, env: Object.assign({}, process.env, { GSD_PAUSE_SESSION_ID: sid }) });
  log(`${sid8(sid)} notified via autopause.notify_command (rc=${r.status}): ${msg}`);
}

/** Report, once, a requested pause that has produced no complete handoff after STALL_NOTIFY_MS. */
function notifyStall(root, autopause, sid, state, sp, log) {
  if (!state || state.phase !== 'pause-requested' || state.notified_at) return;
  const requestedAt = Date.parse(state.requested_at || '');
  if (!Number.isFinite(requestedAt) || Date.now() - requestedAt < STALL_NOTIFY_MS) return;
  const msg = `⏸ autopause [${sid8(sid)}]: pause requested at ${state.requested_at} but no complete handoff after ${Math.round((Date.now() - requestedAt) / 60000)} min — check the session`;
  writeJsonAtomic(sp, Object.assign({}, state, { notified_at: new Date().toISOString() }));
  if (!autopause.notify_command) { log(`${sid8(sid)} stalled pause (no autopause.notify_command to report it): ${msg}`); return; }
  const r = runNotify(autopause.notify_command, msg, { cwd: root, timeoutMs: NOTIFY_TIMEOUT_MS, env: Object.assign({}, process.env, { GSD_PAUSE_SESSION_ID: sid }) });
  log(`${sid8(sid)} stalled pause reported via autopause.notify_command (rc=${r.status}): ${msg}`);
}

// ---------------------------------------------------------------------------
// the three outcomes of a Stop
// ---------------------------------------------------------------------------

/**
 * autopause.done_command: has the project's own pause procedure finished?
 * Exit 0 = done (the first stdout line may be JSON { role_id, role, note });
 * anything else = not yet. Returns null when not done, else a handoff-shaped
 * record for spawnClear (no files: the project owns its handoff format).
 */
function runDoneCommand(ctx, session) {
  const { root, sid, autopause, state, log } = ctx;
  const r = spawnSync(autopause.done_command, {
    cwd: root, shell: true, encoding: 'utf8', timeout: DONE_TIMEOUT_MS,
    env: Object.assign({}, process.env, {
      GSD_PAUSE_SESSION_ID: sid,
      GSD_PAUSE_CLAUDE_PID: session ? String(session.pid) : '',
      GSD_PAUSE_REQUESTED_AT: state.requested_at || '',
      GSD_PAUSE_PROJECT_DIR: root,
    }),
  });
  const first = ((r.stdout || '') + (r.stderr || '')).trim().split('\n')[0] || '';
  if (r.error || r.status !== 0) {
    const why = r.error ? (r.error.code === 'ETIMEDOUT' ? 'timeout' : r.error.message) : `rc=${r.status}`;
    log(`${sid8(sid)} done_command: not done (${why}${first ? `: ${first.slice(0, 200)}` : ''})`);
    return null;
  }
  let info = {};
  try {
    const j = JSON.parse(((r.stdout || '').trim().split('\n')[0]) || '');
    if (j && typeof j === 'object') info = j;
  } catch (e) { info = {}; }
  const roleId = typeof info.role_id === 'string' && /^[a-z0-9-]+$/.test(info.role_id) ? info.role_id : '';
  const role = typeof info.role === 'string' ? info.role : '';
  log(`${sid8(sid)} done_command: done${roleId ? ` role_id=${roleId}` : ''}${typeof info.note === 'string' ? ` — ${info.note.slice(0, 200)}` : ''}`);
  return { file: '(done_command)', rel: '', role_id: roleId, json: { role }, mdPath: null, complete: true };
}

/**
 * (b)/(d): the pause is done. With the quiet gate on (and a clear_command to
 * run) defer to the detached waiter; otherwise clear now. Terminates.
 */
function spawnClear(ctx, handoff, session, floorMs) {
  const q = quietSettings(ctx.autopause);
  if (q.enabled && ctx.autopause.clear_command) deferClear(ctx, handoff, session, floorMs);
  spawnClearNow(ctx, handoff, session, floorMs);
}

/** Write the waiter's job, spawn `--await-quiet` detached, record clear-deferred. Terminates. */
function deferClear(ctx, handoff, session, floorMs) {
  const { root, sid, state, sp, dir, log, transcriptPath } = ctx;
  const nowIso = new Date().toISOString();
  const job = {
    version: 1, root, sid, since: nowIso, transcript_path: transcriptPath || '',
    claude_pid: session ? session.pid : null,
    floor_ms: floorMs, requested_at: state.requested_at || null,
    handoff: { file: handoff.file, rel: handoff.rel, role_id: handoff.role_id, role: typeof handoff.json.role === 'string' ? handoff.json.role : '', mdPath: handoff.mdPath || null },
  };
  job.token = crypto.randomBytes(8).toString('hex');
  const jobPath = path.join(dir, `await.${String(sid).replace(/[^A-Za-z0-9._-]+/g, '_')}.json`);
  writeJsonAtomic(jobPath, job);
  // State first (the waiter checks its token, not its pid), then the spawn, then the pid —
  // a waiter that starts before the parent's second write still finds itself in the state.
  const deferred = Object.assign({}, state, {
    phase: 'clear-deferred', deferred_at: nowIso, spawned_at: nowIso, await_token: job.token, await_pid: null, reason: 'waiting for the first quiet check',
  });
  writeJsonAtomic(sp, deferred);
  const child = spawn(process.execPath, [__filename, '--await-quiet', jobPath], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
  child.unref();
  const now = readJson(sp) || {};
  if (now.await_token === job.token) writeJsonAtomic(sp, Object.assign({}, now, { await_pid: now.await_pid || child.pid || null }));
  log(`${sid8(sid)} pause done (${handoff.file}${state.requested_at ? `, requested ${state.requested_at}` : ''}) → clear deferred to the quiet gate (waiter pid=${child.pid}, transcript ${transcriptPath ? 'known' : 'UNKNOWN'})`);
  allow(undefined);
}

/** Spawn autopause.clear_command detached (the env contract) and return its pid. */
function launchClearCommand(root, autopause, sid, handoff, session, dir) {
  const md = handoff.mdPath;
  const env = Object.assign({}, process.env, {
    GSD_CLEAR_SESSION_ID: sid,
    GSD_CLEAR_CLAUDE_PID: session ? String(session.pid) : '',
    GSD_CLEAR_SESSION_NAME: session ? session.name : '',
    GSD_CLEAR_ROLE: typeof handoff.json.role === 'string' ? handoff.json.role : '',
    GSD_CLEAR_ROLE_ID: handoff.role_id,
    GSD_CLEAR_HANDOFF_JSON: handoff.rel,
    GSD_CLEAR_HANDOFF_MD: md ? toPosix(path.relative(root, md)) : '',
    GSD_CLEAR_STATE_DIR: toPosix(path.relative(root, dir)),
    GSD_CLEAR_PROJECT_DIR: root,
    GSD_CLEAR_RESUME_PROMPT: resumePrompt(autopause),
  });
  const child = spawn(autopause.clear_command, { cwd: root, shell: true, detached: true, stdio: 'ignore', windowsHide: true, env });
  child.unref();
  return child.pid || null;
}

/** (b) without the gate: hand the written handoff to autopause.clear_command, detached. Terminates. */
function spawnClearNow(ctx, handoff, session, floorMs) {
  const { root, sid, config, autopause, state, sp, dir, log } = ctx;
  const clearCmd = autopause.clear_command;
  if (!clearCmd) {
    writeJsonAtomic(sp, Object.assign({}, state, { phase: 'clear-spawned', spawned_at: new Date().toISOString(), child_pid: null, note: 'no autopause.clear_command' }));
    log(`${sid8(sid)} handoff written (${handoff.file}); set autopause.clear_command to automate /clear — falling back to manual /clear → /gsd-resume-work`);
    allow(undefined);
  }
  const childPid = launchClearCommand(root, autopause, sid, handoff, session, dir);
  writeJsonAtomic(sp, Object.assign({}, state, { phase: 'clear-spawned', spawned_at: new Date().toISOString(), child_pid: childPid }));
  log(`${sid8(sid)} pause done (${handoff.file}, ${floorMs === null ? 'requested-pause rule' : `newer than session floor ${new Date(floorMs).toISOString()}`}${state.requested_at ? `, requested ${state.requested_at}` : ', not requested'}, committed: ${handoff.rel ? gitState(root, handoff.rel, config) : 'n/a (done_command)'}) → spawned autopause.clear_command pid=${childPid}${session ? '' : ' (no sessions/<pid>.json — GSD_CLEAR_CLAUDE_PID empty)'}`);
  allow(undefined);
}

/** The block reason when a done pause went void because the conversation moved on. */
function repauseReason(autopause, why) {
  const skill = autopause.pause_skill || DEFAULT_PAUSE_SKILL;
  return `[gsd-pause-hook] The pause written earlier is void: ${why}. `
    + `Before ending this turn run the \`${skill}\` skill again so the handoff covers what happened since; `
    + 'do not ask the user anything. When it is done and the session is quiet it is cleared automatically.';
}

/**
 * (d) the detached waiter: `--await-quiet <job>`. Polls assessQuiet until the
 * session is quiet (→ clear_command), the conversation moves on (→
 * repause-needed), the session is gone (cleared or closed by hand → stop
 * quietly), the state is no longer ours (its token), or quiet_max_wait_min
 * passes. Config is re-read every poll; the state is re-read right before
 * every write so a concurrent Stop's decision is never overwritten.
 */
function awaitQuiet(jobPath) {
  const job = readJson(jobPath);
  if (!job || !job.root || !job.sid || !job.token) return;
  const root = job.root;
  const sid = job.sid;
  const config0 = readProjectConfig(root);
  const dir = stateDir(root, config0);
  const sp = statePathFor(root, config0, sid);
  const log = makeLogger(path.join(dir, 'gsd-pause-hook.log'));
  const sinceMs = Date.parse(job.since);
  const mine = (st) => !!st && st.phase === 'clear-deferred' && st.await_token === job.token;
  /** Re-read the state; write `patch` over it only while it is still ours. */
  const writeIfMine = (patch) => {
    const st = readJson(sp) || {};
    if (!mine(st)) return false;
    writeJsonAtomic(sp, Object.assign({}, st, patch));
    return true;
  };
  let lastReason = '';
  let lastUnknown = '';
  let unknownNotified = false;
  let highNotified = false;
  let deferNotifiedMs = 0; // when the last "done but still deferred" message went out
  let deferNotifyCount = 0;
  for (;;) {
    const state = readJson(sp) || {};
    if (!mine(state)) {
      log(`${sid8(sid)} quiet waiter ${process.pid}: state is ${state.phase || 'gone'} — not mine any more, exit`);
      return;
    }
    const config = readProjectConfig(root);
    const autopause = readAutopauseConfig(root, config);
    const q = quietSettings(autopause);
    if (!autopause.enabled || !q.enabled) {
      writeIfMine({ phase: 'clear-abandoned', reason: 'autopause or its quiet gate was switched off while waiting', await_pid: null });
      log(`${sid8(sid)} quiet gate: autopause/quiet_gate switched off meanwhile — not clearing`);
      return;
    }
    const session = findSession(sid);
    const pid = (session && session.pid) || job.claude_pid;
    // pauseDone: this waiter only exists because the pause was found done — the last words are its report.
    const a = assessQuiet({ sid, pid, transcriptPath: job.transcript_path, sinceMs, settings: q, pauseDone: true });
    const factLine = JSON.stringify(a.facts);
    if (a.gone) {
      writeIfMine({ phase: 'clear-abandoned', reason: a.gone, await_pid: null });
      log(`${sid8(sid)} quiet waiter: ${a.gone} — nothing to clear, exit`);
      return;
    }
    const unk = a.unknown.join('; ');
    if (unk !== lastUnknown) {
      if (unk) log(`${sid8(sid)} quiet gate: unknown, skipped: ${unk}`);
      lastUnknown = unk;
      if (unk && !unknownNotified) {
        unknownNotified = true;
        notify(root, autopause, sid, `⏸ autopause [${sid8(sid)}]: quiet gate cannot read some of its material (${unk}) — those checks are skipped`, log);
      }
    }
    if (a.progressed) {
      if (writeIfMine({ phase: 'repause-needed', reason: a.reasons[0], repause_at: new Date().toISOString(), await_pid: null })) {
        log(`${sid8(sid)} quiet gate: ${a.reasons[0]} → repause-needed (a later quiet Stop asks for the pause again) ${factLine}`);
      }
      return;
    }
    if (a.quiet) {
      const h = job.handoff || {};
      const handoff = { file: h.file || '(done_command)', rel: h.rel || '', role_id: h.role_id || '', json: { role: h.role || '' }, mdPath: h.mdPath || null };
      if (!writeIfMine({ phase: 'clear-spawned', spawned_at: new Date().toISOString(), child_pid: null, await_pid: null, reason: null })) {
        log(`${sid8(sid)} quiet waiter: the state changed just before the clear — not clearing`);
        return;
      }
      const childPid = launchClearCommand(root, autopause, sid, handoff, session, dir);
      const st = readJson(sp) || {};
      if (st.phase === 'clear-spawned' && !st.child_pid) writeJsonAtomic(sp, Object.assign({}, st, { child_pid: childPid }));
      log(`${sid8(sid)} quiet gate passed after ${Math.round((Date.now() - sinceMs) / 1000)} s ${factLine}${unk ? ` (skipped as unknown: ${unk})` : ''} → spawned autopause.clear_command pid=${childPid}`);
      return;
    }
    const reason = a.reasons.join('; ');
    if (reason !== lastReason) {
      writeIfMine({ reason, checked_at: new Date().toISOString() });
      log(`${sid8(sid)} clear-deferred: ${reason} ${factLine}`);
      lastReason = reason;
    }
    if (q.highUsedPct > 0 && !highNotified) {
      const used = readUsedPct(sid);
      if (used !== null && used >= q.highUsedPct) {
        highNotified = true;
        notify(root, autopause, sid, `⏸ autopause [${sid8(sid)}]: context ${used}% ≥ ${q.highUsedPct}% while the clear waits for quiet (${reason}) — waiting for your instruction`, log);
      }
    }
    if (Date.now() > sinceMs + q.maxWaitMs) {
      if (writeIfMine({ phase: 'clear-abandoned', reason, abandoned_at: new Date().toISOString(), await_pid: null })) {
        notify(root, autopause, sid, `⏸ autopause [${sid8(sid)}]: not cleared — the session did not become quiet within ${Math.round(q.maxWaitMs / 60000)} min (${reason})`, log);
      }
      return;
    }
    // The pause is done and the clear is still held back: say so — first after
    // quiet_defer_notify_min, then every quiet_defer_renotify_min — instead of waiting in silence.
    const waitedMs = Date.now() - sinceMs;
    const dueFirst = deferNotifyCount === 0 && q.deferNotifyMs > 0 && waitedMs >= q.deferNotifyMs;
    const dueAgain = deferNotifyCount > 0 && q.deferRenotifyMs > 0 && Date.now() - deferNotifiedMs >= q.deferRenotifyMs;
    if (dueFirst || dueAgain) {
      deferNotifiedMs = Date.now();
      deferNotifyCount += 1;
      writeIfMine({ defer_notified_at: new Date(deferNotifiedMs).toISOString(), defer_notify_count: deferNotifyCount });
      notify(root, autopause, sid, `⏸ autopause [${sid8(sid)}] session ${sid}: the pause is done but /clear has been deferred for ${Math.round(waitedMs / 60000)} min (${Math.round(waitedMs / 1000)} s) — ${reason}`, log);
    }
    sleepMs(q.pollMs);
  }
}

/**
 * The repause policy (the pause went void because the conversation moved on):
 * ask again only at a Stop where the human has been quiet for quiet_human_s,
 * at least quiet_repause_gap_min after the previous repause, and at most
 * quiet_repause_max times per pause. `overThreshold` (context used% ≥ the pause
 * threshold): the gap and the human-quiet conditions are skipped — the pause
 * cannot wait for a pause in the conversation; the count still bounds it.
 * Returns { ask: true } or { ask: false, why } (limit: true once the count is
 * used up — the caller then goes back to the normal threshold decision).
 */
function repauseVerdict(state, q, transcriptPath, nowMs, overThreshold = false) {
  const count = Number(state.repause_count) || 0;
  if (count >= q.repauseMax) return { ask: false, why: `repause limit reached (${count}/${q.repauseMax})`, limit: true };
  if (overThreshold) return { ask: true, over: true };
  const last = Date.parse(state.last_repause_at || '');
  if (Number.isFinite(last) && nowMs - last < q.repauseGapMs) return { ask: false, why: `last repause ${Math.round((nowMs - last) / 60000)} min ago < ${q.repauseGapMs / 60000} min` };
  const tf = transcriptPath ? transcriptFacts(transcriptPath, nowMs, q.ignoreNonhumanInput, q.nonhumanVoid) : null;
  if (tf && tf.lastHumanMs !== null && nowMs - tf.lastHumanMs < q.humanMs) {
    return { ask: false, why: `the human is active (last input ${Math.round((nowMs - tf.lastHumanMs) / 1000)} s ago < ${q.humanMs / 1000} s)` };
  }
  return { ask: true };
}

/** (a): ask the session to pause now — unless autopause.guard_command says "not now". Terminates. */
function requestPause(ctx, verdict, handoff) {
  const { root, sid, autopause, sp, log } = ctx;
  const guard = autopause.guard_command;
  if (guard) {
    const session = findSession(sid);
    const r = spawnSync(guard, {
      cwd: root, shell: true, encoding: 'utf8', timeout: GUARD_TIMEOUT_MS,
      env: Object.assign({}, process.env, {
        GSD_PAUSE_SESSION_ID: sid,
        GSD_PAUSE_CLAUDE_PID: session ? String(session.pid) : '',
        GSD_PAUSE_USED_PCT: String(verdict.used),
        GSD_PAUSE_PROJECT_DIR: root,
      }),
    });
    if (r.status !== 0) {
      const why = ((r.stdout || '') + (r.stderr || '')).trim().split('\n')[0] || `rc=${r.status}`;
      log(`${sid8(sid)} used=${verdict.used}% ≥ ${verdict.threshold}% but guard_command refused: ${why}`);
      allow(undefined);
    }
  }
  // After a voided pause (repause limit reached) the request keeps the repause count and the
  // deferral instant: the next void does not start a fresh round of repauses, and a handoff
  // older than the deferral still cannot clear us.
  const keep = {};
  for (const k of ['repause_count', 'last_repause_at', 'repause_limit_notified', 'spawned_at']) if (ctx.carry && ctx.state[k]) keep[k] = ctx.state[k];
  writeJsonAtomic(sp, Object.assign({ phase: 'pause-requested', requested_at: new Date().toISOString(), used: verdict.used, threshold: verdict.threshold }, keep));
  log(`${sid8(sid)} used=${verdict.used}% ≥ ${verdict.threshold}% → requesting pause${ctx.carry ? ' (after the repause limit)' : ''}`);
  allow({ decision: 'block', reason: blockReason(verdict.used, verdict.threshold, handoff ? handoff.file : null, { skill: autopause.pause_skill, instructions: autopause.pause_instructions }) });
}

/** (c): `--request-now` / `--keep-session` from the session's own Bash tool. */
function requestNow(root, keepSession) {
  const flag = keepSession ? '--keep-session' : '--request-now';
  const sid = process.env.CLAUDE_CODE_SESSION_ID || '';
  if (!sid) {
    process.stderr.write(`gsd-pause-hook ${flag}: CLAUDE_CODE_SESSION_ID is not set — run it from the session's own Bash tool\n`);
    process.exitCode = 1;
    return;
  }
  const config = readProjectConfig(root);
  if (!readAutopauseConfig(root, config).enabled) {
    process.stdout.write(`autopause.enabled is false — ${flag} does nothing; the pause stays manual (/clear + /gsd-resume-work by hand).\n`);
    return;
  }
  const sp = statePathFor(root, config, sid);
  const log = makeLogger(path.join(stateDir(root, config), 'gsd-pause-hook.log'));
  const used = readUsedPct(sid);
  const existing = readJson(sp);
  if (keepSession) {
    writeJsonAtomic(sp, { phase: 'keep-session', requested_at: new Date().toISOString(), manual: true, used, threshold: null });
    log(`${sid8(sid)} keep-session (used=${used}%) — the next committed pause will NOT be cleared`);
    process.stdout.write(`keep-session written for ${sid8(sid)}: the pause you write now stays paused (no automatic /clear for 30 min).\n`);
    return;
  }
  if (isRequested(existing, Date.now()) && existing.phase !== 'keep-session') {
    process.stdout.write(`pause already requested for ${sid8(sid)} at ${existing.requested_at} — kept.\n`);
    return;
  }
  writeJsonAtomic(sp, { phase: 'pause-requested', requested_at: new Date().toISOString(), manual: true, used, threshold: null });
  log(`${sid8(sid)} pause-requested manually (used=${used}%)`);
  process.stdout.write(`pause-requested written for ${sid8(sid)}. Now run the ${readAutopauseConfig(root, config).pause_skill || DEFAULT_PAUSE_SKILL} skill; the Stop after its commit spawns autopause.clear_command.\n`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--await-quiet')) {
    awaitQuiet(argv[argv.indexOf('--await-quiet') + 1]);
    return;
  }
  if (argv.includes('--request-now') || argv.includes('--keep-session')) {
    requestNow(resolveProjectRoot(process.cwd()).root, argv.includes('--keep-session'));
    return;
  }
  const input = readStdinJson();
  const cwd = input.cwd || process.cwd();
  const resolved = resolveProjectRoot(cwd);
  const root = resolved.root;
  const sid = input.session_id || process.env.CLAUDE_CODE_SESSION_ID || '';
  if (!sid) allow(undefined);
  const config = readProjectConfig(root);
  const autopause = readAutopauseConfig(root, config);
  // Capability gate: off → no state, no project log, no decision (one line in <config>/logs per session).
  if (!autopause.enabled) { logDisabledOnce('gsd-pause-hook', sid, cwd, resolved, 'autopause.enabled is not true'); allow(undefined); }
  const dir = stateDir(root, config);
  const log = makeLogger(path.join(dir, 'gsd-pause-hook.log'));
  const sp = statePathFor(root, config, sid);
  const state = readJson(sp) || {};
  const transcriptPath = typeof input.transcript_path === 'string' ? input.transcript_path : '';
  const ctx = { root, sid, config, autopause, state, sp, dir, log, transcriptPath };
  const stopHookActive = input.stop_hook_active === true;

  // (d) a clear waiting for quiet: the waiter owns it. Re-check "did the conversation move on" here too,
  // so a turn that ends before the waiter's next poll still voids the pause.
  if (state.phase === 'clear-deferred') {
    const q = quietSettings(autopause);
    const deferredAt = Date.parse(state.deferred_at || '');
    const waiterAlive = state.await_pid ? pidAlive(state.await_pid) : (Number.isFinite(deferredAt) && Date.now() - deferredAt < 30000);
    if (waiterAlive && Number.isFinite(deferredAt) && Date.now() - deferredAt < q.maxWaitMs + 2 * q.pollMs) {
      const a = q.checks.has('progress')
        ? assessQuiet({ sid, pid: null, transcriptPath, sinceMs: deferredAt, settings: Object.assign({}, q, { checks: new Set(['progress']) }) })
        : { progressed: false };
      if (!a.progressed) { log(`${sid8(sid)} no-op: clear deferred (waiter ${state.await_pid}: ${state.reason || '-'})`); allow(undefined); }
      Object.assign(state, { phase: 'repause-needed', reason: a.reasons[0], repause_at: new Date().toISOString(), await_pid: null, await_token: null });
      writeJsonAtomic(sp, state);
      log(`${sid8(sid)} Stop: ${a.reasons[0]} → repause-needed`);
    } else {
      log(`${sid8(sid)} clear-deferred but the waiter ${state.await_pid} is gone — treating the pause as not cleared`);
      Object.assign(state, { phase: 'clear-abandoned', await_pid: null, await_token: null });
      writeJsonAtomic(sp, state);
    }
  }
  // The pause went void (the conversation moved on while the clear waited): ask for it again.
  // Below the threshold not at every turn: only once the human is quiet, spaced and bounded
  // (repauseVerdict). At or above the threshold the gap and the human-quiet conditions are
  // skipped (the count still bounds it). Once the count is used up the Stop goes back to the
  // normal decision below — a threshold request at most every REQUEST_TTL_MS, a hand-run pause.
  let afterRepauseLimit = false;
  if (state.phase === 'repause-needed') {
    if (stopHookActive) { log(`${sid8(sid)} no-op: repause-needed but stop_hook_active`); allow(undefined); }
    const q = quietSettings(autopause);
    const usedNow = readUsedPct(sid);
    const thresholdNow = resolveThreshold(config);
    const over = usedNow !== null && usedNow >= thresholdNow;
    const v = repauseVerdict(state, q, transcriptPath, Date.now(), over);
    if (v.limit) {
      afterRepauseLimit = true;
      if (!state.repause_limit_notified) {
        state.repause_limit_notified = new Date().toISOString();
        writeJsonAtomic(sp, state);
        log(`${sid8(sid)} ${v.why} — back to the normal decision (threshold request, hand-run pause)`);
        notify(root, autopause, sid, `⏸ autopause [${sid8(sid)}]: the pause went void ${state.repause_count} time(s) because the conversation kept moving — no more repause; it is asked again only at the context threshold (at most every ${REQUEST_TTL_MS / 60000} min). To pause by hand run \`gsd-pause-hook.js --request-now\` first, then the pause`, log);
      }
    } else if (!v.ask) {
      log(`${sid8(sid)} no-op: repause waits — ${v.why}`);
      allow(undefined);
    } else {
      const why = state.reason || 'the conversation moved on after the pause';
      const count = (Number(state.repause_count) || 0) + 1;
      const nowIso = new Date().toISOString();
      writeJsonAtomic(sp, { phase: 'pause-requested', requested_at: nowIso, repause: true, repause_count: count, last_repause_at: nowIso, spawned_at: state.spawned_at || null, used: usedNow, threshold: null });
      log(`${sid8(sid)} repause requested (${count}/${q.repauseMax}${v.over ? `, used=${usedNow}% ≥ ${thresholdNow}%: gap and human-quiet skipped` : ''}): ${why}`);
      allow({ decision: 'block', reason: repauseReason(autopause, why) });
    }
  }

  const doneCmd = autopause.done_command;
  // With done_command the project, not a HANDOFF.latest.<role>.json, says when the pause is done.
  const handoff = doneCmd ? null : handoffFor(root, sid, log);
  const used = readUsedPct(sid);
  const threshold = resolveThreshold(config);
  const session = handoff ? findSession(sid) : null;
  const floorMs = handoff ? sessionFloorMs(session, state) : null;
  if (doneCmd && state.phase === 'pause-requested' && isRequested(state, Date.now())) {
    const doneSession = findSession(sid);
    const done = runDoneCommand(ctx, doneSession);
    if (done) spawnClear(ctx, done, doneSession, null);
  }
  const verdict = decide({ stopHookActive, state, handoff, used, threshold, nowMs: Date.now(), floorMs });

  if (verdict.kind === 'spawn-clear') spawnClear(ctx, handoff, session, floorMs);
  if (verdict.kind === 'request') {
    if (afterRepauseLimit) {
      // The normal rule "one request per REQUEST_TTL_MS", counted from the last (re)pause request.
      const lastAsk = Math.max(Date.parse(state.requested_at || '') || 0, Date.parse(state.last_repause_at || '') || 0);
      if (lastAsk && Date.now() - lastAsk < REQUEST_TTL_MS) {
        log(`${sid8(sid)} no-op: used=${verdict.used}% ≥ ${verdict.threshold}% after the repause limit, but the last pause request was ${Math.round((Date.now() - lastAsk) / 60000)} min ago < ${REQUEST_TTL_MS / 60000} min`);
        allow(undefined);
      }
      ctx.carry = true;
    }
    requestPause(ctx, verdict, handoff);
  }
  // verdict.kind === 'none'
  // Only the interesting no-ops are logged; "below threshold" every turn would drown the log.
  if (!/^used=/.test(verdict.reason)) log(`${sid8(sid)} no-op: ${verdict.reason}`);
  // A requested pause that never completes must not stay silent for the TTL.
  if (!(handoff && handoff.complete)) notifyStall(root, autopause, sid, state, sp, log);
  allow(undefined);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    try { process.stderr.write(`[gsd-pause-hook] ${e && e.message}\n`); } catch (e2) { /* nothing */ }
    crash(ON_CRASH, undefined);
  }
}

module.exports = {
  REQUEST_TTL_MS, HANDOFF_SLACK_MS, DEFAULT_THRESHOLD_USED_PCT,
  SETTLE_MS, STALL_NOTIFY_MS,
  resolveThreshold, stateDir, statePathFor, isRequested, repauseReason, repauseVerdict, isHandoffForRequest, isHandoffToClear, sessionFloorMs, decide, blockReason,
  assessHandoff, gitState,
};
