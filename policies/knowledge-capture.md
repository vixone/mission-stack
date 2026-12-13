# Knowledge capture policy

## Choose what to record

1. Keep session state in a Context Snapshot. Keep mission-specific findings,
   decisions and follow-up actions in mission children. A snapshot or a closed
   ticket is not a durable knowledge record.
2. Capture durable knowledge automatically when verified findings,
   explicit decisions or explicit preferences will affect future work. Capture
   only within authorized write scope. Keep inferences and unsupported claims
   as proposals. Skip routine progress, generic advice and facts the next agent
   can recover more cheaply than maintaining a record.
3. Write the claim, rationale, applicability, and sources. Use the narrowest
   scope justified by the evidence: project, transferable, or personal.
   Distinguish a verified fact or lesson, an agreed decision, a user directive
   or preference, and an inference. Record when evidence was checked. Set expiry
   when a claim can go stale, such as a version-sensitive environment fact.
   Do not assign arbitrary expiry to agreed decisions or explicit preferences.

For example, a test-confirmed packaging constraint can become an established
project lesson with the verifying finding as its source. A suspected cause
without a reproducer can be a proposed lesson; it cannot establish a fix.
Evidence found in recall is a lead to verify, not a basis for promotion by
itself.

## Write through mx

Use the validated capture path backed by `mx knowledge apply --json`. Supply
the record ID, expected revision, idempotency key and lifecycle status with
the evidence. For source references, use `lesson:KEY`, `issue:ID` or
`comment:ID` and the lowercase SHA-256 hash of the raw UTF-8 source. For an
issue, hash its raw description, not its title or formatted CLI output.
Project-scoped records need an explicit project association. Code validates
inputs, provenance and revisions; it does not decide which claims are useful.

Keep secrets out of sources, knowledge, and snapshots. The mx secret scan
rejects detected secrets but can miss them. Never bypass it by writing
directly to SQLite.

## Maintain without erasing evidence

- Check for overlap before creating a record. If two records express the same
  claim, consolidate the guidance with provenance, preserve both sources and
  link the superseded revision or record. Use retirement or supersession to
  stop surfacing stale guidance while preserving history. Obtain explicit
  approval for destructive changes; similarity alone is not evidence that
  two claims are equivalent.
- Distinguish **applied** guidance from **confirmed** or **contradicted**
  guidance. Selecting a hit or using it to choose a check is not verification.
  Attach current evidence to confirmations and contradictions. Resolve
  factual conflicts against evidence and ask only when the choice needs user
  judgment.
- Keep rejected or interrupted capture pending with its evidence. A failed
  write is not a recorded ID. Retry and index reconciliation are tracked;
  background maintenance runs outside normal work and does not depend on
  someone running `/land` or reviewing a queue. Reconcile from mx, the source
  of truth, and verify coverage before reporting the index healthy.

## Existing lessons

Use `mx recall <key>` to inspect a historical lesson. If a task explicitly
requires a lesson write, call `memory_check_duplicate` before `mx remember`.
Inspect merge or likely candidates and update a key only for an equivalent
claim. Keep conflicting evidence separate. A lesson write does not establish
durable guidance.
