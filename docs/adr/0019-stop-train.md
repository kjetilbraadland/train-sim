# 0019 — Stop train: clear a train's route and park it

- Status: Proposed
- Date: 2026-12-04
- Supersedes: —

## Context

The sandbox's core loop is "build → optimize throughput" (DESIGN.md §1/§4):
the player re-routes and re-signals to raise throughput. But once a train
was routed it could not be stopped short of `NewGame`, which wipes the whole
game (map, trains, money). `SetRoute` rejects an empty route, so there was no
command to halt a train, clear a wrong route, or park a train at a station
while re-planning. This made the re-planning half of the loop unplayable: a
mis-routed train either ran its (wrong) route to the end or dead-ended, and
the only recovery was a full reset.

## Decision

Add a `StopTrain { train_id }` command (engine-owned, ADR 0009). It clears the
train's `route` and `route_idx`, parks the train at its current node
(`edge = None`, `progress = 0`), and leaves the train in the game with its
cargo intact. Stopping is **free** (no refund logic — nothing was spent to
start it) and is valid for any existing train (rejected only with
`UnknownTrain`, ADR 0011 atomicity: a rejected stop leaves state unchanged).
The client gets a "Stop train" button that stops the first train; the train
can be re-routed (route tool) to restart it, or — once delete/refund lands
(`daily-20261128-m2-delete-refund`) — deleted for a refund.

## Consequences

- The "re-route to raise throughput" loop is now actually playable: the player
  can halt a train, re-plan, and send it again without losing the game.
- A stopped train parks at its node and keeps its cargo; a re-route restarts
  it. No engine movement code changes — a train with an empty route is already
  a no-op in `Sim::move_trains`, so `StopTrain` is a pure command.
- Determinism preserved: `StopTrain` is a pure function over `SimState` (no
  wall clock, no unseeded RNG); the engine stays I/O-free.
- Follow-up (owner): whether a stopped train should be *visually* marked as
  stopped, and whether stopping should be per-train from the train detail
  panel (currently the button stops the first train). *Labeled assumption,
  not a design call.*
