# Ralph Runner

A small outer loop around coding agents for per-run checkouts under `/work`.

It persists a provider thread id in `.ralph/<run-name>/state.json`, runs the
configured test command in `/work/<run-name>`, and if the suite still fails it
resumes the same thread with the latest failure output until the suite
passes, the worktree is clean, or the max turn count is hit.

Each thread also gets an append-only JSONL event log in
`.ralph/<run-name>/events/`.
If Ralph resumes the same thread later, it appends Ralph prompt events plus new
streamed provider events to the same file so each run can be visualized from one
timeline.

The visualization also discovers native Codex child rollouts from their parent
thread metadata. Codex subagents appear as subagent cards with their effective
model and reasoning effort, while their tokens and model-priced cost remain
separate from the supervising root thread's usage. Each Codex child is listed
at the bottom of its parent turn; expanding its Trajectory section loads the
child's messages, commands, and file changes on demand.

Ralph now also enforces a clean repository handoff:

- after each completed phase, the agent should commit its intended changes
- Ralph checks `git status --short`
- if the worktree is dirty, Ralph sends the agent back instead of accepting the handoff

For Codex runs, Ralph can also turn each outer loop into a persisted Codex goal.
Ralph uses `codex app-server` to create or resume the thread, clear any previous
loop goal, and set a fresh active goal for the current blocker. Native-goal
execution then uses a persistent app-server host for the entire Ralph turn.
If app-server goal setup fails, Ralph falls back to carrying the same goal in
the prompt and using `codex exec`.

For Antigravity CLI runs, Ralph submits the objective and turn instructions
through native `/goal`. Antigravity keeps the turn open across goal
continuations. Ralph records the goal in the visualization and requires the
CLI's completion marker before consuming the turn. Ralph then runs its
configured checks and verifies the worktree is clean before advancing.
An interrupted turn returns to native goal mode on restart.

The Antigravity SDK bridge uses portable goals saved in
`.ralph/<run-name>/current-goal.json` and exposes Ralph-owned goal tools.

For Claude runs (`"provider": "claude"`, default model `claude-fable-5`), Ralph
drives the Claude Code CLI in skip-permissions mode the same way it drives the
Codex CLI: `claude --print --output-format stream-json --dangerously-skip-permissions`,
resuming the persisted session id on later turns. The stream-json events are
translated into the same Codex-shaped event log (`item.completed`,
`turn.completed` with normalized token usage plus the exact `total_cost_usd`).
Goal mode uses Claude Code's built-in `/goal` feature: each turn Ralph clears
any leftover goal, sends the turn as `/goal <objective>`, and delivers the
detailed turn instructions as appended system instructions, so Claude's graded
stop hook keeps the agent working until the loop goal is judged complete. The
`/goal` condition is limited to 4000 characters and the grader judges only the
objective, so goal sidecar templates should be self-contained (include the
required exit criteria); oversized objectives are tail-truncated as a last
resort.

By default, Claude gets to act on the first Stop hook rejection in place.
If the grader rejects another response within 10 minutes in the same Ralph
turn, Ralph stops Claude, clears the active goal, runs `/compact`, and reinstalls
the same goal. Ralph includes the two most recent distinct rejection reasons
in the resumed turn instructions, keeping up to 4096 characters per reason.
If Claude exits with the goal still incomplete, Ralph also includes that
feedback when resuming the session.

Only separate responses from the main agent count. Installing a goal, duplicate
reports of the same stop, and subagent events do not count. Each compact
boundary resets the window, including when Claude compacts automatically.
Ralph records `claude.compaction_completed` only after Claude emits a
`compact_boundary` for the requested compaction.

Ralph disables Claude's `ScheduleWakeup` tool: fallback alarms can otherwise
keep a completed print session open until they fire. Ralph owns turn scheduling
and retries; background shell commands still finish through the normal task flow.

After a successful Claude response, 60 seconds without further model activity
while its process remains open produces a background-task warning. On Linux,
Ralph stops only a verified `until ! pgrep -f ...; do sleep ...; done` loop
whose sole match is its own shell, including Claude's shell wrapper, literal
report-`grep` or `[ -s file ]` guards before or after the process wait,
space-containing patterns, either quote style and read-only `cat`/`tail`/`grep`
reports or literal `echo` completion messages. Numeric report guards such as
`[ $(ls ... | xargs grep ... | wc -l) -ge 0 ]` are recognized only when their
pipelines contain supported read-only commands; shell text is never evaluated.
An initially busy wait is rechecked after the grace period without repeated
warnings. Other
workers and ambiguous waits remain untouched. Unreadable PID-namespace links
need no elevated privileges: their processes remain possible matches, and a
matching command with unknown namespace prevents cancellation. Recovery still
requires the goal completion path and external checks; a response alone never
advances the run.
`RALPH_CLAUDE_RESPONSE_GRACE_MS` adjusts the diagnostic grace period.

