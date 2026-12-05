# 0020 — Economy variability: city supply/demand re-roll over time

- Status: Proposed
- Date: 2026-12-05
- Supersedes: —

## Context

DESIGN.md §8 leaves "City supply/demand: fixed per city, or do they vary
over time?" open, and §1/§4 make "re-route and re-signal to raise
throughput" the core loop. With fully static supply/demand, the
throughput-optimum is constant: once the player finds it, the sandbox has
no further economic challenge — the earn→spend→re-optimize loop degenerates
into earn→spend. A living economy (quantities that drift over time) is the
minimal mechanism that keeps the optimization loop non-trivial. No ADR
governs this; the pending branches (sidings, throughput, delete/refund,
trade-board, generic-loop-route, rejected-command-echo, persistence,
stop-train) do not touch it.

## Decision

Add engine-owned economy variability: every `ECONOMY_REROLL_TICKS` ticks
(200 = 20 s at 1x — labeled assumption), each city's supply and demand
quantities are re-rolled around their authored baseline: each quantity
drifts by at most `ECONOMY_SPREAD` (±1 — labeled assumption), clamped to
`[0, ECONOMY_CAP]` (8 — matches train capacity; labeled assumption). The
re-roll uses the state's seeded `xorshift64` RNG (state.rs), so it is
deterministic and serializable — same tick sequence ⇒ same economy, and the
existing determinism test covers it. The authored quantities become the
`supply_base` / `demand_base` baselines; the live `supply` / `demand`
vectors are what `auto_trade` reads. The client observes the re-roll (a
change in the city supply/demand signature between snapshots) and surfaces
it with an "Economy" HUD row (last re-roll tick) and a toast. No new
command, no new error variant, no cost — it is a simulation rule, not a
player action.

## Consequences

- The sandbox gains a living economy: routes that are optimal now may be
  sub-optimal in 20 s, so "re-route to raise throughput" becomes a
  continuous task instead of a one-time solve.
- Determinism preserved: the re-roll is a pure function of `SimState` (the
  seeded RNG is state), no wall clock, no unseeded RNG; the engine stays
  I/O-free.
- The re-roll is bounded (±1, cap 8) so it perturbs the economy without
  breaking the v1 economy numbers (ADR 0007): baselines are unchanged, and
  a quantity can drop to 0 (a city temporarily wants/produces nothing of
  that good) — which is a feature (routes can be temporarily dead-ends).
- Follow-up (owner): whether the re-roll cadence/spread should be tunable,
  whether a per-city "economy changed" indicator should be more prominent
  than a toast, and whether the puzzle mode (M3) should freeze the economy
  for a fair timer challenge.
