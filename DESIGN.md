# Train Logistics Puzzle — DESIGN

**Owner:** Dampkjetil. **Status:** v1 draft (numbers approved 2026-11-22).
The cron implements *strictly against this file*. When the design is unclear,
the cron flags it in the report instead of guessing. Design calls are the
owner's; the engineer does not make them.

## 1. Vision

A Factorio-style, open-ended train logistics game. The player is a **system
designer**: they build a rail network from an empty map — track, signals,
sidings, trains — and the trains run automatically. The player optimizes
throughput. No win state in the sandbox; a separate **puzzle level** mode
gives a concrete target.

- Real-time: trains run continuously; the player can pause / speed up and
  build while running.
- Grid-based placement (Factorio-style): track / signals / sidings snap to
  grid cells.
- The player builds **everything**: track segments, signals, sidings, trains.
  No starter network.

## 2. Core loop

1. Earn money by delivering goods between cities.
2. Spend money on track / signals / sidings / trains.
3. Re-route and re-signal to raise throughput.
4. (Puzzle mode) hit the target before the timer.

## 3. Economy (v1 — approved)

| Item          | Cost |
|---------------|------|
| Start funds   | 500  |
| Delivery      | +10 per unit |
| Train         | 200  |
| Track segment | 20   |
| Signal        | 50   |
| Siding        | 80   |

A first train + minimal track ≈ 240, leaving room to build out. Numbers are
tunable; this is the v1 baseline.

## 4. Mechanics

- **Trains** move along track at a constant speed, following a route the
  player assigns. They auto-load from a city's supply and auto-unload into
  its demand (Factorio-style: machines run themselves).
- **Signals** are automatic block sections: red when the section or the
  destination node is occupied, green otherwise. The player places them and
  chooses which section/direction they protect.
- **Sidings** let a train pull off the main line so another can pass — the
  player's main throughput tool.
- **Cities** have fixed supply (produces) and demand (wants) per good.
  Goods: Coal, Steel, Food, Timber.

## 5. Puzzle level (M3)

- Deliver **100 units** of goods before the timer runs out.
- Fixed map, target score, timer, win/lose.
- The sandbox is the engine; the puzzle is a constrained instance of it.

## 6. Architecture (unchanged)

- **engine** (Rust crate, pure): `SimState` + `Sim::tick`. No I/O, no wall
  clock, seeded RNG. Deterministic: same state + same commands = same result.
- **server** (axum): 10 Hz tick loop, WebSocket snapshots + commands, static
  client. Owns no rules.
- **client** (three.js): renders snapshots, sends commands. Owns no rules.

## 7. Phase plan (each phase = one or a few reviewable branches)

- **M1 — Build system:** place track / signals / sidings / trains; costs;
  money; a train bought and routed actually moves and trades.
- **M2 — Sandbox mode:** the open-ended build loop is playable and fun to
  optimize; economy depth.
- **M3 — Puzzle level:** timer + 100-unit target + win/lose, on a fixed map.

## 8. Open questions (flag, don't guess)

- [x] **Train speed: FIXED.** Trains have a fixed speed (base 15 m/s); no
      speed upgrade. (Owner decision, 2026-11-23.)
- [x] **No train cap.** The number of trains is unbounded — limited only by
      money. (Owner decision, 2026-11-23.)
- [ ] Grid cell size / world scale (meters per cell).
      *Labeled assumption (ADR 0015, 2026-11-24): 300 m, matching the
      default map's dominant segment spacing; pending owner confirmation.*
- [ ] Siding length: how many carriages / how long must it be?
      *Labeled assumption (ADR 0016, 2026-11-26): one grid cell (300 m),
      holds one train (capacity 8); whether a siding should be longer or
      hold multiple trains is the owner's call. Siding placement, enter/exit
      and the "parked train does not block the junction" rule are implemented.*
- [ ] Can the player delete placed objects (and get a refund)?
      *Labeled assumption (2026-11-28): yes — `DeleteTrack` / `DeleteSignal` /
      `DeleteTrain` remove the object and refund its **full** cost. A track
      is rejected while a train occupies it or an endpoint; a train is
      rejected while moving. Pending owner confirmation on the refund
      amount (full vs. partial) and whether deleting a track that a route
      depends on should also clear that route.*
- [ ] City supply/demand: fixed per city, or do they vary over time?
      *Labeled assumption (ADR 0020, 2026-12-05): they vary — every 20 s
      each city's supply/demand quantities re-roll around their authored
      baseline (drift ±1, capped at 8); pending owner confirmation.*