If Claude or Codex reports a usage/session limit
mid-turn, Ralph persists the reset deadline, waits for the limit window to
reset (using the provider reset time when available, 15 minutes otherwise),
and resumes the same session and turn. The wait is excluded from run timing.
Restarting Ralph while it is waiting automatically reuses that turn's checks
and continues waiting. Use `--ignore-limit-wait` (or
`RALPH_IGNORE_LIMIT_WAIT=1`) to clear the deadline and retry immediately after
an early reset or account change. For native Codex goals, this also reactivates
the usage-limited goal while preserving its objective, budget and usage.
After provider capacity or transport failures, Ralph also reactivates a blocked native
goal only when its thread and update timestamp match the recorded provider
failure. The receipt survives restarts; unrelated blocked goals remain stopped.
When continuing from a copied provider conversation, set
`RALPH_CONTINUE_THREAD_ID` to the destination session ID for one launch.
Ralph uses that session for the interrupted turn, then returns to the configured
thread policy. An account switch can use this with `--ignore-limit-wait`.
After an interrupted run without a persisted provider wait,
`node ralph.js --continue` resumes
the most recent provider thread for the next turn only (subsequent turns
follow `freshThreadPerTurn` again); for Claude, if that session's loop goal is
still active, Ralph skips re-sending the goal and instead sends a short
continuation nudge with refreshed turn instructions in the appended system
prompt. The CLI path can be overridden with `claudePath` / `RALPH_CLAUDE_PATH`.
Codex `Reconnecting... N/M` notices leave its stream running while the CLI
retries. If the stream ultimately fails, transport errors use Ralph's bounded
transient-error backoff without consuming another turn. Authentication and
configuration errors remain fatal. Credential failures retain the interrupted
turn and goal; after repairing the default Codex login, restart Ralph normally
to resume that same turn, preserving its objective, budget and usage. Codex may
mark a goal blocked on authentication failure: Ralph undoes only a blocked
transition timestamp-matched to its recorded credential failure. Model-declared
blockers, pauses and budget limits remain stopped. Passing checks never accept
the interrupted handoff without returning to the worker. Codex uses its shared
cached login as described in the [official authentication documentation](https://learn.chatgpt.com/docs/auth).
Failed attempts retain their phase for
resumption but stop the viz's live clock; elapsed attempt time is preserved,
excluding downtime before a retry.
Safety stops (such as content, usage, or cyber policy flags and safety
refusals across Codex, Claude, Antigravity CLI, or other providers) are
treated as false positives by default (`"recoverOnSafetyStop": true`, with
`"compilerRecoveryOnSafetyStop"` accepted as an alias). When a provider flags
a turn, Ralph records the failed turn and recovery event, then starts a new
Ralph turn with a fresh provider thread and a normal prompt and goal. If a
required primary test failed before the interrupted turn, Ralph can reuse
that failure for the next handoff when the checkout stayed clean at the
same commit and the target and checks still match. A changed checkout,
passing verification or storage refusal triggers fresh checks. Ralph logs
the reuse and checks the worker's next completed turn normally.
Uncommitted partial edits from the interrupted turn are not auto-committed or
downgraded into a cleanup-only turn, and partial checkpoint progress is
preserved. Set `"recoverOnSafetyStop": false` (or
`RALPH_RECOVER_ON_SAFETY_STOP=0`) to stop on safety flags instead, or set
`"safetyStopRecoveryMax"` / `RALPH_SAFETY_STOP_RECOVERY_MAX` to cap
consecutive safety-stop recoveries before `maxTurns`.
For native Codex loop goals, a final message or `turn.completed` event is not
goal completion. Ralph keeps the same app-server, process namespace and cgroup
alive across native continuations, so background commands and their session
handles survive. After the final native turn, `thread/goal/get` must confirm
completion before host cleanup. If an active goal remains idle for 60 seconds,
Ralph verifies the live thread is idle and nudges it in the same host. These
fallback nudges and unexpected successful host-exit recoveries are bounded by
`RALPH_CODEX_INCOMPLETE_TASK_RETRY_MAX` (default 20). Normal native continuations
are not failed Ralph turns. Blocked, paused, missing or unverifiable goals stop
without advancing. Only Codex completes its native goal; passing checks and a
clean worktree do not override it. Isolation and descendant cleanup still apply
at completion, failure and shutdown. Session-log parsing remains the single
source of tool output and usage. Portable goals and runs with goals disabled
keep their existing `codex exec` and check-driven completion behavior.
When restarting only to pick up changed prompt files, add
`--reuse-last-checks` (or set `RALPH_REUSE_LAST_CHECKS=1`) to reuse the latest
compatible recorded phase check result instead of rerunning the startup checks.
This is intended for same-turn restarts; after that first resumed turn Ralph
runs checks normally again.
When `--continue` matches an interrupted Codex turn, Ralph also preserves its
existing native goal, including objective, budget and usage counters. It fails
closed if that goal cannot be read or is stopped; it never resets it on resume.

To stop a run cleanly at the next turn boundary, create a `stop-after-turn`
file in the run's state directory (e.g.
`touch .ralph/<run-name>/stop-after-turn`). Ralph lets the current turn finish,
verifies it by running the exit-criteria checks and recording the result,
accepts a checkpoint or advances the stage if earned, and then exits before
starting the next provider turn. Restarting later resumes from saved state.
Creating the file while Ralph is stopped and then launching it verifies the
last turn and exits without starting a new one.

Complete counted test reports take precedence over historical stage totals when
their exact target rows reconcile with the summary. Quiet direct-assignment
failure summaries also establish their executed counts when no target rows are
printed, just as quiet success summaries do; excluded regression/debug files
in the directory cannot inflate them. Focused and cumulative summaries do not
establish an individual assignment's denominator. This permits changed suites
and performance profiles to report their actual totals; partial and fail-fast
reports still use historical coverage hints. The checkpoint guard continues to
reject reduced coverage against an unchanged baseline.

To stop automatically after a completed PA, set `"stopAfterStage": "pa7"` in
the run config or `RALPH_STOP_AFTER_STAGE=pa7`. Ralph waits for all phases of
PA7 to pass (including its audit phase, if configured), saves PA8 as the next
target, and exits before starting PA8. Remove the setting to resume. Keeping
it set also prevents a later restart from beginning PA8.
A run that finished its last known stage can also continue when newly discovered
stages or `extraStages` extend the course. Raise or remove `stopAfterStage` and
restart: Ralph selects the next stage after the saved successful target without
replaying its completed audit or editing state.

The first-turn default prompt can be customized with a Markdown sidecar file next
to the config file. For a config named `goals-2026-05-14.config.json`, Ralph
looks for `goals-2026-05-14.default.md`. If it is missing, Ralph falls back to
`templates/default.md`.

Runs can also be split into named phases. Each phase runs configured checks and
can use its own prompt and goal sidecars, for example
`goals-2026-05-14.implement.md`, `goals-2026-05-14.implement-goal.md`,
`goals-2026-05-14.audit.md`, and `goals-2026-05-14.audit-goal.md`.

For highly constrained models, Ralph can run in `slice` driver mode. Slice mode
keeps the normal phase/check system but adds a current test subset alongside the
current PA stage. Prompt and check templates can use `{{testSubset}}`,
`{{testSubsetShell}}`, `{{testSubsetOrFull}}`, `{{testSubsetOrFullShell}}`,
`{{testSubsetStage}}`, `{{testSubsetStageShell}}`, `{{testSubsetLabel}}`,
`{{targetLabel}}`, and `{{targetLabelShell}}`. After the final phase for one
subset passes, Ralph advances to the next configured subset for that stage
before moving to the next PA.

## Usage

```bash
npm install
npm start
```

### Run visualization (`ralph-viz`)

```bash
npm run ralph-viz
```

Then open:

```text
http://127.0.0.1:4173
```

`ralph-viz` reads `.ralph/<run-name>/events/<thread>.jsonl` and shows:

- a run summary
- accumulated cost and runtime charts comparing a selected local run with the
  published run baseline
- turn-level rollup view
- active phase and configured check status when the event log contains
  `ralph.phase-status` or a phase-aware Ralph prompt
- event-level drill-down with full JSON payload
- event-type filtering

The live viewer proxies the published comparison through its local server and
refreshes local comparison accounting once per minute. Override the baseline
artifact with `RALPH_VIZ_PUBLISHED_COMPARISON_URL`; by default it uses the
public `ralph-run-viewer-zippy-960` export.

The comparison charts group time and cost by the PA that started each
provider turn. A later verification check can share a turn number without
changing that assignment. **Upgrade and repair breakdown** separates original
work, release formatting and requalification, and work on reopened PAs.
Each row shows active time, total agent time, tokens including cached input,
the cached portion, and cost. Select a chart point for the same breakdown
on that milestone. The chart totals include each turn once. Ralph's standalone
checks do not add provider time or tokens. Existing run logs are classified
from their phase transitions when the comparison is generated.

