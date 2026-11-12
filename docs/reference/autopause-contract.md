# Autopause: the unattended pause → `/clear` → resume cycle

The `autopause` capability (`capabilities/autopause/capability.json`, default
off — `autopause.enabled`) is two host hooks and eight `autopause.*` config keys
([CONFIGURATION.md](../CONFIGURATION.md#autopause-settings)); `/gsd-autopause` is
its operator skill. This page is the contract: the files the two hooks and the
project's `*_command` extension points exchange.

## Session resume hook (`gsd-resume-hook.js`)

`hooks/gsd-resume-hook.js` is a `SessionStart` hook (matcher `clear`) that
automates the resume half of an **unattended pause → `/clear` → resume**
cycle for a session that shares one `.planning/` with other sessions and works
under a role (see [pause-work](../../gsd-core/workflows/pause-work.md) — pause is
per session, represented by the session's own `HANDOFF*.json`).

GSD ships both hooks and the two verbs they ride on (`state sessions`,
`state session-resume`, see [CLI-TOOLS.md](../CLI-TOOLS.md)). The Stop hook
([pause side](#pause-side)) decides *when* to pause. GSD does **not** ship the
command that types `/clear` into the session — that needs a way to drive the
terminal (tmux `send-keys`, …) and is environment-specific; it is
`autopause.clear_command`. The contract between it and the resume hook is one
JSON file.

## Contract

```
gsd-pause-hook.js (Stop) + clear_command   gsd-resume-hook.js (SessionStart, source == "clear")
────────────────────────────────────────   ───────────────────────────────────────────────────
1. Stop hook has the session run
   /gsd-pause-work (decision: block)
   → HANDOFF.latest.<role_id>.json
   → .continue-here.latest.<role_id>.md
2. Stop hook spawns autopause.clear_command
   (detached) once both files are settled
3. clear_command writes <pending file>
   and types /clear               ───►  4. pending is < 30 min old ∧ addressed to THIS
                                            Claude Code process ∧ old_sid ≠ new sid
                                         5. claim: *.latest.<role_id>.* → *.claimed.<role_id>.<sid>.*
                                         6. autopause.claim_command (project extension point)
                                         6b. autopause.context_command → "### Project context" (≤ 4 KB)
                                         7. gsd-tools state session-resume --session --role --role-id
                                            --handoff <claimed json>  (JSON output; exit 0 ∧ resumed:true)
                                         8. consume: commit_docs on ∧ both files tracked+clean →
                                            git commit --only (the two .latest deletions);
                                            otherwise remove the files, no git call
                                         9. additionalContext: handoff markdown in full (≤ 32 KB);
                                            over that, 8 KB + the claimed MD stays on disk to Read
                                            (size only — git plays no part) + STATE.md excerpt
                                            + "start from <next_action>, do not run /gsd-resume-work"
10. clear_command may wait for      ◄───  10. writes resumed.json next to the pending file
    <resumed file> (its ack)
```

Pending file — written by `autopause.clear_command`; path from
`.planning/config.json` `autopause.pending_file` (default
`.claude/gsd-resume/pending.json`, always inside the project):

```json
{
  "version": 1,
  "at": "2026-09-16T05:00:00.000Z",
  "claude_pid": 12345,
  "old_sid": "<session id that paused>",
  "role": "coordinator",
  "role_id": "coordinator",
  "handoff_json_path": ".planning/HANDOFF.latest.coordinator.json",
  "handoff_md_path": ".planning/phases/02-x/.continue-here.latest.coordinator.md",
  "only_clear": false
}
```

`claude_pid` is the Claude Code host process that will receive `/clear`
(its id survives `/clear`; the session id does not). The hook checks it via
`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json` (`sessionId` must equal the new
session id) and falls back to walking its own process ancestry. `only_clear`
(or a missing `role_id`) means "clear only, claim nothing".

Resumed file — sibling `resumed.json`:

```json
{ "version": 1, "at": "…", "old_sid": "…", "new_sid": "…", "role_id": "coordinator",
  "role": "coordinator", "claimed": null, "commit": "8bad936", "ok": true, "injected_bytes": 1263 }
```

## When it does nothing

If any precondition fails — a different `source`, no or stale pending file, a
pending file addressed to another process, an unchanged session id — the hook
claims nothing. It only injects one line listing the unclaimed
`HANDOFF.latest.*.json` files, and the session falls back to the manual
`/gsd-resume-work`. Every failure inside the automatic path (rename, the
claim command, `session-resume`, the commit) is reported in the injected
text; the hook never blocks the session and always exits 0.

## Project extension points

| Key (`.planning/config.json`) | Used by | Purpose |
|---|---|---|
| `autopause.pending_file` | both hooks | where `autopause.clear_command` writes the pending record; the state files and logs of both hooks live in the same directory |
| `autopause.claim_command` | hook | runs after the claim, before `session-resume` — whatever registration of the new session id the project needs (a per-session role file, a project lock keyed by session id, …); nothing project-specific lives in the hook. Env: `GSD_RESUME_SESSION_ID`, `GSD_RESUME_OLD_SESSION_ID`, `GSD_RESUME_ROLE`, `GSD_RESUME_ROLE_ID`, `GSD_RESUME_HANDOFF_JSON`, `GSD_RESUME_HANDOFF_MD`, `CLAUDE_CODE_SESSION_ID` |
| `autopause.context_command` | hook | runs after the claim; exit 0 → stdout (≤ 4 KB, else first 4 KB + `<!-- TRUNCATED -->`) is appended as `### Project context (autopause.context_command)`. Same env as `autopause.claim_command`, 10 s timeout. For the lines a role keeps outside its handoff — e.g. `grep` the role / `successor` lines out of STATE.md `## Session Continuity` — without Reading the whole file back |
| `autopause.notify_command` | pause-work `notify` step; pause hook | how to reach the user when a pause ends with something only they can act on, and the pause hook's one-time report of a requested pause that produced no handoff within 10 min (`GSD_PAUSE_MESSAGE`, `GSD_PAUSE_SESSION_ID`) |
| `hooks.context_critical_threshold` | pause hook (default source of `autopause.threshold_used_pct`) | the context monitor's CRITICAL fire-point ("remaining ≤ N %"): the pause runs at `100 − N` used, so WARNING means "wrap up" and CRITICAL means "the pause runs" — one signal |

Both commands run through the platform shell (`cmd.exe` on Windows, `/bin/sh`
elsewhere); a small Node script that reads the environment is the portable
choice.

## Pause side

`hooks/gsd-pause-hook.js` is the **Stop** hook that decides when to pause as a
stateless per-turn check, so a project only has to provide the two shell
commands GSD cannot: an optional guard and the `/clear` sender.

```
every Stop                      gsd-pause-hook.js
──────────                      ─────────────────
                                used% = <tmpdir>/claude-ctx-<sid>.json (gsd-statusline.js)
(b) OUR handoff is committed    → spawn autopause.clear_command DETACHED (env below),
    and newer than this session   state → clear-spawned
(a) used% ≥ threshold ∧ not     → autopause.guard_command (exit 0 = go)
    requested (30 min TTL) ∧      → state → pause-requested
    !stop_hook_active             → {"decision":"block","reason":"run gsd-pause-work now …"}
otherwise                       → nothing
```

- The block reason tells the session to run `gsd-pause-work` through the WIP
  commit, ask nothing (unknown → `unknown`) and **measure** state rather than
  recall it.
- (b) accepts a `HANDOFF.latest.<role_id>.json` with `session_id` == ours whose
  `.continue-here.latest.<role_id>.md` twin exists and is non-empty, both files
  settled (unchanged for 10 s — a Stop that arrives earlier waits out the rest, so an
  idle session's only Stop is not missed), and whose timestamp is **newer than this session** —
  `max(<config>/sessions/<pid>.json.startedAt, state.spawned_at, state.resumed_at)`,
  the last written by the resume hook. Whether the hook requested the pause or
  the user ran `/gsd-pause-work` by hand makes no difference: **a pause
  committed in this session is the decision to hand over** — the arm step is not
  a precondition. The floor is what keeps a previous session's handoff, or one
  already spawned for, from clearing us. Only `keep-session` (30 min) opts out.
  When neither `startedAt` nor `resumed_at` is known the hook falls back to the
  stricter requested-pause rule (timestamp ≥ `requested_at − 60 s`) — it never
  guesses. **git is not consulted** — a WIP commit is GSD's default (`commit_docs`),
  not this capability's contract; a pause whose commit failed, a project with
  `commit_docs: false`, or one without git hands over the same way (the log notes
  whether the files happened to be committed). A half-written pair (JSON without its
  twin, still changing) is logged as "handoff in progress"; a requested pause with no
  complete handoff after 10 min is reported once through `autopause.notify_command`.
- `node gsd-pause-hook.js --request-now` (from the session's own Bash;
  `CLAUDE_CODE_SESSION_ID`) writes `pause-requested` (`manual: true`) unless a
  live request exists; `--keep-session` writes `keep-session`. Both are no-ops
  with a message while autopause is off.
- State/log: `state.<sid>.json` and `gsd-pause-hook.log` next to
  `autopause.pending_file`. `stop_hook_active` (the Stop after our own
  block) never blocks again.

Threshold: `autopause.threshold_used_pct`, else `100 − hooks.context_critical_threshold`, else 75 — the
context monitor derives the same number and, with autopause on, its WARNING/CRITICAL text says
"Automatic pause will run at N% … Do NOT run /gsd-pause-work yourself" (one signal, not two).

**One path, not two.** `/gsd-pause-work` runs `gsd-pause-hook.js --request-now` at its start
whenever autopause is on (idempotent when the hook already requested), so a hand-started pause is
cleared and resumed exactly like a hook-requested one — the freshest handoff is the one written
right before the clear. `/gsd-pause-work --keep-session` writes `keep-session` (30 min) instead
and (b) leaves that pause alone.
Guard env: `GSD_PAUSE_SESSION_ID`, `GSD_PAUSE_CLAUDE_PID`, `GSD_PAUSE_USED_PCT`.
Clear env: `GSD_CLEAR_SESSION_ID` (old id), `GSD_CLEAR_CLAUDE_PID`, `GSD_CLEAR_SESSION_NAME`
(the session's optional display name from `<CLAUDE_CONFIG_DIR>/sessions/<pid>.json`, empty when never set), `GSD_CLEAR_ROLE`, `GSD_CLEAR_ROLE_ID`,
`GSD_CLEAR_HANDOFF_JSON`, `GSD_CLEAR_HANDOFF_MD`, `GSD_CLEAR_STATE_DIR` (project-relative
POSIX), `GSD_CLEAR_PROJECT_DIR` (absolute) and `GSD_CLEAR_RESUME_PROMPT`. The clear command is
expected to type `/clear` into the session and to write the pending record described above, so
`gsd-resume-hook.js` can finish the cycle — and then to type the resume prompt (below).

### Project root

All three hooks (pause, resume, context monitor) act on the nearest directory holding
`.planning/config.json`, walking up from the hook's `cwd` — **bounded**, so a session never picks
up an enclosing project's config: with `CLAUDE_PROJECT_DIR` the walk stops there (cwd outside it:
`CLAUDE_PROJECT_DIR` only); without it the walk stops at cwd's git toplevel (a `.planning` that is
its own repository counts as part of the project above it); `$HOME` is a candidate only when it is
cwd itself. So a nested repository, a session started in `.claude/worktrees/<x>`, or a
`$HOME/.planning` never switch autopause on for the sessions below them. The hook's `cwd` is the
session's current directory: a session that ran `cd .planning` used to read
`.planning/.planning/config.json`, find autopause off and skip every Stop silently. A project
whose config exists but has `autopause.enabled` not true gets one line per session (hook, session,
root and how it was found, cwd, config path) in `<CLAUDE_CONFIG_DIR>/logs/gsd-autopause.log` —
never in the project.

### Quiet gate

A pause being *done* does not make the session *inactive*: the turn that wrote it may have
background shells, subagents still working, queued messages, or a user who just typed. With
`autopause.quiet_gate` (default **on**) and a `clear_command`, (b) does not spawn the clear
command; it records `clear-deferred` and spawns a detached waiter
(`gsd-pause-hook.js --await-quiet <state dir>/await.<sid>.json`). The waiter re-assesses every
`quiet_poll_s` (60) — no Stop is needed — until every enabled check in `quiet_checks` passes:

| check | quiet when |
|---|---|
| `status` | `<config>/sessions/<pid>.json` still has our session id, status `idle`/`shell`, unchanged for ≥ `quiet_idle_s` (60). A `busy` status always defers (no ignore key): it is a live turn of the main session, and a project's `clear_command` should itself wait for idle before typing `/clear` |
| `children` | no child of the Claude pid whose command line matches `quiet_child_match` (default `shell-snapshots` — the Bash tool's shells, background ones included; resident MCP servers do not match) and not `quiet_child_ignore`. With `quiet_ignore_children: true` (default false) live shells are only recorded in the facts (`children_ignored`) and do not defer the clear |
| `subagents` | no **running** subagent: no `<transcript>/subagents/agent-*.meta.json` without `finished: true` (the host adds the key when a subagent ends and omits it while it runs), among those changed within `quiet_subagent_stale_h` (6). A finished subagent's last words ("Waiting…") are not looked at. With `quiet_ignore_subagents: true` (default false) running ones are only recorded in the facts (`subagents_ignored`) and do not defer the clear |
| `human` | ≥ `quiet_human_s` (300) since the last human prompt (`origin.kind == "human"`) — counted from the end of its reply when that reply is the last turn. Non-human input (below) is not a human prompt and its replies do not extend this |
| `queue` | no queued message (transcript `queue-operation` enqueue − dequeue − remove) |
| `progress` | no human prompt and no tool call in the transcript after the pause was found done — except the tool calls of turns that answer non-human input (below) |
| `waiting` | the session's own last words do not match `quiet_waiting_re` (default English "Waiting…"; set it for other languages) — **only before the pause is done**. The waiter runs after it, where the last words are the pause's own report ("committed … waiting for the automatic /clear"): there a match is noted in the logged facts (`last_words_waiting`) and never defers the clear |

**Non-human input** (`quiet_ignore_nonhuman_input`, default `true`). A user entry is non-human when its
`origin.kind` is anything but `human` (`peer`, `task-notification`, ...), when a `human` entry holds only
`<system-reminder>` blocks (at least one, and no other text or image: an image-only human input stays human), or — with no origin, usually `isMeta` — when its text starts with
`<cross-session-message`, `Another Claude session sent a message`, `<task-notification` (SubagentHandback)
or `[csm]`. An `isMeta` line with no origin that is a bare `<system-reminder>` (e.g. a session-rename note) and any other `isMeta` entry without origin (a `/loop` request, skill body) does not change the turn: it stays with the previous owner. Tool results, skill bodies, local-command echoes and the pause hook's own
Stop feedback do not start a turn of either kind. The assistant entries after a non-human input belong to
a non-human turn until the next human prompt: they do not extend the `human` check (counted only from the
human's last input or the end of the reply to it), and their tool calls are recorded in the facts
(`nonhuman_since`) but do not make `progress` fail — unless the call changes things, in which case it counts
like a human turn's call and voids the pause: a tool named in `quiet_nonhuman_void_tools` (default
`Agent,Edit,Write,MultiEdit,NotebookEdit`), a tool name matching `quiet_nonhuman_void_tool_re` (default: MCP
`create|update|batch|delete|write|set` tools, `Artifact`, `ArtifactData`), or a Bash command matching
`quiet_nonhuman_void_bash_re` (default: state-changing `git` incl. `git -C dir` / `-c k=v` / `--git-dir`, `sed -i`, `perl -i`, `tee`,
`>`/`>>`/`2>`/`&>` redirects other than `/dev/null` and fd duplication, `mv|rm|cp|install|touch|mkdir|...` at a command position, `curl -o` (not `/dev/null`), `python -` or `python -c` / `node -e` that write, `gh pr|issue|release` writes, `tmux send-keys`, sched `submit`; see capability.json for the full pattern; a false positive only stops the clear). The default covers representative writes only and is not complete (most writes done inside a script do not match); a false positive only stops the clear. An invalid regular expression is logged once (`gsd-autopause.log`) and the default is used instead. So a done pause survives peer messages and
subagent completions that the session merely answers. A human prompt after the pause still voids it, and
so do tool calls in a human turn. Read-only work (Read, SendMessage, ...) does not void it. Set `quiet_ignore_nonhuman_input: false` for
the old, stricter rule (every tool call after the pause voids it, replies extend the human check).

A check whose material cannot be read — no `transcript_path` in the Stop input or an unreadable
transcript, no `sessions/<pid>.json` or no status in it, no `ps` — is **unknown**: logged (and
reported once through `notify_command`) and skipped, never keeping the gate shut. The transcript is
read from its last 8 MB; a human prompt older than that counts as old. If the session id in
`sessions/<pid>.json` changes or the Claude process exits while waiting (cleared or closed by
hand) the waiter stops without clearing or notifying. The waiter is identified by a token written
into the state before it is spawned, re-reads the config every poll and the state right before
every write (a Stop's decision is never overwritten).

Then it spawns `clear_command` (`clear-spawned`, the facts it saw are logged). While waiting,
`state.reason` and the log say why (one line per change). Outcomes besides the clear:

- **The conversation moved on** (`progress` fails — also checked at every Stop while deferred,
  so a turn that ends before the next poll counts): the pause is void → `repause-needed`. Not
  every turn re-asks: a Stop re-arms `pause-requested` (fresh `requested_at`, `repause: true`, so a
  done_command's old mark no longer counts and a handoff must be newer than the deferral) and
  blocks with "run the pause again" only when the human's last input is ≥ `quiet_human_s` old,
  ≥ `quiet_repause_gap_min` (20) after the previous repause, and at most `quiet_repause_max` (2)
  times per pause. While context used% is at or above the pause threshold the first two
  conditions are skipped (the pause cannot wait for a lull); the count still applies. Once the
  count is used up: one `notify_command` message, and every later Stop takes the normal decision
  again — a threshold request at most once per 30 min counted from the last (re)pause request
  (the count is carried, so a further void does not start a new round of repauses), or a
  hand-run pause (`--request-now` first when `done_command` is used). The session is not cleared
  by a void pause.
- **Done but still deferred**: after `quiet_defer_notify_min` (10) one `notify_command` message
  with the session id, the reason and the elapsed time; repeated every
  `quiet_defer_renotify_min` (30) while the deferral lasts (`state.defer_notified_at`,
  `defer_notify_count`). 0 switches the first message / the repeats off.
- **Never quiet** within `quiet_max_wait_min` (120; the 30-min request TTL covers request → done
  only): `clear-abandoned`, one `notify_command` message, nothing typed.
- `quiet_high_used_pct` > 0: one `notify_command` message while deferred at or above it.
- A deferred state whose waiter died is treated as `clear-abandoned` at the next Stop.

`quiet_gate: false` restores the immediate spawn.

Known false "quiet" (not detected): background work detached from the Claude process (`setsid`,
`nohup … &` re-parented to init), waiting on another session's reply or a scheduled wake-up (what the
session says after a done pause is not evidence either way), remote jobs waited on without a local process,
and a subagent that died without `finished` in its meta (counted as running for up to
`quiet_subagent_stale_h`, a false "busy" instead).

### Resume prompt

The resume hook cannot start a turn: after `/clear` the fresh session sits idle with the injected
context until something is typed. `GSD_CLEAR_RESUME_PROMPT` is what the clear command should
type after the ack: `autopause.resume_prompt`, else `/<resume_skill>`, else a generic "resume from
the injected handoff" line. The clear command waits for the NEW session (`resumed.json`
`new_sid`) to be idle, types the prompt only when the new transcript has no human prompt yet
(never twice — the user may have typed first), confirms the turn started (status not idle, or a
prompt in the transcript), retries a bounded number of times and reports a failure through
`notify_command`. `docs/examples/autopause-tmux-clear.js` does this.

## Project-owned pause and resume

A project with its own pause/resume procedure (its own skills, its own hand-over
file instead of `HANDOFF*.json`, sessions without a role) keeps GSD's *timing*
(threshold, `/clear` sender, pending record) and replaces the *content*. Every
key below is optional; with none set the behaviour above is unchanged. A hook
cannot run a skill: it can only name it in the Stop block reason or in the
SessionStart `additionalContext`, and the session runs it.

| Key | Effect |
|---|---|
| `autopause.pause_skill` | The Stop block reason says "Run the `<skill>` skill NOW" instead of `gsd-pause-work`, and drops the GSD-specific wording (WIP commit, older-handoff note). `--request-now` prints the same name. |
| `autopause.pause_instructions` | Appended to that block reason (a string, or in a hand-edited config.json an array of lines joined by newlines). |
| `autopause.done_command` | Decides "the pause is done" instead of the `HANDOFF.latest.<role_id>.json` check. Runs on each Stop while the state is `pause-requested` (not `keep-session`, not `clear-spawned`); exit 0 → `autopause.clear_command` is spawned (once); non-zero or timeout → not yet. The first stdout line may be JSON `{ "role_id", "role", "note" }`: `role_id` (`[a-z0-9-]+`) and `role` become `GSD_CLEAR_ROLE_ID` / `GSD_CLEAR_ROLE`; both are empty otherwise, as are `GSD_CLEAR_HANDOFF_JSON` / `GSD_CLEAR_HANDOFF_MD`. Env: `GSD_PAUSE_SESSION_ID`, `GSD_PAUSE_CLAUDE_PID`, `GSD_PAUSE_REQUESTED_AT`, `GSD_PAUSE_PROJECT_DIR` (the hook's project root — do not rely on the cwd). 10 s timeout; any settle/commit check is the command's job. |
| `autopause.resume_skill` | Project-owned resume: the injected text says "Run `/<skill>` first". No `HANDOFF` claim, no `state session-resume`, no STATE.md excerpt, no file deleted. |
| `autopause.resume_command` | Its stdout (≤ 32 KB, 20 s) is the injected body of a project-owned resume (alone or with `resume_skill`). |

A project-owned resume still needs the pending record written by `clear_command`
(`old_sid`, `claude_pid`, no `role_id` required — the hook does not look at
it). `claim_command` and `context_command` run as before; the resume env also
carries `GSD_RESUME_PROJECT_DIR`. When the pending record does not validate
(wrong `source`, no / stale pending file, unchanged session id, addressed to
another process) **nothing is injected** — not even the unclaimed-handoff
listing, which would point at files this project does not use — and the reason
goes to `gsd-resume-hook.log`. The resume ack (`resumed.json`) and the pause
hook's session floor are written as usual.

`guard_command` stays the "not now" switch before a pause is requested (it also
receives `GSD_PAUSE_PROJECT_DIR`); use it to leave individual sessions out.

## Registration

Both hooks read `autopause.enabled` first: off, the pause hook exits silently and the
resume hook only prints the unclaimed-handoff listing.

The plugin manifest (`hooks/hooks.json`) registers the resume hook under
`SessionStart` with `"matcher": "clear"` and the pause hook under `Stop`.
For a classic (non-plugin) install add the same entries to `settings.json`
yourself (`$HOME/.claude` below is the config root — `CLAUDE_CONFIG_DIR`, or the
project's `.claude/` for a `--local` install) — both are inert without a pending file / a threshold crossing, so
registering them costs nothing:

```json
{ "hooks": {
  "SessionStart": [ { "matcher": "clear", "hooks": [
    { "type": "command", "command": "node \"$HOME/.claude/hooks/gsd-resume-hook.js\"", "timeout": 60 } ] } ],
  "Stop": [ { "hooks": [
    { "type": "command", "command": "node \"$HOME/.claude/hooks/gsd-pause-hook.js\"", "timeout": 60 } ] } ]
} }
```

`node hooks/gsd-resume-hook.js --dry-run < input.json` prints what a real run
would do (renames, commands, commit, injected size) without writing anything.
