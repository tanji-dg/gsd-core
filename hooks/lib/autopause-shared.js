'use strict';
// hooks/lib/autopause-shared.js — hand-written, NOT generated. The pieces the
// two `autopause` capability hooks (hooks/gsd-pause-hook.js on Stop,
// hooks/gsd-resume-hook.js on SessionStart(clear)) and gsd-context-monitor.js
// share: the autopause.* config view, the state-directory layout next to
// autopause.pending_file, the role-keyed handoff filename, and a few
// best-effort fs / git helpers. Everything here is synchronous and never
// throws on a missing or unreadable file — a hook must never fail because a
// helper did.
//
// Requires only its own siblings (hooks/lib/), like hook-exit.js: the file is
// shipped by scripts/build-hooks.js (HOOKS_SUBDIRS_TO_COPY) and bin/install.js
// recurses one level into hooks/dist/lib/.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { classifyGitProbe } = require('./git-probe.js');
const { readConfigFileBounded } = require('./config-read.js');

// #5048: the read-only probes below (ls-files, diff) refresh the index; the
// compiled owner scrubs that. The hook must still load when the artifact is
// absent (#3582 seam), so fall back to the inherited env.
let readOnlyGitEnv = (base = process.env) => base;
try {
  const { ensureRuntimeBuild } = require('../../gsd-core/bin/ensure-runtime-build.cjs');
  ensureRuntimeBuild();
  ({ readOnlyGitEnv } = require('../../gsd-core/bin/lib/read-only-git-env.cjs'));
} catch {
  // artifact absent: keep the inert fallback above
}

const DEFAULT_PENDING_FILE = '.claude/gsd-resume/pending.json';
const DEFAULT_THRESHOLD_USED_PCT = 75;
const HANDOFF_LATEST_RE = /^HANDOFF\.latest\.([a-z0-9-]+)\.json$/;
const GIT_PROBE_TIMEOUT_MS = 15000;

/**
 * Registry defaults of the autopause.* keys (capabilities/autopause/capability.json)
 * — mirrored here so a hook needs no registry load per turn. threshold_used_pct
 * is intentionally absent: when unset it is DERIVED from the context monitor's
 * CRITICAL point (see resolveThreshold).
 */

const BASH_VOID_PARTS = [
  // git that writes (options before the verb: -C/-c/--git-dir/--work-tree, quoted paths allowed)
  String.raw`\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s"']\S*)|--(?:git-dir|work-tree)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s"']\S*)))*\s+(?:(?:commit|merge|rebase|cherry-pick|push|reset|checkout|stash|switch|restore|clean|am|apply|add|revert|pull|update-ref|rm|mv)\b|tag\s+(?:-[adf]|(?![0-9&]*>)[^-\s]\S*)|branch\s+(?:-[dDmMcCu]|(?![0-9&]*>)[^-\s]\S*)|worktree\s+(?:add|remove|move|prune)\b|config\s+(?:--(?:global|local|system|worktree)\s+)*(?:--(?:add|unset|unset-all|replace-all)\b|[A-Za-z][\w.-]*\s+[^\s-]))`,
  String.raw`\bsed\s+(?:-\S*\s+)*-i`,
  String.raw`\bperl\s+-\S*i`,
  String.raw`\btee\b`,
  // file-changing commands, only where a command can start (not "docker run --rm")
  String.raw`(?:^\s*|[;&|({\n\x60]\s*|\bssh\s[^\n"'|;&]{0,200}?["']\s*|\b(?:ba|z|da)?sh\s+-\w*c\s+["']\s*|\beval\s+["']\s*|-exec\s+|\b(?:then|do|else)\s+|\b(?:sudo|xargs|env|command|exec|time|nohup)\s+(?:-\S+\s+)*)(?:\w+=\S*\s+)*(?:mv|rm|cp|install|touch|mkdir|ln|chmod|truncate|rsync)(?:\s|$)`,
  String.raw`\bdd\s[^\n]{0,2000}of=`,
  String.raw`\bcurl\s(?:[^\n]{0,2000}\s)?(?:-[a-zA-Z]*o\s+(?!/dev/null\b)|-[a-zA-Z]*O\b|--output\s+(?!/dev/null\b)|--remote-name\b)`,
  // python: a script on stdin, or -c that opens a file for writing / writes
  String.raw`\bpython[\d.]*\s+-(?:\s|$)`,
  String.raw`\bpython[\d.]*\s+-c\s[\s\S]{0,4000}?(?:\bopen\([^,()\n]{1,300},\s*(?:mode\s*=\s*)?['"][wax+]|\bopen\([^()\n]{0,300}\bmode\s*=\s*['"][wax+]|write_text|write_bytes|\.write\()`,
  String.raw`\bnode\s+(?:-\S+\s+)*(?:-e|--eval|-p)\s[\s\S]{0,4000}?(?:writeFile|appendFile|createWriteStream|rmSync|unlinkSync|renameSync|mkdirSync|copyFile)`,
  // redirects: > and >> (also 2>f and &>f), not /dev/null and not fd duplication (2>&1, >&2)
  String.raw`>>?(?!>)\s*(?!&|/dev/null)[^\s&]`,
  String.raw`\bgh\s+(?:pr|issue|release)\s+(?:create|merge|edit|close)`,
  // typing into another pane, submitting a job to the scheduler
  String.raw`\bsend-keys\b`,
  String.raw`\bsched_server\.py\s+submit\b|\bremote\.sh\s+run\b`,
];
const BASH_VOID_DEFAULT = BASH_VOID_PARTS.join('|');

