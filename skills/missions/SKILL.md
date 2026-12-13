---
name: missions
description: "Manage persistent missions via the mx CLI (SQLite). Use when the user says 'start a mission', 'turn this into a mission', 'update mission', 'check missions', 'resume mission', 'park mission', 'close mission', 'search missions', 'what missions', 'mission status', or references ongoing work they want to track across sessions and tools."
---

# Missions

## Load the protocol

Read `~/Missions.md` before taking mission actions. If it is absent, use the
[bundled protocol](../../protocol/Missions.md). If a customized copy differs,
leave it intact and follow its compatible mission conventions. The bundled
memory and landing rules govern capture, recall and write safety when an older
instruction conflicts.

Run `mx` against the configured store. `MX_DB` overrides the default
`~/.missions/mx.db`; do not change the target unless the task calls for it.

## Without Pi

Use `mx create "<title>" --type epic --silent` to start. Keep its ID in the
current session and pass it to every mission command. Resume with `mx show`
and `mx children`. To land, follow the protocol's landing checklist and
save the snapshot with `mx note`. Use the memory skill's CLI examples for
lookup. Slash commands and automatic focus below require the Pi adapter.

## Pi-specific operating rules

- Prefer machine-readable `mx` commands with `--json` when the output will be inspected programmatically. For a child with large parent notes, use `mx show <id> --compact-deps --json` so the parent dependency does not repeat its full body. Add `--include-comments` only when comment bodies are needed; the primary issue stays complete.
- Use `mx update` with flags (`--title`, `--priority`, `--add-label`, `--remove-label`, `--set-labels`, `--status`) for metadata changes. Append a summary with `mx note`; use `mx comment` for chronological updates. Park with `mx update <id> --status deferred`, then comment with the reason and any review date. Resume with `mx update <id> --status open`.
- Use the session-scoped `/focus` command (provided by `focus-land`) to track the active mission, and always pass explicit IDs to `mx`.
- Titles of child issues must be prefixed with `[finding]`, `[decision]`, `[action]`, or `[question]`. Close `[finding]` and `[decision]` children immediately after creating them (they are immutable history). Leave `[action]` children open until the work is actually done — this keeps `mx children <epic>` skimmable as a "what's left?" list. `[question]` children are open decisions on a mission-wayfinder map; resolving one retitles it to `[decision]`/`[finding]` and closes it (see the mission-wayfinder skill).
- `/land [mission-id]` saves remaining findings, decisions and eligible capture, then one Context Snapshot (`### Recorded`, `### Pending capture`). It stays in the session and does not close the mission. `/continue` writes a handover and opens a fresh session without promoting knowledge. Neither auto-compacts.
- Auto-focus: pasting a resume prompt that opens with `Resume mission-<id> ...` into a fresh session focuses that mission automatically (no manual `/focus` needed). It only fires when nothing is focused yet, so it never overrides an explicit `/focus`.
- If the user asks to check, search, resume, or get status on missions, inspect existing mission state before proposing new missions.
- If the user is vague and multiple missions may match, search first, summarize likely matches briefly, and ask a short disambiguating question only if needed.
- When taking mission actions, report the mission ID(s), what changed, and the next sensible step.

## Separate history from guidance

Mission findings and decisions explain what happened. They can provide evidence
for a durable record but are not automatically promoted. Load the
[memory skill](../memory/SKILL.md) when past guidance could change the next
step or when capturing a reusable rule. Use the
[capture policy](../../policies/knowledge-capture.md) for evidence, scope and
revision rules. A Context Snapshot is working state, not promotion.

## Common intent mapping

- Start / turn into a mission → **prefer `/start <title>`** which creates the epic AND auto-focuses it in one step. Only fall back to manual `mx create` if additional flags (priority, labels, description) are needed at creation time — and if so, always follow up with `/focus <id>` to pin the new mission.
- Check / what missions / mission status → inspect current mission state (`mx ready`, mission search/listing, or specific mission details as appropriate).
- Resume mission → recover context from existing missions before doing new work.
- Park mission → defer the mission and record why if relevant.
- Close mission → follow the bundled landing checklist before closing.
- Record findings, decisions and actions with the loaded mission conventions. Use the capture policy for durable guidance.

## Pending corrections

Corrections detected during a session surface in the next `/land`.
Anything the landing cannot record goes in the snapshot's Pending capture
list. The extension consumes them only after the landing turn completes and
saves a snapshot. A cancelled landing or failed snapshot leaves them for the
next landing.
