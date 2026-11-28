// allow-test-rule: source-text-is-the-product
// Reads .md product files whose deployed text IS what the runtime loads —
// testing text content tests the deployed contract.
'use strict';

/**
 * Workflow-text invariants for per-session pause (see
 * tests/session-continuity.test.cjs for the runtime half).
 *
 * pause-work.md must route the pause through `state record-session --session`
 * and must never instruct a project-wide `status: paused` / `Paused At:`;
 * resume-project.md must consume the handoff through `state session-resume`
 * (not by hand-editing STATE.md's session block); next.md must key Route 8 on
 * this session's own HANDOFF file.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runGsdTools } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
const BIN_DIR = path.join(__dirname, '..', 'gsd-core', 'bin');
const read = (name) => fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');

/** The bash fences of one `<step name="...">`, in source order. */
function stepFences(workflow, stepName) {
  const text = read(workflow);
  const open = text.indexOf(`<step name="${stepName}">`);
  const close = text.indexOf('</step>', open);
  assert.ok(open !== -1 && close > open, `${workflow} must have a ${stepName} step`);
  const lines = splitLines(text.slice(open, close));
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1)
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'));
}

const CONSUME_FENCE = stepFences('resume-project.md', 'consume_handoff')[0];
const COMMIT_FENCE = stepFences('resume-project.md', 'update_session').find((f) => f.includes('HANDOFF_REMOVED_TSV'));


describe('pause-work.md', () => {
  const body = read('pause-work.md');

  test('records the pause through state record-session with --session', () => {
    assert.match(body, /gsd_run state record-session/);
    assert.match(body, /--session "\$session_id"/);
    assert.match(body, /--role-id "\$role_id"/);
  });

  test('states the per-session rule and never writes a project-wide pause', () => {
    assert.match(body, /Never set STATE\.md `status:` to `paused`/);
    assert.doesNotMatch(body, /^\s*status:\s*paused\s*$/m, 'must not show a `status: paused` frontmatter line to copy');
    assert.doesNotMatch(body, /\*\*Paused At:\*\*/, 'must not instruct a Paused At: line');
  });

  test('commits the per-session record alongside the handoff', () => {
    assert.match(body, /\.planning\/sessions\/\$\{session_id\}\.json/);
  });
});

