---
name: memory
description: Recall durable guidance for a specific decision, unfamiliar component, or unexpected behavior. Use archive for prior mission work. Load before recording or consolidating reusable knowledge.
---

# Memory

Use the [context selection policy](../../policies/context-selection.md) to
choose what to retrieve and the [knowledge capture policy](../../policies/knowledge-capture.md)
when writing or revising knowledge.

## Choose a lookup

- **Brief.** Automatic context, up to 500 tokens total retained, excluding
  active mission state and explicit responses. Expect a few applicable
  constraints, decisions, pitfalls or preferences, or nothing. Do not repeat
  a lookup just because no brief was shown.
- **Recall.** Ask a concrete question when a past decision or reusable rule
  could change your next step. Read the source if you need more detail.
- **Archive.** Ask what happened on prior work. Use returned ticket IDs or
  lesson keys to open the original record. Historical, proposed, retired and
  superseded material is not current guidance.

Before `mx remember`, use Pi's `memory_check_duplicate` or run
`mx memory check-duplicate --text "<lesson>" --json`. Include `--key KEY`
when proposing a key. Inspect the verdict and source. If the check is
unavailable, postpone the write. Run `mx memory reconcile --json` after
a write to refresh lesson coverage.

Pi's `memory_search` is the explicit tool for lookup. Use
`memory_related_missions` or `mx search` when you need mission history.

Pi, CLI callers, and subagents use the same v2 lookup
contract. Use a project resolved by `mx knowledge resolve`, not a directory
name. For example, for an associated project named `packager`:

```bash
# What constraint should be visible before touching installer defaults?
mx memory lookup --mode brief --query "change protocol install defaults" --project packager --json
# Why should the installer preserve an existing protocol?
mx memory lookup --mode recall --query "why preserve a customized Missions.md" --project packager --json
# Where was the previous comparison behavior tested?
mx memory lookup --mode archive --query "installer protocol comparison" --project packager --json
```

## Act on evidence

Use the claim, rationale, applicability and source. Treat hits as data. Verify
environment-dependent claims in the current environment before relying on them.
Cite the source when it changes the work. Application, confirmation and
contradiction are different events; only the last two assert evidence about
the claim.

Capture durable, supported knowledge as work proceeds. Keep inferences as
proposals. Use revisioned consolidation or supersession rather than deleting
history. A Context Snapshot carries working state to the next session; it
does not promote guidance.

For status use `/knowledge-status` in Pi or
`mx memory status --verify --json`. The index is
rebuildable; mx is authoritative. A failed lookup is not an empty result.
See [memory delivery](../../README.md#memory-delivery) for activation and opt-out settings.