const AUTOPAUSE_DEFAULTS = Object.freeze({
  enabled: false,
  guard_command: '',
  clear_command: '',
  pending_file: DEFAULT_PENDING_FILE,
  claim_command: '',
  context_command: '',
  notify_command: '',
  // Project-customisation keys: all empty = the built-in GSD behaviour, unchanged.
  pause_skill: '',
  pause_instructions: '',
  done_command: '',
  resume_skill: '',
  resume_command: '',
  // What the clear command types after the resume ack (the resume hook cannot start a turn).
  // '' = derived: `/<resume_skill>` when resume_skill is set, else DEFAULT_RESUME_PROMPT.
  resume_prompt: '',
  // Quiet gate: after the pause is done, wait until the session is inactive before /clear.
  quiet_gate: true,
  quiet_checks: 'status,children,subagents,human,queue,progress,waiting',
  quiet_idle_s: 60,
  quiet_human_s: 300,
  // true = input that is not a human's (peer / cross-session messages, task-notifications,
  // SubagentHandback, autopause / csm injections, system-reminder-only lines) is not counted as
  // human activity, and the turns that answer it are not "the conversation moved on".
  // false = the old behaviour (the human check counts the replies to it; progress counts its tool calls).
  quiet_ignore_nonhuman_input: true,
  // A tool call that answers non-human input still voids the pause when its tool name is in
  // quiet_nonhuman_void_tools (comma list) or it is a Bash command matching quiet_nonhuman_void_bash_re.
  quiet_nonhuman_void_tools: 'Agent,Edit,Write,MultiEdit,NotebookEdit',
  quiet_nonhuman_void_tool_re: '^mcp__.*__(create|update|batch|delete|write|set)|^(ArtifactData|Artifact)$',
  quiet_nonhuman_void_bash_re: BASH_VOID_DEFAULT,
  quiet_poll_s: 60,
  quiet_max_wait_min: 120,
  quiet_subagent_stale_h: 6,
  quiet_high_used_pct: 0,
  quiet_child_match: 'shell-snapshots',
  quiet_child_ignore: '',
  // true = the checks still look (facts record what was alive) but running subagents / the
  // session's background shells do not defer the clear. false = they defer it (the old behaviour).
  quiet_ignore_subagents: false,
  quiet_ignore_children: false,
  // Last words that mean "still waiting for something" — the waiting check, which only applies
  // BEFORE the pause is done (after it the last words are the pause's own report).
  quiet_waiting_re: '^(waiting\\b|still waiting\\b|i will wait\\b)',
  // Done but still deferred: first notify_command message after this many minutes, then every
  // quiet_defer_renotify_min (0 = no first message / no repeats).
  quiet_defer_notify_min: 10,
  quiet_defer_renotify_min: 30,
  // Repause (the conversation moved on after the pause): at most this many per pause, this far
  // apart, and only at a Stop where the human has been quiet for quiet_human_s.
  quiet_repause_max: 2,
  quiet_repause_gap_min: 20,
});

const DEFAULT_RESUME_PROMPT = 'Resume from the injected handoff: start from its next action.';
const QUIET_CHECKS_ALL = Object.freeze(['status', 'children', 'subagents', 'human', 'queue', 'progress', 'waiting']);

const DEFAULT_PAUSE_SKILL = 'gsd-pause-work';

/** A skill name safe to put in an instruction ("/name" allowed, "plugin:name" allowed); '' when not one. */
function cleanSkillName(v) {
  const n = String(v || '').trim().replace(/^\//, '');
  return /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(n) ? n : '';
}

// ---------------------------------------------------------------------------
// small helpers (fs only; every read is best-effort)
// ---------------------------------------------------------------------------

// #5759: bounded read — a FIFO or device planted at the path must not stall the hook.
function readJson(p) {
  try { return JSON.parse(readConfigFileBounded(p, { required: true })); } catch (e) { return null; }
}

/** tmp + rename in the target directory. No Windows EPERM retry: both hooks
 *  write into a directory only they touch, so a rename race is not expected. */
function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function sid8(s) { return String(s || '').slice(0, 8); }

function toPosix(p) { return p.replace(/\\/g, '/'); }

/** The host's config root — CLAUDE_CONFIG_DIR when set and non-blank, else
 *  ~/.claude (the same rule as gsd-ensure-canonical-path.js resolveConfigDir). */
function claudeHome() {
  const envDir = process.env.CLAUDE_CONFIG_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) return envDir;
  return path.join(os.homedir(), '.claude');
}

function makeLogger(logPath) {
  return (line) => {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch (e) { /* logging must never break the hook */ }
  };
}

/** Synchronous sleep — the hooks are sync end-to-end, so setTimeout would not work. */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The hook's stdin as parsed JSON ({} when empty or malformed). Read
 *  synchronously from fd 0: the hooks do all their work before the first
 *  await would ever resolve, so the event-loop pattern the other hooks use
 *  would only add a callback around the same code. */
function readStdinJson() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch (e) { raw = ''; }
  try { return JSON.parse(raw || '{}') || {}; } catch (e) { return {}; }
}

function readProjectConfig(root) {
  return readJson(path.join(root, '.planning', 'config.json')) || {};
}