Tail views index event byte ranges in `.ralph/<run>/usage-cache` and load
command output and test reports only for the selected turns. Usage and comparison
accounting retain compact metadata instead of full transcripts. The index is
rebuilt from the event log when missing or invalid.
Cached turn totals retain root and subagent model costs even when their cards
are outside the selected tail, so the run usage panel includes historical work.

Build the static viewer with:

```bash
npm run export-viz -- --out /mnt/vizier/ralph-viz-static --through pa40
npm run publish-viz -- --source /mnt/vizier/ralph-viz-static
```

The default export includes the published trusted, Opus, mini, Fable, Luna,
v3opus, v3codex, and v3multi runs. Exports are incremental: unchanged run
artifacts are reused and only changed comparison columns are rebuilt. Pass
`--clean` when a full rebuild is required. If a default run has been archived
locally, the exporter retains its run metadata and comparison column from the
existing output or the published bucket instead of trying to rebuild it.
Select additional runs with repeated `--run` arguments, retaining every existing
published run in that list. Canonical PA40 includes V5/V6 PA35; extending an older
comparison preserves its archived cells and leaves new archived stages unknown.
Run documents include the checkout's `spec.md` alongside config and prompt/goal
sidecars, including the separate documents of hyphenated fork names.

Use `publish-viz` rather than calling `gcloud storage rsync` directly. It
refuses to publish a manifest or comparison that drops an existing run, never
deletes destination-only objects, and uploads the comparison and run catalog
last. It also snapshots the previously published catalogs under the bucket's
`history/` prefix before replacing them. This keeps archived run pages
available even though their source trajectories are no longer local.

Set `"assignmentLayout"` to `"v3"`, `"v4"`, `"v5"` or `"v9"` for the
course's assignment order. V5 also covers the V6–V8 course. V9 inserts
integrated assembly at PA29, moves optimization to PA33/34, inception to PA35
and compiler performance to PA36, then adds PA37 wasm and optional PA38 C.
Its layout recognizes all 38 stages; a student config can stop after required
PA37. Explicit config takes precedence over run-name inference. Existing V2
metadata and historical layouts retain their interpretation.

Comparisons default to named capability groups, with native PA-order views.
Older recognition, namespace and CY86 work stays in a legacy group. Stable
canonical IDs preserve historical comparisons: PA40 is compiler performance;
PA41/42/43 add assembly, wasm and C. V9 static exports default through PA43.
LowIR remains an approximate match across old courses. Every native assignment
contributes once to capability comparisons; changing views preserves its cost
and active/total agent time. V9 completion uses PA37 without requiring PA38.

The release-gated [V9 student scaffold](examples/v9sol/README.md) and
[existing Rust port migration](examples/v9literal/README.md) are separate.
Both check immutable source-release/export provenance before changing anything, and neither
starts a worker. The Rust port requires PA38 compatibility even though it is
optional in the student course.

Hover for native PA contributions, or select a chart point/the milestone
details selector to inspect the original assignments. A combined group stays
partial until all its required assignments complete. “Not separately required”
is distinct from “Not reached”; an interior not-required slot carries the
cumulative line without claiming completion. Capability-order accumulation is
not chronological spending (notably V2 places ABI naming at PA30). Event logs
and exported rows retain native PA numbers, so archived data needs no migration.
The export `--through` cutoff remains in canonical V3 numbering.

Live test progress recognizes direct PA tests and test output redirected to a
log and subsequently displayed by `cat`, `tail`, or summary filters. Log reads
must match a test invocation observed in the same turn/thread; an arbitrary old
log does not count as fresh progress. This works with batched commands and
artifact-directory paths, and the association survives incremental refreshes.

The combined view shows comparison graphs above the active runs and a progress
bar below each run, with a stable run order. Graphs refresh automatically and
default to one assignment beyond the furthest active run. Focused checks appear
separately while the full-suite bar retains its last result; cumulative report
totals do not replace individual assignment totals. Source-file translation runs
show file completion by turn instead of PA cost milestones. PA33 Rust port
progress combines its tests and source responsibilities in the standard bar.

The [V4 Codex scaffold](examples/v4codex/README.md) contains an Astra/xhigh
config and the complete spec-aware prompt/goal family, including PA34
inception checks.
The [V4 Luna scaffold](examples/v4luna/README.md) runs `gpt-6-luna` at `max`
through the native Codex harness and its goal machinery, starting from V4.
The [V4.4 Sol 6.1 scaffold](examples/v4sol61/README.md) uses native Codex
`gpt-6.1-sol` at `high` reasoning effort with hardware-counter performance
evidence. The [V4.4 Svelte scaffold](examples/v4svelte/README.md) uses the same
setup with revised prompts for focused measurements and evidence reuse. Both
include their prompt/goal templates and `spec.md`, with the same acceptance gates.
Their shared [supplemental backend controls](examples/backend-quality/README.md)
include the PA33/PA34 instruction gate, fixtures and qualification tools.
The [V5 Sol scaffold](examples/v5sol/README.md) uses the V5 assignments' own
file audit and PA35 optimization gates, native goals, and scoped performance
measurement with explicit evidence reuse.
The [V6 Opus scaffold](examples/v6opus/README.md) uses Claude Code's native
goals, revised semantic-reuse and generated-code guidance and V6 student
assignments, with course checks through PA35 and a PA35
restructure phase in place of the checkpoint audit.
The [V6 Sol scaffold](examples/v6sol/README.md) matches that setup with native
Codex `gpt-6.1-sol` at high reasoning and the same assignments, spec and checks.
The [V8 Sol scaffold](examples/v8sol/README.md) retains that configuration with
compact-storage, flexible placement and cross-pass optimization guidance. Installation
resolves the assignments `v8` tag rather than substituting an older base.
The [V5 exact Rust port](examples/v5rust/README.md) uses a pinned C++ oracle
and protected differential gates. Its [baseline update guide](examples/v5rust/BASELINE_UPDATES.md)
covers synchronized oracle, fixture, manifest and clone configuration updates.
The [V5 scratch Rust scaffold](examples/v5scratch/README.md) starts from student
assignments with an empty safe Rust workspace, course reference binaries and
student grading. It hides completed solution checkouts and stops after PA33.

Scroll debug logging is off by default. Open the viewer with
`?scrollDebug=1` to log scroll diagnostics to `.ralph/viz-scroll-debug.jsonl`;
use `?scrollDebug=0` to disable it again.

### Forking a run at a PA boundary

Use `fork-run` to start a new run from the latest assignment repo plus the
completed work from an existing run through a PA boundary:

```bash
npm run fork-run -- \
  --source-run arch-2026-05-15 \
  --target-run arch2-2026-05-15 \
  --through pa8 \
  --remote git@github.com:vishvananda/cppgm-run-arch2.git
```

