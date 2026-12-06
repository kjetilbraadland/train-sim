# 0021 — Save files survive engine schema changes (migration, not wipe)

- Status: Proposed
- Date: 2026-12-06
- Supersedes: —

## Context

ADR 0018 persists the game to `save.json` every 10 s, but the loader
treated *any* parse failure as corruption and started a fresh game. On
2026-12-05 this actually happened: after the economy-variability merge
(ADR 0020) added fields (`Edge.is_siding`, `City.supply_base`/
`demand_base`, `SimState.sidings`, `SimState.score_window`), the server
restart logged `save file save.json is corrupt (missing field
is_siding); starting a new game` and wiped the game. The lost state
happened to be an empty game, but the failure mode is real: every
schema-evolving deploy that restarts the service destroys the player's
network. An older-version save is not corrupt — it is an older version.

## Decision

The server (the I/O shell, per ADR 0001/0002 — the engine stays pure and
I/O-free) migrates older-version saves instead of discarding them: on a
parse failure it re-parses the file as a JSON value and, if it looks
like a save (has `map` and `tick`), fills in missing fields with the
exact defaults the old state would have had (no sidings ⇒ `is_siding`
false / `in_siding` null / empty `sidings`; baseline = last live
quantities for the economy re-roll, ADR 0020), then re-parses as
`SimState`. A value that is not a plausible save is still treated as
corrupt and degrades to a fresh game (ADR 0018 unchanged). The outcome
(resumed / migrated / fresh) is logged. The migration is a server-side
concern: the engine is unchanged, so determinism is untouched.

## Consequences

- A schema-evolving deploy no longer wipes the game: an old save loads
  (logged as "migrated and resumed"), and the next periodic save writes
  it in the current schema.
- Migration is best-effort by design: unknown or broken fields still
  degrade to a fresh game, so a genuinely corrupt file can never crash
  the server (ADR 0018 property preserved).
- Each new engine field that lands in a save needs a matching default in
  `migrate_save` (one line per field); forgetting it only affects saves
  written before that field existed.
- Follow-up (owner's call): a version field in the save file, so
  migration could be explicit per version instead of field-by-field.