function hasProjectConfig(dir) {
  try { return fs.statSync(path.join(dir, '.planning', 'config.json')).isFile(); } catch (e) { return false; }
}

function gitToplevel(dir) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: GIT_PROBE_TIMEOUT_MS, env: readOnlyGitEnv(process.env) });
  if (r.error || r.status !== 0) return null;
  const t = String(r.stdout || '').trim();
  return t ? path.resolve(t) : null;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The project root a hook acts on. A hook's `cwd` is the session's CURRENT
 * directory, which drifts (`cd .planning`, a subdirectory) — reading
 * `<cwd>/.planning/config.json` then silently disables autopause. The walk
 * from cwd up to the nearest directory holding .planning/config.json is
 * BOUNDED, so a session never picks up an enclosing project's config:
 *  - CLAUDE_PROJECT_DIR set, cwd inside it → walk cwd … CLAUDE_PROJECT_DIR (never above);
 *  - CLAUDE_PROJECT_DIR set, cwd outside it → CLAUDE_PROJECT_DIR only;
 *  - no CLAUDE_PROJECT_DIR → walk cwd … the git toplevel of cwd (when that
 *    toplevel is itself a `.planning` repository, the toplevel of its parent);
 *    outside git, cwd and — when cwd is inside a `.planning` directory — the
 *    directory holding it. $HOME is a candidate only when it is cwd itself.
 * Returns { root, how, found } (found: false → root = cwd).
 */
function resolveProjectRoot(cwd, env = process.env) {
  const start = path.resolve(cwd || process.cwd());
  const home = path.resolve((env && env.HOME) || os.homedir());
  const pdRaw = env && typeof env.CLAUDE_PROJECT_DIR === 'string' ? env.CLAUDE_PROJECT_DIR.trim() : '';
  const pd = pdRaw ? path.resolve(pdRaw) : '';
  const walk = (stop, how) => {
    for (let d = start, i = 0; i < 128; i += 1) {
      if ((d !== home || d === start) && hasProjectConfig(d)) return { root: d, how: d === start ? 'cwd' : `${how} (cwd ${start})`, found: true };
      if (d === stop) break;
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
    return null;
  };
  if (pd) {
    if (isInside(start, pd)) return walk(pd, 'ancestor of cwd within CLAUDE_PROJECT_DIR') || { root: start, how: 'no .planning/config.json between cwd and CLAUDE_PROJECT_DIR', found: false };
    if (hasProjectConfig(pd)) return { root: pd, how: 'CLAUDE_PROJECT_DIR (cwd outside it)', found: true };
    return { root: start, how: 'cwd outside CLAUDE_PROJECT_DIR, no config there', found: false };
  }
  let stop = gitToplevel(start);
  if (stop && path.basename(stop) === '.planning') stop = gitToplevel(path.dirname(stop)) || path.dirname(stop);
  if (!stop) {
    const parts = start.split(path.sep);
    const i = parts.lastIndexOf('.planning');
    stop = i > 0 ? parts.slice(0, i).join(path.sep) || path.sep : start;
  }
  if (!isInside(start, stop)) stop = start;
  return walk(stop, 'ancestor of cwd within its repository') || { root: start, how: 'cwd (no .planning/config.json up to the repository root)', found: false };
}

/**
 * One log line when a project HAS .planning/config.json but autopause is off —
 * written to <config>/logs/gsd-autopause.log (never into the project), once per
 * (hook, session, root, reason): the keys seen are kept, bounded, in
 * <config>/logs/gsd-autopause-seen.json (no per-session files left in tmp).
 */
function logDisabledOnce(hookName, sid, cwd, resolved, reason) {
  if (!resolved || !resolved.found) return false;
  const key = `${hookName}|${sid}|${resolved.root}|${reason}`;
  const seenPath = path.join(claudeHome(), 'logs', 'gsd-autopause-seen.json');
  const seen = readJson(seenPath);
  const keys = Array.isArray(seen) ? seen.filter((k) => typeof k === 'string') : [];
  if (keys.includes(key)) return false;
  try { writeJsonAtomic(seenPath, keys.concat([key]).slice(-200)); } catch (e) { /* best effort */ }
  makeLogger(path.join(claudeHome(), 'logs', 'gsd-autopause.log'))(`${hookName} ${sid8(sid)} ${reason}: root=${resolved.root} (${resolved.how}) cwd=${cwd} config=${path.join(resolved.root, '.planning', 'config.json')}`);
  return true;
}

/**
 * Run a notify command with one message. The message (which carries strings
 * from outside: transcript paths, status values, ids) is passed as "$1" and as
 * GSD_PAUSE_MESSAGE — never spliced into the shell text, so `$(…)`, backticks
 * and `$VAR` in it are not expanded. Returns the spawnSync result.
 */
function runNotify(cmd, msg, { cwd, env, timeoutMs = 20000 } = {}) {
  const e = Object.assign({}, env || process.env, { GSD_PAUSE_MESSAGE: msg });
  if (process.platform === 'win32') return spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, env: e, windowsHide: true });
  return spawnSync('/bin/sh', ['-c', `${cmd} "$1"`, 'gsd-notify', msg], { cwd, encoding: 'utf8', timeout: timeoutMs, env: e });
}

// ---------------------------------------------------------------------------
// autopause.* config view
// ---------------------------------------------------------------------------

