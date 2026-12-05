# 0018 — Game state persists across server restarts

- Status: Proposed
- Date: 2026-12-03
- Supersedes: —

## Context

The sandbox is a long-term build: the core loop is build → optimize
throughput, and a player's network (track, signals, trains, money, score)
can take hours to assemble. But the game state lived only in the server's
memory: every `systemd` restart (deploys, reboots, crashes) wiped the game
back to an empty map. The engine's `SimState` is already a plain
Serialize/Deserialize value — the whole snapshot is already JSON — so the
state was always persistable; only the I/O shell (the server) had not done
it.

## Decision

The server (the I/O shell, per ADR 0001/0002 — the engine stays pure and
I/O-free) persists the full `SimState` to `save.json` (or `$TRAIN_SIM_SAVE`)
every 100 ticks (10 s of sim time at 1x), atomically (write temp file,
rename into place). On startup it loads `save.json` if present and valid;
a missing or corrupt file logs a warning and starts a fresh game (the next
periodic save overwrites the bad file). The engine is unchanged: no I/O, no
wall clock, determinism untouched. A `NewGame` command resets the in-memory
state as before; the next periodic save then persists the fresh game.

## Consequences

- A restart resumes the game exactly where it left off (the round trip is
  covered by an engine test: a serialized `SimState` deserializes to a
  byte-identical state and keeps ticking deterministically).
- At most ~10 s of sim time (at 1x) is lost on a crash; a corrupt file
  degrades to a fresh game, never to a crash loop.
- The save file lives in the server's working directory and is git-ignored.
- Follow-up (owner's call): whether a *pause* should also trigger an
  immediate save, and whether the client should show a "resumed from save"
  indicator.