The script clones `/home/vishvananda/cppgm-assignments`, cherry-picks source run
commits through the requested PA commit, runs the rendered primary check command
such as `make test-report-through-pa8`, writes `<target-run>.config.json`,
copies prompt/goal sidecars if needed, seeds
`.ralph/<target-run>-<model>-<reasoning>/state.json` so Ralph starts on the next
PA, and pushes when a remote is supplied.

If the PA boundary cannot be inferred from commit subjects, pass an exact commit
with `--through-ref <commit>`.

Default config lives in `ralph.config.json`.
Environment variables still override file settings.

The default `codex` provider expects a working Codex CLI environment. In practice
that means:

- `codex` is on `PATH`
- an API key is already configured for Codex, such as `OPENAI_API_KEY` or
  `CODEX_API_KEY`

### Unreal Agent with Codex

Set `"provider": "unreal"` to drive `unreal-agent-runner` with its
`openai-codex` LLM provider. Build the runner from Unreal Agent's `main` with
Go 1.27+ (`make build` in the Unreal Agent repository), then set `unrealPath`
to its `bin/unreal-agent-runner` if it is not on `PATH`. For a small trial:

```json
{
  "provider": "unreal",
  "model": "gpt-5.6-luna",
  "unrealPath": "/path/to/unreal-agent/bin/unreal-agent-runner",
  "maxTurns": 2
}
```

The second loop iteration lets Ralph recheck work completed in the first turn.
Unreal Agent reads an existing ChatGPT Codex login from `CODEX_HOME/auth.json`
(or `OPENAI_CODEX_AUTH_FILE`); it does not refresh expired credentials.

Ralph passes each prompt, model, reasoning effort, and a stable session ID to
the runner. Unreal's session files and logs live under `unrealStateDir`, which
defaults to `<stateBaseDir>/unreal-provider/<run-name>`. Ralph translates the
runner's JSONL responses, token usage, and completed command results into its
event log. During an active turn, the viewer and static exporter also read
Unreal's session file for completed command output, readable reasoning
summaries, and current token usage. Raw reasoning payloads are not displayed.
To make a static export,
run `npm run export-viz -- --run <run-name> --ralph-dir <stateBaseDir>
--work-dir <baseDir> --out <output-dir> --no-compare --no-published-base`.
The loop goal is included in the prompt, while Ralph's checks and clean-worktree
gate determine when the run advances. This provider does not use Codex app-server
goals.

### Antigravity CLI provider

Set `"provider": "agy"` to use an installed, authenticated Antigravity CLI.
Ralph uses `agy` from `PATH` by default. Set `agyPath` or `RALPH_AGY_PATH`
to use a specific installation. Existing Gemini CLI setups can use their
Ralph worktree, phase, and check settings with this provider. Conversation IDs
come from `agy`, so start a new thread when switching providers.

```json
{
  "provider": "agy",
  "model": "gemini-4-neon",
  "reasoningEffort": "high"
}
```

`agy models` lists the model IDs available to your account, including Gemini 4
Neon, Carbon, Argon, and Hydrogen where offered. An explicit effort suffix such
as `gemini-4-neon-xhigh` supplies the effort for that model. Ralph resumes saved
conversations and renders goal and tool activity in the same timeline as its
other providers. `loopGoalsEnabled: false` sends ordinary prompts.

On Node.js 22 with SQLite support, the viewer and static exporter load
numbered reads and edit diffs from the local Antigravity conversations.
Older runs can show these details while their conversation files are available.