/**
 * The effective autopause.* settings for a project: the raw root
 * `.planning/config.json` `autopause` block over AUTOPAUSE_DEFAULTS. Only the
 * capability's own keys are read — the pre-capability `hooks.resume_*` /
 * `hooks.pause_*` spellings are NOT consulted (one config surface, not two).
 * Fail-soft: an unreadable config is the defaults (enabled: false).
 *
 * Deliberately a raw config read rather than the registry's
 * isCapabilityActive(): a hook runs on every turn and must not load the
 * capability registry; the installed + surfaced legs are implied by the hook
 * being registered at all.
 */
function readAutopauseConfig(root, config) {
  const cfg = config === undefined ? readProjectConfig(root) : (config || {});
  const raw = cfg && cfg.autopause && typeof cfg.autopause === 'object' ? cfg.autopause : {};
  const out = Object.assign({}, AUTOPAUSE_DEFAULTS);
  for (const key of Object.keys(AUTOPAUSE_DEFAULTS)) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (key === 'enabled') out.enabled = raw[key] === true;
    else if (key === 'pause_instructions' && Array.isArray(raw[key])) out[key] = raw[key].filter((l) => typeof l === 'string').join('\n').trim();
    else if (key === 'pause_skill' || key === 'resume_skill') out[key] = cleanSkillName(raw[key]);
    else if (typeof AUTOPAUSE_DEFAULTS[key] === 'boolean') { if (typeof raw[key] === 'boolean') out[key] = raw[key]; }
    else if (typeof AUTOPAUSE_DEFAULTS[key] === 'number') { const n = Number(raw[key]); if (raw[key] !== '' && typeof raw[key] !== 'boolean' && Number.isFinite(n) && n >= 0) out[key] = n; }
    else if (key === 'quiet_checks' && Array.isArray(raw[key])) out[key] = raw[key].filter((l) => typeof l === 'string').join(',');
    else if (typeof raw[key] === 'string') out[key] = raw[key].trim();
  }
  out.threshold_used_pct = Number.isFinite(Number(raw.threshold_used_pct)) ? Number(raw.threshold_used_pct) : undefined;
  return out;
}

/**
 * The used% at which a pause is requested: autopause.threshold_used_pct, else
 * 100 − the context monitor's CRITICAL point, else 75. `resolvedCritical` is
 * the monitor's already-validated `hooks.context_critical_threshold`; when
 * omitted the raw config value is read.
 */
function resolveThreshold(config, resolvedCritical) {
  const explicit = Number(readAutopauseConfig('', config).threshold_used_pct);
  if (Number.isFinite(explicit) && explicit > 0 && explicit <= 100) return explicit;
  const hooks = (config && config.hooks) || {};
  const critical = Number.isFinite(resolvedCritical) ? resolvedCritical : Number(hooks.context_critical_threshold);
  if (Number.isFinite(critical) && critical >= 0 && critical < 100) return 100 - critical;
  return DEFAULT_THRESHOLD_USED_PCT;
}

/**
 * Resolve the pending-file location from `.planning/config.json`
 * (`autopause.pending_file`, relative to the project root). Always inside
 * the project: an absolute or traversing value falls back to the default.
 */
function resolvePendingPath(root, config) {
  let rel = DEFAULT_PENDING_FILE;
  const v = readAutopauseConfig(root, config).pending_file;
  if (typeof v === 'string' && v.trim()) rel = v.trim();
  const abs = path.resolve(root, rel);
  const inside = path.relative(root, abs);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return path.resolve(root, DEFAULT_PENDING_FILE);
  return abs;
}

/** The directory the pending record, both hooks' state files and logs live in. */
function stateDir(root, config) {
  return path.dirname(resolvePendingPath(root, config));
}

/** Per-session state file of the pause → clear → resume cycle: state.<sid>.json. */
function statePathFor(root, config, sid) {
  const safe = String(sid).replace(/[^A-Za-z0-9._-]+/g, '_');
  return path.join(stateDir(root, config), `state.${safe}.json`);
}

// ---------------------------------------------------------------------------
// handoff files
// ---------------------------------------------------------------------------

/**
 * `.continue-here.latest.<role_id>.md`, searched under .planning to depth 3
 * (resume-project.md's `find .planning -maxdepth 3`); a hint dir (the
 * handoff JSON's phase_dir) is tried first. The same walk as
 * src/session-store.cts findContinueHere — a hook cannot require the compiled
 * CLI, so the walk lives here for the hooks.
 */