describe('resume-project.md', () => {
  const body = read('resume-project.md');

  test('lists sessions and resumes through the verbs', () => {
    assert.match(body, /gsd_run state sessions/);
    assert.match(body, /gsd_run state session-resume/);
    assert.match(body, /--action "\[routed action/);
  });

  test('no longer hand-edits the Session Continuity block', () => {
    assert.doesNotMatch(body, /Stopped at: Session resumed, proceeding to \[action\]\n/, 'the old markdown template block must be gone');
    assert.match(body, /do \*\*not\*\* edit `## Session`/);
  });

  test('scans for session-keyed files with guarded globs, not the external find (#3689, #4805)', () => {
    assert.ok(body.includes('for f in .planning/HANDOFF*.json; do'));
    assert.ok(body.includes('for f in .planning/.continue-here*.md "${PLANNING_ROOT}"/*/.continue-here*.md "${PLANNING_ROOT}"/*/*/.continue-here*.md ./.continue-here*.md; do'));
    assert.doesNotMatch(body, /^find \./m);
  });
});

describe('next.md', () => {
  const body = read('next.md');

  test('Route 8 keys on this session\'s own HANDOFF file', () => {
    assert.match(body, /HANDOFF\.\$\{CLAUDE_CODE_SESSION_ID\}\.json/);
    assert.match(body, /HANDOFF\.latest\.<role_id>\.json/);
    assert.match(body, /do not pause this session/);
  });

  test('Gate 1 checks this session\'s own continue-here first', () => {
    assert.match(body, /\.continue-here\.\$\{CLAUDE_CODE_SESSION_ID:-none\}\.md/);
  });
});

// #2014: `cmdCommit` skips an explicit `--files` entry that is no longer on
// disk, so consume_handoff must name the deletions with `--files-removed`.
// Driven here against a real git repo: after the step (and session-resume for
// the keyed cases) `git status` must not still show a ` D` entry.
describe('resume-project.md: consuming a handoff leaves no tracked deletion behind (#2014)', () => {
  const git = (dir, args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

  function repo(t, label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gsd-resume-commit-${label}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    git(dir, ['init', '-q']);
    git(dir, ['config', 'user.email', 'test@example.invalid']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    return dir;
  }

  function seed(dir, files) {
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\ngsd_state_version: "1.0"\nstatus: executing\n---\n\n# STATE\n');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    git(dir, ['add', '.planning']);
    git(dir, ['commit', '-q', '-m', 'seed']);
  }

  function runConsume(dir) {
    // No `set -e`: the fence's first line runs `setopt` on bash (127) and is
    // ignored in the real workflow, where the block is not run under `-e`.
    const res = runHook('-c', [`export PATH=${shellQuote(BIN_DIR)}:$PATH\n${CONSUME_FENCE}\ntest $? -eq 0`], {
      interpreter: 'bash', cwd: dir, env: { ...process.env, GSD_ARGS_NONCE_OFF: '1' },
    });
    assert.equal(res.exitCode, 0, `${res.stderr}\n${res.stdout}`);
  }

  function runCommitStep(dir, removed, { roleId = '', sessionId = '' } = {}) {
    const body = COMMIT_FENCE.replace(/^HANDOFF_REMOVED_TSV=.*$/m, '');
    const script = [
      'set -e',
      `export PATH=${shellQuote(BIN_DIR)}:$PATH`,
      `session_id=${shellQuote(sessionId)}`,
      `role_id=${shellQuote(roleId)}`,
      `HANDOFF_REMOVED_TSV=${shellQuote(removed.join('\n'))}`,
      body,
    ].join('\n');
    const res = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: { ...process.env } });
    assert.equal(res.exitCode, 0, res.stderr);
  }

  function assertNoDeletion(dir) {
    const status = git(dir, ['status', '--porcelain']);
    assert.doesNotMatch(status, /^ ?D /m, `a tracked deletion is still in git status:\n${status}`);
  }

  test('the unnamed root HANDOFF.json and a root checkpoint are committed as removals', (t) => {
    const dir = repo(t, 'unnamed');
    seed(dir, { '.planning/HANDOFF.json': '{}', '.planning/.continue-here.md': 'checkpoint' });

    runConsume(dir);

    assert.equal(git(dir, ['log', '-1', '--format=%s']).trim(), 'docs(resume): consume the pause handoff');
    const show = git(dir, ['show', '--name-status', '--format=', 'HEAD']);
    assert.match(show, /^D\t\.planning\/HANDOFF\.json$/m);
    assert.match(show, /^D\t\.planning\/\.continue-here\.md$/m);
    assertNoDeletion(dir);
  });

  test('a session-id-keyed HANDOFF.json is committed after session-resume deletes it', (t) => {
    const dir = repo(t, 'keyed');
    seed(dir, { '.planning/HANDOFF.S.json': '{}', '.planning/.continue-here.S.md': 'checkpoint' });

    runConsume(dir);
    const resume = runGsdTools(['state', 'session-resume', '--session', 'S', '--action', 'resume'], dir);
    assert.ok(resume.success, resume.error);
    const removed = JSON.parse(resume.output).handoff_removed;
    assert.deepEqual(removed, ['.planning/HANDOFF.S.json']);

    runCommitStep(dir, removed, { sessionId: 'S' });

    const show = git(dir, ['show', '--name-status', '--format=', 'HEAD']);
    assert.match(show, /^D\t\.planning\/HANDOFF\.S\.json$/m);
    assertNoDeletion(dir);
  });

  test('a claimed role handoff and its original latest files are both committed', (t) => {
    const dir = repo(t, 'role');
    seed(dir, {
      '.planning/HANDOFF.latest.design.json': '{}',
      '.planning/.continue-here.latest.design.md': 'checkpoint',
    });

    // check_incomplete_work claims the role handoff with an atomic rename.
    fs.renameSync(path.join(dir, '.planning', 'HANDOFF.latest.design.json'), path.join(dir, '.planning', 'HANDOFF.claimed.design.S.json'));
    fs.renameSync(path.join(dir, '.planning', '.continue-here.latest.design.md'), path.join(dir, '.planning', '.continue-here.claimed.design.S.md'));

    runConsume(dir);
    const consumeShow = git(dir, ['show', '--name-status', '--format=', 'HEAD']);
    assert.match(consumeShow, /^D\t\.planning\/\.continue-here\.latest\.design\.md$/m, 'the original latest checkpoint name is the one HEAD holds');

    const resume = runGsdTools(['state', 'session-resume', '--session', 'S', '--role', 'reviewer', '--role-id', 'design', '--action', 'resume'], dir);
    assert.ok(resume.success, resume.error);
    const removed = JSON.parse(resume.output).handoff_removed;
    assert.deepEqual(removed, ['.planning/HANDOFF.claimed.design.S.json'], 'the verb reports the claimed name');

    runCommitStep(dir, removed, { roleId: 'design', sessionId: 'S' });

    const show = git(dir, ['show', '--name-status', '--format=', 'HEAD']);
    assert.match(show, /^D\t\.planning\/HANDOFF\.latest\.design\.json$/m, 'the tracked latest handoff name is committed');
    assertNoDeletion(dir);
  });
});
