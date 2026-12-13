---
name: mission-execute
description: "Use when you have a mission tracked in mx with [action] tasks to implement, or when the user says execute/implement the plan/mission. Verify and close each deliverable in mx. With /mission-goal active, work through integration and verification without review pauses."
---

# Mission Execute

Execute a mission in mx task-by-task. The mission's `[action]` children ARE the
plan; `mx ready` is the next task; closing a child ticks it off. This replaces the
old executing-plans / subagent-driven-development flow (no markdown checklist).

Load `~/Missions.md` conventions before recording. Use `mx` directly.

**Announce at start:** "Using mission-execute to implement `<epic-id>`."

## When the current context says "Mission goal active"

The user has authorized end-to-end delivery of that mission. This mode replaces
the interactive pauses, approval requests and stop rules below.

- Resolve open questions from the user's requirements, mx decisions, code and
  tests. Choose a safe default for unspecified details and record the reason.
- Review each change, fix issues and take the next task immediately. Never ask
  whether to proceed or wait for routine review.
- Complete the requested integration, installation or activation and verify
  the result in use. For local-only repos, integrate the reviewed changes without
  another cutover prompt. Preserve unrelated work and explicit user limits.
- If a step fails, diagnose it, try alternatives and work on independent steps.
  Retry external dependencies without parking the epic. Do not invent access,
  skip checks or claim success without evidence.
- Record the final evidence and snapshot directly in mx instead of invoking
  `/land`. Close every delivered child, then the epic. A handover resumes this
  same work.

Without Pi, replace `/land` with the protocol checklist and save the snapshot with `mx note <epic-id>`.

## Step 1: Load and review the mission

```bash
mx show <epic-id>            # goal + design summary (the note)
mx children <epic-id>        # decisions (history) + open [action] tasks (the plan)
mx ready --json | jq -r '.[] | select(.id|startswith("<epic-id>")) | "\(.id)  \(.title)"'
```
- Read the design and every open `[action]` description critically. Raise any
  questions with the user before starting only in interactive mode.
- An open `[question]` child means the route isn't clear yet. Go back to
  `mission-wayfinder` and resolve it (or rule it out of scope) first.
- **Isolate the workspace.** Never start implementation on `main`/`master`. Ensure
  a feature branch (or git worktree) exists first:
  ```bash
  git checkout main && git pull            # or master
  git checkout -b feature/<short-name>
  ```

## Step 2: Execute each task

Work in dependency order — `mx ready` surfaces only unblocked tasks. For each:

1. **Claim it:** `mx update <task-id> --status in_progress` (or `--claim`).
2. **Follow the steps in the task description exactly** — they're bite-sized
   (write failing test → run it fails → implement minimal → run it passes →
   commit). Don't skip verifications. Don't bundle "while I'm here" changes.
3. **Verify the deliverable** — tests pass, nothing else broke.
4. **Close it:** `mx close <task-id>`. Record anything discovered mid-task as a
   closed `[finding]` child; new out-of-scope work as a new `[action]` (chained
   with `mx dep add` if it blocks later tasks) or a separate epic.
5. **Review checkpoint.** Review the result. Pause for user review only in
   interactive mode. Re-run `mx ready` to get the next task.

Progress is visible at any time: `mx children <epic-id>` (closed = done, open =
left).

## Step 3: Finish the branch

After all `[action]` tasks are closed and verified:
1. **Full verification** — run the whole test suite / linters; confirm green.
   Evidence before claiming done.
2. **Integrate as requested.** In interactive mode, present options to the user. For repos with a remote, push
   the feature branch and provide a compare URL for the user's PR. Never push
   to main/master. For local-only repos, an active mission goal authorizes
   the in-scope cutover. Otherwise ask first. After merging, sync main/master
   and stop working on the merged branch.

## Step 4: Land the mission

In interactive mode, once the work is integrated, run `/land <epic-id>` (canonical prompt in
`~/Missions.md`): it records remaining findings, captures up to 2 missing items of
[durable guidance](../../policies/knowledge-capture.md) with their sources,
then appends a Context Snapshot. Close the mission (`mx close <epic-id> --reason "..."`) only when all
`[action]` children are closed and knowledge is captured.

## When to stop and ask in interactive mode

- Hit a blocker (missing dep, unclear instruction, repeated verification failure).
- The mission has a critical gap that prevents starting.
- Fundamental approach needs rethinking.

Don't force through blockers. Stop, `mx comment <task-id> "blocked: <why>"`, and
ask the user rather than guessing. If the approach itself is wrong, return to
`mission-wayfinder`: open a `[question]` ticket for what broke, resolve it, and
revise the affected `[action]` tasks before continuing.

## Reminders
- Follow task steps exactly; the plan is deliberately bite-sized.
- One task at a time; close each before moving on.
- `mx ready` is the source of truth for "what's next", not memory.
- Never implement on main/master; never push/merge protected branches.