function findLatestContinueHere(root, roleId, hintDir) {
  const name = `.continue-here.latest.${roleId}.md`;
  if (hintDir) {
    const p = path.resolve(root, hintDir, name);
    if (fs.existsSync(p)) return p;
  }
  const stack = [[path.join(root, '.planning'), 0]];
  while (stack.length) {
    const [d, depth] = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory() && depth < 3 && e.name !== 'node_modules') stack.push([p, depth + 1]);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// git (informational only — no hook decision depends on these)
// ---------------------------------------------------------------------------

/**
 * Does this project commit its planning docs? GSD's own switch:
 * `commit_docs: false` / `planning.commit_docs: false`, or a .gitignored
 * .planning/ (checked only when a repository exists). Off → the hooks make
 * no git call at all. A deliberate subset of src/config-loader.cts's
 * resolver (no sub_repos / phase_commit_docs handling — a hook cannot
 * require the compiled CLI).
 */
function commitDocsEnabled(root, config) {
  const cfg = config === undefined ? readProjectConfig(root) : (config || {});
  if (cfg.commit_docs === false) return false;
  if (cfg.planning && typeof cfg.planning === 'object' && cfg.planning.commit_docs === false) return false;
  if (!fs.existsSync(path.join(root, '.git'))) return false;
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', '--no-index', '--', '.planning'], { stdio: 'ignore', timeout: GIT_PROBE_TIMEOUT_MS }); // allow-index-refresh: --no-index never opens the index
  return r.status !== 0;
}

/**
 * Is `rel` tracked AND unmodified in git? Only asked when commit_docs is on.
 * A probe that could not run (timeout, spawn failure — #3911) is "no": the
 * callers only ever use "yes" to commit a deletion, so an unknown answer must
 * not become one.
 */
function trackedAndClean(root, rel) {
  const a = spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', rel], { stdio: 'ignore', timeout: GIT_PROBE_TIMEOUT_MS, env: readOnlyGitEnv(process.env) });
  if (!classifyGitProbe(a).determined || a.status !== 0) return false;
  const b = spawnSync('git', ['-C', root, 'diff', '--quiet', 'HEAD', '--', rel], { stdio: 'ignore', timeout: GIT_PROBE_TIMEOUT_MS, env: readOnlyGitEnv(process.env) });
  return classifyGitProbe(b).determined && b.status === 0;
}

/** gsd-tools.cjs next to this hook bundle: <root>/gsd-core/bin/ in the repo and
 *  <config>/gsd-core/bin/ once installed — the same resolution as
 *  gsd-context-monitor.js. null when absent (a hook then degrades, never fails). */
function findGsdTools() {
  const p = path.join(__dirname, '..', '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
  return fs.existsSync(p) ? p : null;
}

// ---------------------------------------------------------------------------
// quiet gate (is the session inactive enough to /clear?)
// ---------------------------------------------------------------------------

function safeRegExp(src, fallback, flags = '') {
  if (!src) return fallback;
  // allow-adhoc-regex-escape: the value IS a regular expression the project configures (quiet_* patterns)
  try { return new RegExp(src, flags); } catch (e) { return fallback; }
}

const WARNED_BAD_RE = new Set();
/** A configured regexp for the non-human void keys; an invalid one is logged once per process and then ignored. */
function voidRegExp(key, v) {
  const def = AUTOPAUSE_DEFAULTS[key];
  const src = v == null ? def : v;
  if (!src) return null;
  try { return new RegExp(src); } catch (e) {
    if (!WARNED_BAD_RE.has(key + '|' + src)) {
      WARNED_BAD_RE.add(key + '|' + src);
      try { makeLogger(path.join(claudeHome(), 'logs', 'gsd-autopause.log'))(`config: autopause.${key} is not a valid regular expression (${e.message}) - using the default`); } catch (e2) { /* best effort */ }
    }
    try { return def ? new RegExp(def) : null; } catch (e3) { return null; }
  }
}

/** The quiet-gate settings from an autopause view (readAutopauseConfig). */
function quietSettings(autopause) {
  const a = autopause || AUTOPAUSE_DEFAULTS;
  const wanted = String(a.quiet_checks || '').split(/[\s,]+/).filter(Boolean);
  const checks = new Set(wanted.filter((c) => QUIET_CHECKS_ALL.includes(c)));
  const pollEnv = Number(process.env.GSD_AUTOPAUSE_QUIET_POLL_MS); // env: test seam only
  return {
    enabled: a.quiet_gate !== false,
    checks,
    idleMs: Number(a.quiet_idle_s) * 1000,
    humanMs: Number(a.quiet_human_s) * 1000,
    ignoreNonhumanInput: a.quiet_ignore_nonhuman_input !== false,
    nonhumanVoid: {
      tools: new Set(String(a.quiet_nonhuman_void_tools == null ? AUTOPAUSE_DEFAULTS.quiet_nonhuman_void_tools : a.quiet_nonhuman_void_tools).split(/[\s,]+/).filter(Boolean)),
      toolRe: voidRegExp('quiet_nonhuman_void_tool_re', a.quiet_nonhuman_void_tool_re),
      bashRe: voidRegExp('quiet_nonhuman_void_bash_re', a.quiet_nonhuman_void_bash_re),
    },
    pollMs: pollEnv > 0 ? pollEnv : Math.max(1, Number(a.quiet_poll_s)) * 1000,
    maxWaitMs: Number(a.quiet_max_wait_min) * 60000,
    subagentStaleMs: Number(a.quiet_subagent_stale_h) * 3600000,
    highUsedPct: Number(a.quiet_high_used_pct) || 0,
    childMatch: safeRegExp(a.quiet_child_match, /shell-snapshots/),
    childIgnore: safeRegExp(a.quiet_child_ignore, null),
    ignoreSubagents: a.quiet_ignore_subagents === true,
    ignoreChildren: a.quiet_ignore_children === true,
    waitingRe: safeRegExp(a.quiet_waiting_re, null, 'i') || safeRegExp(AUTOPAUSE_DEFAULTS.quiet_waiting_re, /^waiting\b/i, 'i'),
    repauseMax: Number(a.quiet_repause_max),
    repauseGapMs: Number(a.quiet_repause_gap_min) * 60000,
    deferNotifyMs: Number(a.quiet_defer_notify_min) * 60000,
    deferRenotifyMs: Number(a.quiet_defer_renotify_min) * 60000,
  };
}

/** What the clear command should type after the resume ack ('' = nothing). */
function resumePrompt(autopause) {
  const a = autopause || AUTOPAUSE_DEFAULTS;
  if (a.resume_prompt) return a.resume_prompt;
  if (a.resume_skill) return `/${a.resume_skill}`;
  return DEFAULT_RESUME_PROMPT;
}

// The transcript is read from its END: the facts the gate needs are recent. A
// human prompt older than the tail is reported as "older than the tail" (null
// with tailOnly), which the human check treats as quiet. Test seam: env.
const TRANSCRIPT_TAIL_BYTES = Number(process.env.GSD_AUTOPAUSE_TAIL_BYTES) > 0 ? Number(process.env.GSD_AUTOPAUSE_TAIL_BYTES) : 8 * 1024 * 1024;

function entryMs(o) {
  const t = Date.parse((o && o.timestamp) || '');
  return Number.isFinite(t) ? t : null;
}

function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every((c) => c && c.type === 'tool_result');
}

// true when the content has at least one <system-reminder> block and nothing else (no other text, no image).
function onlySystemReminders(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content : []);
  if (!blocks.length) return false;
  let reminders = 0;
  for (const b of blocks) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') return false;
    const rest = b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, () => { reminders += 1; return ''; }).trim();
    if (rest) return false;
  }
  return reminders > 0;
}