The dashboard and PA cost comparison use the CLI's per-turn fresh input,
cached input, and output tokens. Output already includes thinking. Dollar
figures are [standard global API list-price estimates](https://cloud.google.com/model-garden/pricing)
before credits or subscription allowances. The CLI does not provide invoice
totals or per-model pricing splits for Orchestrator.

Ralph's default `sandboxMode: "danger-full-access"` and
`approvalPolicy: "never"` select unattended tool approval. A restricted
sandbox mode requests the CLI's terminal sandbox. Headless turns rely on the
CLI's permission rules and cannot prompt for approvals.

### Antigravity SDK provider

Set `provider` to `antigravity` to run turns through the Google Antigravity SDK
bridge in `scripts/antigravity-turn.py`:

```json
{
  "provider": "antigravity",
  "model": "gemini-3.5-flash",
  "antigravityPython": "/path/to/python",
  "antigravitySdkPath": "/home/vishvananda/antigravity-research/pypi/wheel-unpacked",
  "antigravityHarnessPath": "/home/vishvananda/antigravity-research/pypi/wheel-unpacked/google/antigravity/bin/localharness",
  "antigravityRequestDelayMs": 65000
}
```

The configured Python environment must be able to import `google-antigravity`
and its dependencies, and `GEMINI_API_KEY` must be set for real SDK runs. The
bridge accepts `RALPH_ANTIGRAVITY_MOCK_RESPONSE=...` for local plumbing tests
without SDK dependencies or auth.

### RustGM V1 runs

`scripts/configure-rustgm-v1.py` installs the V1 Sol, Neon and Opus
profiles and their phase templates beside existing student checkouts. Each
checkout starts from the same pinned `rustgm-assignments` export. Commit the
current `examples/rustgm-v1/AGENTS.md` and `spec.md` on top of that export as
one shared scaffold commit. Pass the two full commit hashes as
`--assignments-revision` and `--scaffold-revision`. The generated profiles
expect `v1sol`, `v1neon` and `v1opus` under the work directory and separate
200 GiB mounts under `private/rustgm-<name>`.

Use an export with PA1–45, pinned backend and reference locks, and the
schema 1 verification driver. Run `make setup-backend setup-rust-src
setup-reference` and `make test-upstream` in each checkout. The protected-path
audit allows student source, Cargo metadata, stage notes, personal fixtures
and edits to existing reference sidecars. Document each correction with a
reduction, applicable rule, pinned revision and validation. The same check
requires Rust 1.98.0 rustfmt with 2024 style before applying
[RustGM source size limits](examples/rustgm-v1/spec.md). It enumerates the
same `src/**/*.rs` files as the size audit, including unreferenced modules.
The adapter supplies [the formatting configuration](examples/rustgm-v1/rustfmt.toml)
and leaves fixtures outside `src/` alone. In the checkout, run
`python3 /path/to/cppgm-ralph/scripts/rustgm-check.py fmt` to format or
add `--check` for a read-only check. The phase checks never reformat files.
For an existing installation run `python3 scripts/rustgm-check.py setup-audit`
from the Ralph repository if the audit environment is missing.

#### Verification and repairs

Every RustGM turn includes the free space on the checkout filesystem and
the minimum required by the installed grader. Run `python3 scripts/storage.py
check` from the student checkout before large builds and before handoff.
Keep enough additional space for the next verification. The adapter's
`storage` command reports both numbers in GiB, including any configured
override of the local 40 GiB default.

Before a ladder that includes guarded gates, Ralph checks the reserve.
If a guard refuses to run, including midway through verification, the
adapter returns exit 75 with the blocked gate and disk figures. Ralph
asks the worker to reclaim its own obsolete build outputs, then reruns
the checks for the same phase and assignment. The refusal contributes
no case count and preserves the progress baseline, pending checkpoint
and verification target. A missing receipt alone remains a failed check.

Run `python3 /path/to/cppgm-ralph/scripts/rustgm-check.py COMMAND paN` from
the checkout. The adapter builds the seed once before dispatching to the
export's driver. It reads fresh JSON reports and uses the published gate
lists and case counts. The pre-PA38 adapter remains available for runs
still using the older release.

For PA37 and PA45, a stage 1 ladder failure is reported under the assignment
that built the self-hosted compiler. The log identifies the nested check,
its failing cases when available, and the evidence directory. The entire
self-hosting gate counts as one result even if several cases failed.

| Command | Coverage |
| --- | --- |
| `prior` | Earlier full suites through a PA37 target. For PA38 and later, only earlier text suites run on each implementation or checkpoint turn. |
| `progress` | Current ordinary suite, including its required native and hosted checks. PA37 runs full inception. PA45 defers final self-hosting. |
| `stage` | Full acceptance of this one PA. |
| `through` | Full acceptance through the target, stopping at the first failing PA. |
| `scan` | Diagnostic sweep through the target that continues past failing suites. |

Ralph checks prior work, current progress and protected files during
implementation and every third accepted checkpoint review. The audit
reviews the implementation and runs focused validation. Ralph checks the
file audit and enters `verify` for exhaustive acceptance on the final
compiler. A clean passing verification advances without an extra provider
turn. A failure at an earlier PA redirects implementation to that PA.
Ralph saves both the `pendingVerification` target and the pre-repair
`repairBase` commit across turns and restarts. While verification is pending,
the audit phase's `repairPhase` selects `repairAudit`. Its prompt and graded
goal cover the repair diff, the failed contract and demonstrated regressions
in behavior or required output. The reviewer preserves exact IDs and ordering
where the handout, graded mode or a consumer requires them. Recording
incidental numbering differences and unrelated pre-existing gaps is sufficient.
Only changes to reference sidecars require correction evidence under `spec.md`.
The same file audit still applies. Each completed repair triggers fresh
verification through the saved target, skipping provider turns on unaffected
PAs. A failure at the target itself goes to the verification worker.
First-time assignments retain the full audit.

The PA37 and PA45 gates use the exported LowIR compatibility path at
`-O3`. Ralph requires the matching compiler digest, complete ladder,
comparison of native artifacts and negative controls. Reuse is owned by
the pinned driver. The ordinary PA45 suite cannot substitute for final
self-hosting. Runtime coverage reports distinguish executed and compile-only
fixtures. Ralph keeps its bounded evidence under `obj/ralph-verification`.

#### Updating a stopped run

1. Stop at a verified turn boundary. Save the checkout tip. Merge the new
   shared scaffold commit, including its pinned export parent. Resolve
   reference edits against the new oracles, preserve student work and
   commit the integration. Refresh the locked inputs as above.
2. From the Ralph repository, dry-run the upgrade using the full SHAs.

   ```bash
   python3 scripts/configure-rustgm-v1.py --upgrade v1sol \
     --assignments-revision "$assignments_revision" --scaffold-revision "$scaffold_revision"
   ```

3. Repeat with `--apply` to install. The command checks the pins and
   checks protected paths against the scaffold tree. It
   keeps the tree under `refs/ralph/audit-base/<assignments SHA>`, updates
   `checks.fileAudit.command` and the release pins together, and backs up
   the prior config, templates and state in the run's
   `release-backups/<assignments SHA>`. It preserves provider and resource
   settings, turn counts and event logs. The new baseline discards stale
   checkpoints. A one-time `format` phase requires formatting and size
   compliance before rechecking the last completed PA. It costs no provider
   turn when the checks already pass.
4. Start the existing config normally with fresh checks. Do not reuse the
   last check record or resume an old provider goal across releases.
   Verify the new audit tree in the first log. Repeat per worker.

Use `assignmentLayout: "rustgm"` for the 45-stage view. Canonical PA44–80
retain their old IDs. New RustGM stages extend the static export range
through `--through pa88`.

### Example CPPGM run config

The repo includes an example of the current CPPGM assignment-run setup:

- `examples/cppgm-run.config.json`
- `examples/cppgm-run.default.md`

Copy those files next to each other, adjust `workdir`, `baseDir`,
`stateBaseDir`, and `name`, then run:

```bash
RALPH_CONFIG=/path/to/cppgm-run.config.json npm run ralph
```

## Config

- `model`
  Default: `gpt-5.3-codex` for `codex`, `gemini-4-neon` for `agy`,
  `gemini-3.5-flash` for `antigravity`, and `claude-fable-5` for `claude`.
- `provider`
  Default: `codex`. Supported values: `codex`, `unreal`, `strands`, `agy`,
  `antigravity`, and `claude`.
- `reasoningEffort`
  Default: `high`
- `name`
  Default: `cppgm`
- `baseDir`
  Default: `/work`
- `stateBaseDir`
  Default: `.ralph`
- `testCommand`
  Default: `make test`. Backward-compatible shorthand for a single primary
  `tests` check. If the command contains `paX` or `{{testStage}}`, Ralph
  substitutes the active assignment stage, for example
  `make test-report-through-paX` becomes `make test-report-through-pa4`.
- `checks`
  Optional object or array of named checks. Each check has `command`, optional
  `required` (default `true`), optional `primary`, optional `kind`, optional
  `dependsOn`, optional `targetStage`, optional `onlyStages`, and optional
  `excludeStages`. If omitted, Ralph synthesizes a primary required `tests`
  check from `testCommand`. All required checks in the active phase must pass
  before the phase can complete. `dependsOn` names checks that must pass earlier
  in the same phase before this check runs; a skipped required check still keeps
  the phase from completing. `targetStage` binds a non-template command to a PA
  for state, prompts, visualization, and advancement to the next stage after the
  final phase passes. `onlyStages` and `excludeStages` make a
  check apply only to selected PA stages.
- `phases`
  Optional ordered array of phase definitions. Each phase has `name`, optional
  `checks` (defaults to all checks), optional `promptTemplate` (defaults to the
  phase name), optional `goalTemplate` (defaults to `<phase>-goal`), optional
  `promptTemplates` and `goalTemplates` maps keyed by PA stage, and optional
  `runWhenChecksPass`. A phase can also set `agent` to a provider profile such
  as `{ "provider": "codex", "model": "gpt-5.6-luna",
  "reasoningEffort": "max" }`; omitted fields inherit the run defaults (a
  provider change without a model uses that provider's default model). Ralph
  always starts a fresh provider thread when the resolved phase profile changes,
  even when `freshThreadPerTurn` is false. If phases are omitted, Ralph uses one
  `default` phase that matches the old behavior. A phase with
  `runWhenChecksPass: true` sends the agent one turn even when checks already
  pass, which is useful for planning, audit, and cleanup phases.
  `checkpointOnRequiredChecks` can accept a partial checkpoint when required
  checks pass but the primary check is still incomplete. Set `checkpointPhase`
  to send that checkpoint through a named audit/review phase first;
  `checkpointPhases`, a map keyed by PA stage, names another phase for selected
  stages (a PA35 restructure phase instead of the checkpoint audit). A
  `checkpointPhaseEvery` value greater than one makes that review sparse: Ralph
  persists accepted checkpoints for the current phase/stage/subset and enters
  the review phase only after that many checkpoints. Its default is `1`, which
  preserves the original review-after-every-checkpoint behavior. A
  checkpoint phase can set `checkpointOnly: true` so normal phase advancement
  skips it, and `returnPhaseOnIncompletePrimary` to return to implementation
  after the checkpoint audit unless the primary check has become complete.
  In slice mode, `runOnLastSubsetOnly: true` skips a phase until the final
  subset for the active PA.
- `driverMode`
  Default: `standard`. Set to `slice` for small-model runs that should work one
  configured test subset at a time.
- `testSubsets`
  Optional array or object used only by `slice` mode. An array applies to every
  stage. An object can define `default` and/or per-stage arrays such as
  `"pa22": ["tests/general/100-*.t", "tests/spec/100-*.t"]`.
- `autoTestSubsets`, `autoTestSubsetThreshold`, `autoTestSubsetMaxFiles`
  Optional slice-mode auto-discovery. When enabled, stages with more than the
  threshold number of `.t` files are split into `tests/<prefix>-*.t` or
  `tests/<dir>/<prefix>-*.t` groups; symlinked course tests are kept as one
  `course/paN/*.t` slice. Set `autoTestSubsetMaxFiles` to split small groups
  into exact-file slices, such as `tests/200-basic-floating.t`, while leaving
  larger groups as prefix globs.
- `extraStages`
  Optional list of PA stages to include even if the assignment Makefile marks
  them experimental. This is useful for PA39-style runs where the normal
  `test-report-through-paX` ladder stops at the last non-experimental PA and
  the final stage uses custom checks.
- `initialStage`, `initialSubset`
  Optional starting target for a new run, useful for slice experiments that
  should begin at a later PA such as `pa22`.
- `maxTurns`
  Default: `1000`
- `webSearchEnabled`
  Default: `false`
- `codexPath`
  Default: `codex`
- `unrealPath`
  Default: `unreal-agent-runner`.
- `unrealStateDir`
  Default: `<stateBaseDir>/unreal-provider/<run-name>`.
- `codexHome`
  Optional Codex state directory. Overrides an ambient `CODEX_HOME` for Codex
  child processes and Ralph's session tracking; the directory must exist.
- `claudePath`
  Default: `claude`
- `claudeCompactOnIncompleteGoal`
  Defaults to `true`. Set to `false` to let Claude continue after repeated
  Stop hook rejections without Ralph requesting compaction.
- `claudeGoalCompactionWindowMs`
  Defaults to `600000` (10 minutes). Two rejected responses within this
  interval trigger a compaction when enabled. Use a positive integer.
- `antigravityPython`
  Default: `python3`
- `antigravityScriptPath`
  Default: `scripts/antigravity-turn.py`
- `antigravitySdkPath`
  Optional path prepended to `PYTHONPATH`, useful for an unpacked
  `google-antigravity` wheel.
- `antigravityHarnessPath`
  Optional path passed as `ANTIGRAVITY_HARNESS_PATH`.
- `antigravitySaveDir`
  Default: `<stateDir>/antigravity-save`
- `antigravityAppDataDir`
  Default: `<stateDir>/antigravity-app-data`
- `antigravitySkillsPaths`
  Optional array or colon-delimited list of Antigravity skills paths.
- `antigravityAllowAll`
  Default: `true`. Allows autonomous Antigravity tool use, including shell
  commands, inside the configured workspaces.
- `antigravityStructuredFinish`
  Default: `true`. Enables a structured Ralph turn report finish schema.
- `antigravityRequestDelayMs`
  Default: `0`. Sleeps before the initial Antigravity request and after each
  Antigravity tool call, useful for conservative free-tier quota tests.
- `loopGoalsEnabled`
  Default: `true`. Uses native goals for `codex` and `claude`, and portable
  Ralph goals for `antigravity`.
- `goalTokenBudget`
  Default: `null`
- `workdir`
  Optional explicit checkout directory. `RALPH_WORKDIR` still takes precedence.
- `useExistingWorkdir`
  Default: `false`. Set to `true` when `workdir` already exists and Ralph should
  use it instead of cloning a fresh checkout.
- `sessionIsolation`
  Default: `false`. Set to `true` or an object such as
  `{"enabled": true, "backend": "bwrap", "readOnlyRoot": true,
  "privateTmp": true}` to wrap only the provider child process and its
  descendants in Bubblewrap. Ralph's own checks and git operations stay outside
  the namespace. With the default object, the host root is mounted read-only,
  `/tmp` and `/var/tmp` are private, `/proc` is scoped to the child PID
  namespace, and the run checkout, Ralph state, configured additional
  directories, provider state/cache directories, and user cache are writable.
  This requires `bwrap` on `PATH`.
  For persistent, restricted scratch storage, see **Private write storage** below.
- `resourceLimits`
  Default: enabled with the `systemd-run` backend, `memoryMax: "64G"`,
  `memorySwapMax: "0"`, `oomGroup: false`, and `cleanupTimeoutSec: 2`.
  Optional `cpuQuota: "200%"` caps aggregate CPU time at two CPUs across all
  descendants of each provider/check scope; the default has no CPU quota.
  Each limited provider or check process runs in a uniquely named transient
  user scope. Ralph explicitly stops that scope when the direct runner exits,
  so detached or session-leader descendants cannot outlive the attempt. Scope
  shutdown sends `SIGTERM` to the complete cgroup and escalates to `SIGKILL`
  after `cleanupTimeoutSec`. This requires `systemd-run`, `systemctl`, and a
  reachable user systemd bus; otherwise Ralph logs that it is running
  unbounded.

Ralph builds a per-run name as `<name>-<model>-<reasoningEffort>`. That value is
used for the git branch, checkout directory under `baseDir`, and state directory
under `stateBaseDir`.

### Private write storage

An opt-in private write root puts the checkout, verification artifacts, caches,
`/tmp`, `/var/tmp`, and `/dev/shm` on the same backing filesystem. Provider
processes **and Ralph verification checks** use these bindings; native goal
continuations keep using the same storage. Scratch persists across turns and
restarts, so the agent can inspect or remove its earlier artifacts.

```json
{
  "workdir": "/mnt/ralph-v4codex/checkout",
  "stateBaseDir": "/home/vishvananda/work/.ralph",
  "sessionIsolation": {
    "enabled": true,
    "readOnlyRoot": true,
    "privateTmp": true,
    "privateWriteDir": "/mnt/ralph-v4codex",
    "privateWriteMaxBytes": 10737418240
  }
}
```

The root must already exist, be owned by the runner with mode `0700`, and be a
canonical path (not a symlink). The checkout and any `additionalDirectories`
must resolve beneath it. An existing checkout path may be a symlink into the
root. Ralph creates `tmp`, `var-tmp`, `shm`, `cache`, and `artifacts` directories
there; it never moves or deletes existing data. `TMPDIR`, `TMP`, and `TEMP`
point to private `/tmp`, `XDG_CACHE_HOME` to the private cache, and
`RALPH_WRITE_DIR` / `RALPH_ARTIFACT_DIR` expose the root / artifact directory.
The normal `~/.cache` path also maps to that private cache.
The turn prompt describes the bounded storage environment only when this mode is enabled.

`privateWriteMaxBytes` is a **capacity guard, not a directory quota**. Provision
a dedicated bounded filesystem first—for example, a preallocated 10 GiB ext4
loop volume mounted at the root. Ralph refuses to start or spawn another
isolated host/check if the mount is missing, its reported total capacity
exceeds the guard, or it contains nested mounts. It never falls back to the
unbounded host directory. Omit the guard to use an ordinary private directory
without a size limit. This feature does not provision/mount a filesystem or
reserve disk space automatically. A preallocated volume is preferable to a
sparse image, which can still fail when the host filesystem fills up.

When full, writes fail with `ENOSPC`; the process is not killed and can delete
disposable scratch to continue. Filesystem metadata and the checkout share the
budget, so usable scratch is less than 10 GiB. Before migrating a stopped run,
archive disposable verification data until its checkout and retained scratch
fit, then copy them onto the prepared volume and update the workdir (or its
symlink). Keep Ralph state/logs **outside** the root. Do not migrate a live run.

Unlike legacy isolation, private-write mode does not expose Ralph state or all
provider homes as writable. Ralph state stays readable but read-only to the
child. Only the **active provider's** session/auth storage remains writable
outside the budget: `CODEX_HOME` (default `~/.codex`), or `CLAUDE_CONFIG_DIR`
(default `~/.claude`) plus `~/.claude.json`. Verification checks get no such
exception. Session trajectories, databases, and Ralph's own logs therefore
still need separate disk accounting; this is not a hard limit on every byte
the run produces, nor a security boundary against hostile code using host
services. Antigravity's save/app-data directories default inside the private
root in this mode (explicit overrides must also be inside it); its portable
goal-progress file goes there too.

Ralph's own git/setup operations remain outside Bubblewrap, with their temp
and cache environment redirected to the private root. Existing configurations
without `privateWriteDir` retain their previous isolation behavior.

## Environment overrides

- `RALPH_CONFIG`
  Default: `ralph.config.json`
- `RALPH_BASE_DIR`
  Override `baseDir`
- `RALPH_NAME`
  Override `name`
- `RALPH_WORKDIR`
  Override the full checkout directory directly
- `RALPH_TEST_COMMAND`
  Override `testCommand`
- `RALPH_MAX_TURNS`
  Override `maxTurns`
- `RALPH_STATE_BASE_DIR`
  Override `stateBaseDir`
- `RALPH_STATE_DIR`
  Override the full state directory directly
- `RALPH_THREAD_ID`
  Optional explicit thread id override
- `RALPH_MODEL`
  Override `model`
- `RALPH_PROVIDER`
  Override `provider`
- `RALPH_UNREAL_PATH`, `RALPH_UNREAL_STATE_DIR`
  Override the Unreal runner executable and its session/log directory.
- `RALPH_CODEX_HOME`
  Override `codexHome`
- `RALPH_REASONING_EFFORT`
  Override `reasoningEffort`: `minimal`, `low`, `medium`, `high`, `xhigh`
- `RALPH_SANDBOX_MODE`
  Override `sandboxMode`
- `RALPH_APPROVAL_POLICY`
  Override `approvalPolicy`
- `RALPH_NETWORK_ACCESS`
  Override `networkAccessEnabled`
- `RALPH_WEB_SEARCH_ENABLED`
  Override `webSearchEnabled`
- `RALPH_ADDITIONAL_DIRECTORIES`
  Optional colon-delimited list passed through to the thread options
- `RALPH_CODEX_PATH`
  Override the Codex executable used by both app-server goal setup and the SDK
- `RALPH_CLAUDE_PATH`
  Override the Claude executable
- `RALPH_CLAUDE_COMPACT_ON_INCOMPLETE_GOAL`
  Set to `0`, `false`, `no`, or `off` to disable same-turn compaction after
  repeated Claude Stop hook rejections
- `RALPH_CLAUDE_GOAL_COMPACTION_WINDOW_MS`
  Override the interval for a pair of rejections in milliseconds
- `RALPH_IGNORE_LIMIT_WAIT`
  Set to `1`/`true` to clear a persisted Claude or Codex usage-limit deadline
  and retry the interrupted turn immediately. Equivalent to
  `--ignore-limit-wait`.
- `RALPH_CODEX_LIMIT_RETRY_MAX`
  Maximum Codex usage-limit resume attempts in one process (default `20`)
- `RALPH_CODEX_LIMIT_RESET_BUFFER_MS`
  Safety buffer added after Codex's reported reset time (default `90000`)
- `RALPH_CODEX_LIMIT_MAX_WAIT_MS`
  Maximum single Codex usage-limit wait (default `691200000`, eight days)
- `RALPH_CODEX_LIMIT_FALLBACK_WAIT_MS`
  Codex wait when no reset time can be parsed (default `900000`)
- `RALPH_ANTIGRAVITY_PYTHON`
  Override `antigravityPython`
- `RALPH_ANTIGRAVITY_SCRIPT_PATH`
  Override `antigravityScriptPath`
- `RALPH_ANTIGRAVITY_SDK_PATH`
  Override `antigravitySdkPath`
- `RALPH_ANTIGRAVITY_HARNESS_PATH`
  Override `antigravityHarnessPath`
- `RALPH_ANTIGRAVITY_SAVE_DIR`
  Override `antigravitySaveDir`
- `RALPH_ANTIGRAVITY_APP_DATA_DIR`
  Override `antigravityAppDataDir`
- `RALPH_ANTIGRAVITY_SKILLS_PATHS`
  Override `antigravitySkillsPaths`
- `RALPH_ANTIGRAVITY_ALLOW_ALL`
  Override `antigravityAllowAll`
- `RALPH_ANTIGRAVITY_STRUCTURED_FINISH`
  Override `antigravityStructuredFinish`
- `RALPH_ANTIGRAVITY_MOCK_RESPONSE`
  Bypass the SDK and emit a mock Antigravity turn response for smoke tests
- `RALPH_ANTIGRAVITY_REQUEST_DELAY_MS`
  Override `antigravityRequestDelayMs`
- `RALPH_LOOP_GOALS`
  Set to `0`, `false`, `no`, or `off` to disable per-loop goals
- `RALPH_GOAL_TOKEN_BUDGET`
  Optional positive token budget for each loop goal
- `RALPH_USE_EXISTING_WORKDIR`
  Set to `1`/`true` to use an existing configured workdir on a fresh state
- `RALPH_SESSION_ISOLATION`
  Set to `1`/`true` to enable provider child-process isolation
- `RALPH_SESSION_ISOLATION_BACKEND`
  Override `sessionIsolation.backend`; currently only `bwrap`
- `RALPH_SESSION_ISOLATION_READ_ONLY_ROOT`
  Override `sessionIsolation.readOnlyRoot`
- `RALPH_SESSION_ISOLATION_PRIVATE_TMP`
  Override `sessionIsolation.privateTmp`
- `RALPH_SESSION_ISOLATION_PRIVATE_WRITE_DIR`
  Absolute persistent private write root; requires enabled, read-only-root,
  private-tmp isolation on Linux
- `RALPH_SESSION_ISOLATION_PRIVATE_WRITE_MAX_BYTES`
  Positive integer capacity guard for an already-mounted private write filesystem
- `RALPH_SESSION_ISOLATION_BWRAP_PATH`
  Override the Bubblewrap executable path
- `RALPH_RESOURCE_LIMITS`
  Set to `0`/`false` to disable transient systemd scopes and memory limits
- `RALPH_RESOURCE_LIMITS_MEMORY_MAX`
  Override the aggregate memory limit for a provider/check scope
- `RALPH_RESOURCE_LIMITS_CLEANUP_TIMEOUT_SEC`
  Seconds to allow scope descendants to exit after `SIGTERM` before systemd
  sends `SIGKILL` (default `2`)
- `RALPH_SIGTERM_RECOVERY_MAX`
  Maximum same-turn recovery attempts after an unexpected provider `SIGTERM`
  or exit `143` (default `3`). Signals received by Ralph itself still stop the
  loop normally. Set to `0` to disable recovery.
- `RALPH_RECOVER_ON_SAFETY_STOP`
  Override `recoverOnSafetyStop` (default `true`). Set to `0`, `false`, `no`,
  or `off` to stop the run instead of starting a new turn on safety stops.
- `RALPH_SAFETY_STOP_RECOVERY_MAX`
  Optional cap on consecutive safety-stop recoveries before halting (default
  unset, bounded by `maxTurns`). Set to `0` to stop on the first safety stop.

## Default Prompt

The default prompt sidecar is plain Markdown with `{{variable}}` placeholders.
Common variables:

- `{{runName}}`
- `{{turnNumber}}`
- `{{testCommand}}`
  Legacy alias for the rendered primary check command.
- `{{testCommandTemplate}}`
  The raw primary check command template, such as `make test-report-through-paX`.
- `{{testStage}}`
  The active stage used to render a stage-aware test command.
- `{{stageNumber}}`
  The numeric part of `{{testStage}}`, for example `17`.
- `{{phaseName}}`
  The active phase name.
- `{{primaryCheckCommand}}`
  The rendered primary check command.
- `{{phaseChecks}}`
  Markdown list of checks configured for the current phase.
- `{{checkResults}}`
  Latest status for all phase checks, including log paths for failing checks.
- `{{testStatusSummary}}`
- `{{stageBreakdown}}`
- `{{lastTestLogPath}}`
- `{{failingStage}}`
- `{{passingThrough}}`
- `{{firstFailureLine}}`

Per-loop goals are generated deterministically unless the active phase has a
goal sidecar. When a check command contains `paX` or `{{testStage}}`, Ralph
renders that template with the active stage and uses the rendered checks in the
goal, prompt, and Ralph's own verification run. The goal requires all required
phase checks to pass before returning, plus cohesive progress commits and a
clean worktree. The generated goal also treats the accompanying prompt as
mandatory completion criteria, so requested planning, review, cleanup,
documentation, or retrospective work must be completed rather than deferred once
the check gate passes.

For CPPGM runs, prompt and goal templates should treat file-size, file-audit,
and architecture requirements as substantive design constraints, not as text to
route around. If an agent discovers a pre-existing audit violation or a blind
spot such as hidden include fragments, macro-mediated includes, unchecked
extensions, or weakened check commands, the current phase should require fixing
that issue rather than deferring it because the visible checks pass.

The internal `ralph:current-stage-progress` check accepts an optional source
check name and `mode=improve` or `mode=preserve`. `improve` requires the current
PA failure count to decrease from the turn-start baseline without reducing the
number of tests, unless the PA fully passes at the same or greater coverage.
Adding passing tests while retaining every existing failure does not count as
implementation progress. `preserve` is useful for checkpoint audit phases and
requires the failure count not to increase, again without reducing coverage.
Fail-fast results with an unrun tail cannot satisfy either gate.

Example two-phase setup:

```json
{
  "testCommand": "make test-report-through-paX",
  "checks": {
    "tests": {
      "command": "make test-report-through-{{testStage}}",
      "primary": true,
      "required": true,
      "kind": "test"
    },
    "fileAudit": {
      "command": "make file-audit-through-{{testStage}}",
      "required": true
    }
  },
  "phases": [
    {
      "name": "implement",
      "promptTemplate": "implement",
      "goalTemplate": "implement-goal",
      "checks": ["tests", "fileAudit"]
    },
    {
      "name": "audit",
      "promptTemplate": "audit",
      "goalTemplate": "audit-goal",
      "runWhenChecksPass": true,
      "checks": ["tests", "fileAudit"]
    }
  ]
}
```

The repo includes two CPPGM audit helpers. `scripts/cppgm_file_audit.pl` is the
current richer audit used by phase runs; copy it into the assignment worktree
when the run config invokes `perl scripts/cppgm_file_audit.pl`:

```json
"fileAudit": {
  "command": "perl scripts/cppgm_file_audit.pl --stage {{testStage}} --paths dev",
  "required": true
}
```

`scripts/cppgm-file-audit.js` is a smaller legacy file-size-only helper that can
also be referenced directly from the Ralph repo:

```json
"fileAudit": {
  "command": "node /home/vishvananda/cppgm-ralph/scripts/cppgm-file-audit.js --stage {{testStage}} --paths dev --max-file-lines 1500",
  "required": true
}
```

## State files

- `.ralph/<run-name>/state.json`
  Saved thread metadata, including the current event log path
- `.ralph/<run-name>/last-test.log`
  Full output from the most recent primary check command
- `.ralph/<run-name>/checks/last-<check>.log`
  Full output from the most recent run of each configured check
- `.ralph/<run-name>/events/<thread-id>.jsonl`
  Append-only stream of Ralph prompt events plus all Codex SDK events for that thread