- [ ] Max track (any cap), or unbounded?
- [ ] Throughput display window: *Labeled assumption (2026-11-27): trailing
      10 s (100 ticks), reported as units/10 s in the HUD; pending owner
      confirmation.*

- [ ] **Trade board visibility (M2, 2026-11-30, labeled assumption).** The
      map's supply/demand is the whole game, but the client previously
      showed it only as colour-coded pips with no quantities, so the player
      could not tell *what* to route or *where* it is profitable. This run
      surfaces it (per-city quantities on the pips + a toggleable "Trade
      board" panel with the per-good global balance + hover a city for its
      mix). It is a read-only derived view — it changes no game rule or
      number. *Assumption: the panel is off by default (a "Trade board"
      button toggles it) to avoid clutter, and cities are hover-only (not
      clickable) so building on a city's node still works. Pending owner
      confirmation on whether it should be always-on and where it lives.*

- [ ] Save/restore (flagged 2026-12-03, ADR 0018 Proposed): the server now
      persists the game to `save.json` every 10 s and resumes on restart.
      Open: should *pausing* also trigger an immediate save? Should the
      client show a "resumed from save" indicator? The 10 s cadence and
      the `save.json` location are labeled engineering assumptions.
      *Schema evolution (flagged 2026-12-06, ADR 0021 Proposed): a
      save written by an older engine version is migrated (missing
      fields filled with safe defaults) instead of discarded, so a
      deploy that adds engine fields no longer wipes the game.
      Pending owner confirmation.*


- [ ] **Stop train** — a routed train previously could not be stopped short
      of `NewGame` (which wipes the whole game), so the "re-route to raise
      throughput" loop was unplayable. Added a free `StopTrain` command
      (clears the route, parks the train at its node; ADR 0019, 2026-12-04).
      *Labeled assumption: stopping is free and the train keeps its cargo;
      pending owner confirmation.*

- [ ] **Per-train earned (M2, 2026-12-10, labeled assumption).** The
      optimization loop had no per-train economic feedback: score and
      throughput are global, so with several trains (no cap, ADR 0014) the
      player could not see *which* train or route pays for itself. Each
      train now tracks `earned` — its gross delivery revenue since purchase
      (units × 10, ADR 0007) — incremented exactly where deliveries pay out
      and shown per train in the fleet panel. It is a display stat only: no
      rule or number changes, determinism preserved; saves written before
      the field default it to 0 (ADR 0021). *Labeled assumptions: gross
      revenue (not net of build costs — track is shared, so cost attribution
      would be a design call), and the fleet panel as its home. Pending
      owner confirmation.*

- [ ] **Broken-route feedback (M2, 2026-12-12, labeled assumption).**
      `DeleteTrack` only rejects while a train occupies the edge or an
      endpoint, so demolishing track *under* a running route is allowed —
      and the engine then parks the train at the cut silently (the fleet
      panel showed the same "routed" status for a train waiting at a
      signal, one finished, and one stranded forever, so a stranded train
      looked like an unexplained bug). This run makes the stranded state
      observable: a pure engine read (`SimState::broken_route_target`,
      unit-tested) + client mirror → fleet status "broken", a train-hover
      row, and an onset toast; rebuilding the missing track lets the train
      resume on its own. No rule or number changes, no new state fields
      (saves unaffected), determinism preserved. *Labeled assumptions: the
      feedback is informational only — whether a broken route should be
      auto-cleared, or the deletion refused, is the owner's call and stays
      open under the delete/refund question above; onset toast + fleet/hover
      surfaces as its home. Pending owner confirmation.*

- [ ] **City route planner (M2, 2026-12-11, labeled assumption).** The core
      loop step "re-route to raise throughput" meant clicking nodes one by
      one in Plan route mode, or the whole-network Loop route button — there
      was no targeted way to say "shuttle this train between these two
      cities". The per-train context now has a **Route to city** control:
      pick a city, and the client plans the shortest hop path (BFS) from the
      train's node to that city's station over the current track and sends
      it as one `SetRoute`. A client-side planning aid only: the engine
      stays the authority on route validity (SetRoute validation unchanged),
      no rule or number changes, determinism preserved. *Labeled assumptions:
      fewest-hops path with a deterministic tie-break (edge order); an
      out-and-back shuttle repeated 8 laps (same lap pattern as Loop route,
      so the train does not park after one round trip — one-way vs
      round-trip and the lap count are the owner's call); the per-train
      context panel as its home. Pending owner confirmation.*

> When an open question blocks work, the cron notes it here and in the daily
> report, and proceeds with the minimal reasonable assumption *explicitly
> labeled* — it never silently invents a design.