function entryText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '';
}

// Text that only the harness / another process injected: a peer message, a task notification
// (SubagentHandback), a csm message, a bare system-reminder.
const INJECTED_TEXT_RE = /^\s*(?:<cross-session-message\b|Another Claude session sent a message|<task-notification\b|\[csm\])/;

/**
 * Who started a user entry: 'human' | 'nonhuman' | null (null = does not change who the current
 * turn belongs to: tool results, skill bodies, local-command echoes, the Stop-hook feedback of
 * the pause itself — those continue the turn they are part of).
 *  - origin.kind other than 'human' (peer, task-notification, ...) is nonhuman;
 *  - origin.kind 'human' whose text is only <system-reminder> blocks is nonhuman;
 *  - no origin (or a meta entry): nonhuman only when the text is a known injection.
 */
function inputKind(o) {
  const c = o.message && o.message.content;
  if (isToolResultOnly(c)) return null;
  const kind = o.origin && o.origin.kind;
  const text = entryText(c);
  if (kind && kind !== 'human') return 'nonhuman';
  if (kind === 'human') return onlySystemReminders(c) ? 'nonhuman' : 'human';
  if (INJECTED_TEXT_RE.test(text)) return 'nonhuman';
  return null;
}

/**
 * Facts from a session transcript (.jsonl), relative to `sinceMs`:
 *   lastHumanMs     the last user entry with origin.kind == 'human'
 *   lastPromptMs    the last user entry that starts a turn (human or not; not meta, not a tool result)
 *   lastAssistantMs the last assistant entry
 *   queued          enqueue − dequeue − remove of queue-operation entries (≥ 0)
 *   humanSince      human prompts after sinceMs
 *   toolUseSince    assistant tool_use blocks after sinceMs (not those answering non-human input, see ignoreNonhuman)
 *   nonhumanToolUseSince  ... those answering non-human input (peer, task-notification, ...)
 *   lastHumanReplyMs the last assistant entry of a turn the human started (or an unattributed one)
 *   promptsSince    turn-starting user entries after sinceMs
 * null when the file cannot be read.
 */
function readTail(p, bytes) {
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error('not a file');
  const len = Math.min(st.size, bytes);
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    let text = buf.toString('utf8');
    if (len < st.size) text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
    return { text, tailOnly: len < st.size };
  } finally { fs.closeSync(fd); }
}

function isVoidingToolUse(b, opts) {
  if (!opts) return false;
  if (opts.tools && opts.tools.has(b.name)) return true;
  if (opts.toolRe && typeof b.name === 'string' && opts.toolRe.test(b.name)) return true;
  const cmd = b.input && typeof b.input.command === 'string' ? b.input.command : '';
  return !!(b.name === 'Bash' && opts.bashRe && cmd && opts.bashRe.test(cmd));
}

function transcriptFacts(tp, sinceMs, ignoreNonhuman = true, voidOpts = null) {
  let text;
  let tailOnly = false;
  try { ({ text, tailOnly } = readTail(tp, TRANSCRIPT_TAIL_BYTES)); } catch (e) { return null; }
  const f = { lastHumanMs: null, lastPromptMs: null, lastAssistantMs: null, lastAssistantText: '', queued: 0, humanSince: 0, toolUseSince: 0, nonhumanToolUseSince: 0, nonhumanPromptsSince: 0, lastHumanReplyMs: null, promptsSince: 0, tailOnly };
  let turn = 'human'; // who the current turn belongs to; unknown before the first entry counts as the old behaviour
  const since = Number.isFinite(sinceMs) ? sinceMs : Infinity;
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }
    const t = entryMs(o);
    if (o.type === 'queue-operation') {
      if (o.operation === 'enqueue') f.queued += 1;
      else if (o.operation === 'dequeue' || o.operation === 'remove') f.queued = Math.max(0, f.queued - 1);
      continue;
    }
    if (o.isSidechain) continue;
    if (o.type === 'user' && t !== null) {
      const ik = ignoreNonhuman ? inputKind(o) : null;
      if (ik === 'nonhuman') {
        turn = 'nonhuman';
        if (t > since) f.nonhumanPromptsSince += 1;
        if (o.isMeta) continue;
      } else if (!o.isMeta && !isToolResultOnly(o.message && o.message.content)) {
        turn = 'human';
      } else continue;
      if (turn === 'human') {
        const human = !!(o.origin && o.origin.kind === 'human');
        f.lastPromptMs = t;
        if (human) f.lastHumanMs = t;
        if (t > since) { f.promptsSince += 1; if (human) f.humanSince += 1; }
      } else {
        f.lastPromptMs = t;
        if (t > since) f.promptsSince += 1;
      }
    } else if (o.type === 'assistant' && t !== null) {
      f.lastAssistantMs = t;
      if (turn === 'human') f.lastHumanReplyMs = t;
      const c = o.message && o.message.content;
      const txt = Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n').trim() : (typeof c === 'string' ? c.trim() : '');
      if (txt) f.lastAssistantText = txt;
      if (t > since && Array.isArray(c)) {
        for (const b of c) {
          if (!b || b.type !== 'tool_use') continue;
          // A non-human turn's tool call still voids the pause when it changes things (edits, commits).
          if (turn === 'nonhuman' && !isVoidingToolUse(b, voidOpts)) f.nonhumanToolUseSince += 1; else f.toolUseSince += 1;
        }
      }
    }
  }
  return f;
}

/** <config>/projects/<any>/<sid>.jsonl — the transcript of a session we only know by id. */
function findTranscript(sid) {
  if (!sid || /[\\/]/.test(sid)) return null;
  const base = path.join(claudeHome(), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch (e) { return null; }
  for (const d of dirs) {
    const p = path.join(base, d, `${sid}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** The host record <config>/sessions/<pid>.json, or null. */
function readSessionRecord(pid) {
  if (!pid) return null;
  return readJson(path.join(claudeHome(), 'sessions', `${pid}.json`));
}

/** Child processes of `pid` that are tool shells (childMatch) and not ignored. null when ps fails. */
function liveToolChildren(pid, settings) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: GIT_PROBE_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  const out = [];
  for (const line of String(r.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== Number(pid) || Number(m[1]) === process.pid) continue;
    const args = m[3];
    if (!settings.childMatch.test(args)) continue;
    if (settings.childIgnore && settings.childIgnore.test(args)) continue;
    out.push({ pid: Number(m[1]), args: args.slice(0, 160) });
  }
  return out;
}

/**
 * Subagents of the session that are still RUNNING: the host writes
 * `finished: true` into <transcript>/subagents/agent-<id>.meta.json when a
 * subagent ends and leaves the key out while it runs, so "no finished:true"
 * is the only mark of a live one (among those whose transcript changed within
 * subagentStaleMs — a subagent that died with its session never gets the mark).
 * What a FINISHED subagent said last is not looked at: "Waiting…" as its final
 * words is a report, not work — anything it left running shows up as a tool
 * shell (children) or as another subagent.
 */
function liveSubagents(tp, settings, nowMs) {
  if (!tp) return [];
  const dir = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    if (!/^agent-.+\.meta\.json$/.test(n)) continue;
    const meta = readJson(path.join(dir, n)) || {};
    const jl = path.join(dir, n.replace(/\.meta\.json$/, '.jsonl'));
    let mt = 0;
    try { mt = fs.statSync(jl).mtimeMs; } catch (e) { mt = 0; }
    if (!(nowMs - mt < settings.subagentStaleMs)) continue;
    const id = n.slice('agent-'.length, -'.meta.json'.length);
    if (meta.finished !== true) out.push(`${id} (running)`);
  }
  return out;
}

/**
 * Is the session quiet enough to /clear? `sinceMs` is when the pause was found
 * done: activity after it means the conversation moved on (progressed → the
 * pause must be redone, never cleared). A check whose material cannot be read
 * (no transcript path / unreadable transcript, no sessions/<pid>.json, no ps)
 * is UNKNOWN: listed in `unknown` and skipped — it never keeps the gate shut.
 * Returns { quiet, progressed, reasons: [..], unknown: [..], gone, facts: {..} }
 * where `gone` says the session this was for no longer exists (cleared by hand,
 * closed): the caller stops waiting.
 *
 * `pauseDone` (the waiter always passes true): the pause is complete, so the
 * session's last words are the pause's own report ("committed … waiting for the
 * automatic /clear") — or a text-only reply after it — and say nothing about
 * work in flight. The `waiting` check is then NOT applied (a match is only
 * noted in facts.last_words_waiting); real work after a done pause is caught
 * by progress / children / subagents / status / queue.
 */
function assessQuiet({ sid, pid, transcriptPath, sinceMs, settings, nowMs = Date.now(), pauseDone = false }) {
  const s = settings;
  const reasons = [];
  const unknown = [];
  const facts = {};
  let gone = '';
  const on = (c) => s.checks.has(c);
  const tf = transcriptPath ? transcriptFacts(transcriptPath, sinceMs, s.ignoreNonhumanInput, s.nonhumanVoid) : null;
  const tfChecks = ['human', 'queue', 'progress', 'waiting'].filter(on);
  if (tfChecks.length && !tf) unknown.push(`${tfChecks.join('/')}: transcript ${transcriptPath ? `unreadable (${transcriptPath})` : 'path unknown'}`);
  let progressed = false;
  if (tf) {
    facts.last_human = tf.lastHumanMs ? new Date(tf.lastHumanMs).toISOString() : (tf.tailOnly ? 'before the transcript tail' : null);
    facts.queued = tf.queued;
    facts.tool_use_since = tf.toolUseSince;
    facts.human_since = tf.humanSince;
    if (tf.nonhumanToolUseSince || tf.nonhumanPromptsSince) facts.nonhuman_since = `${tf.nonhumanPromptsSince} input(s), ${tf.nonhumanToolUseSince} tool call(s) answering them`;
    if (on('progress') && (tf.toolUseSince > 0 || tf.humanSince > 0)) {
      progressed = true;
      reasons.push(`conversation progressed after the pause was done (${tf.humanSince} human prompt(s), ${tf.toolUseSince} tool call(s))`);
    }
    if (on('queue') && tf.queued > 0) reasons.push(`${tf.queued} queued message(s)`);
    if (on('human') && tf.lastHumanMs !== null) {
      // The reply to the human's last input may still be being read: when the
      // last turn was that reply, count from its end too.
      // Replies to non-human input (peer messages, task-notifications) do not extend it.
      const replyMs = s.ignoreNonhumanInput ? (tf.lastHumanReplyMs || 0) : (tf.lastAssistantMs || 0);
      const lastTurnIsReply = s.ignoreNonhumanInput ? replyMs > tf.lastHumanMs : !(tf.lastPromptMs > tf.lastHumanMs);
      const ref = lastTurnIsReply ? Math.max(tf.lastHumanMs, replyMs) : tf.lastHumanMs;
      if (nowMs - ref < s.humanMs) reasons.push(`${Math.round((nowMs - ref) / 1000)} s since the human's last input${lastTurnIsReply ? ' or its reply' : ''} < ${s.humanMs / 1000} s`);
    }
    if (on('waiting') && tf.lastAssistantText && s.waitingRe.test(tf.lastAssistantText)) {
      if (pauseDone) facts.last_words_waiting = 'ignored (pause done)';
      else reasons.push(`the session's last words say it is waiting ("${tf.lastAssistantText.slice(0, 60).replace(/\s+/g, ' ')}")`);
    }
  }
  if (on('status') || on('children')) {
    const rec = readSessionRecord(pid);
    if (rec && rec.sessionId && rec.sessionId !== sid) gone = 'the session id changed (cleared by hand?)';
    else if (pid && !pidAliveShared(pid)) gone = `the Claude process ${pid} is gone`;
    if (on('status')) {
      if (!rec || !rec.sessionId) unknown.push(`status: no sessions/${pid || '<pid>'}.json`);
      else if (rec.sessionId === sid) {
        const upd = Number(rec.statusUpdatedAt) || 0;
        facts.status = rec.status;
        facts.status_for_s = upd ? Math.round((nowMs - upd) / 1000) : null;
        if (!rec.status) unknown.push('status: no status field');
        else if (rec.status !== 'idle' && rec.status !== 'shell') reasons.push(`status ${rec.status}`);
        else if (upd && nowMs - upd < s.idleMs) reasons.push(`idle ${Math.round((nowMs - upd) / 1000)} s < ${s.idleMs / 1000} s`);
      }
    }
  }
  if (on('children')) {
    const kids = pid ? liveToolChildren(pid, s) : null;
    facts.children = kids ? kids.map((k) => k.pid) : null;
    if (kids === null) unknown.push(pid ? 'children: ps unavailable' : 'children: Claude pid unknown');
    else if (kids.length) {
      const msg = `${kids.length} background shell(s) of the session alive (${kids.map((k) => k.pid).join(',')})`;
      if (s.ignoreChildren) facts.children_ignored = msg;
      else reasons.push(msg);
    }
  }
  if (on('subagents')) {
    if (!transcriptPath) unknown.push('subagents: transcript path unknown');
    else {
      const live = liveSubagents(transcriptPath, s, nowMs);
      facts.subagents = live;
      if (live.length) {
        const msg = `subagent(s) not done: ${live.join(', ')}`;
        if (s.ignoreSubagents) facts.subagents_ignored = msg;
        else reasons.push(msg);
      }
    }
  }
  return { quiet: reasons.length === 0, progressed, reasons, unknown, gone, facts };
}

function pidAliveShared(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

module.exports = {
  DEFAULT_RESUME_PROMPT, QUIET_CHECKS_ALL, resolveProjectRoot, hasProjectConfig, logDisabledOnce, runNotify, pidAliveShared,
  quietSettings, resumePrompt, transcriptFacts, findTranscript, readSessionRecord, liveToolChildren, liveSubagents, assessQuiet,
  DEFAULT_PENDING_FILE, DEFAULT_THRESHOLD_USED_PCT, DEFAULT_PAUSE_SKILL, HANDOFF_LATEST_RE, AUTOPAUSE_DEFAULTS, cleanSkillName,
  readJson, writeJsonAtomic, sid8, toPosix, claudeHome, makeLogger, sleepMs, readStdinJson, readProjectConfig,
  readAutopauseConfig, resolveThreshold, resolvePendingPath, stateDir, statePathFor,
  findLatestContinueHere, commitDocsEnabled, trackedAndClean, findGsdTools,
};
