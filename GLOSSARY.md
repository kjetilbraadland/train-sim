# GLOSSARY

Shared vocabulary for train-sim. When a word here and the code disagree,
the code wins and this file gets fixed — but flag it. When a new term is
needed, add it here (and, if it's a decision, an ADR) before using it in
code or reports.

## Simulation core

- **Tick** — one discrete step of the simulation (100 ms of sim time at 1x
  speed). The engine advances by ticks; there is no wall clock.
- **SimState** — the complete, serializable game state. The single source of
  truth; the server broadcasts it each tick.
- **Sim::tick** — the only place game rules live. A pure function over
  `SimState`.
- **Deterministic** — same initial state + same command sequence ⇒ same
  result. No wall clock, no unseeded RNG.
- **Command** — a player intent the client sends to the server (tagged enum:
  `NewGame`, `SetPaused`, `SetSpeed`, `SetRoute`, `Load`, `Unload`,
  `BuyTrain`, `BuildTrack`, `BuildSignal`, `BuildSiding`, `EnterSiding`,
  `ExitSiding`, `DeleteTrack`, `DeleteSignal`, `DeleteTrain`, `StopTrain`).
  Applied by `command::apply`
  in the engine — the server owns no rules.
- **CmdError** — the error a rejected command returns (e.g.
  `InsufficientFunds`, `UnknownNode`, `UnknownTrain`, `UnsupportedMap`,
  `DuplicateEdge`, `SignalAlreadyPlaced`, `RouteDisconnected`,
  `EdgeOccupied`, `TrainMoving`, `UnknownSignal`). A rejected
  command leaves the state unchanged (ADR 0011).
- **CmdError echo** — when a command is rejected, the server sends the
  client a `{"type":"CmdError","message":…}` WebSocket message (the
  `CmdError`'s Display text); the client shows it as a toast (ADR 0017,
  Proposed). The server stays the authority for validation (ADR 0009).
- **New game** — `SimState::new_game()`: the default map, starting funds
  (500), no trains; the player buys the first train (ADR 0010).
- **Snapshot** — the full JSON `SimState` broadcast server→client each tick.
- **Save file** — the server's copy of the full `SimState`, written to
  `save.json` (or `$TRAIN_SIM_SAVE`) every 100 ticks and reloaded on
  startup, so the game survives a server restart (ADR 0018).
  A save written by an older engine version is *migrated* (missing
  fields filled with safe defaults) instead of discarded, so a
  schema-evolving deploy no longer wipes the game (ADR 0021).

## Map & network

- **Grid cell** — one cell of the placement grid. All build objects snap to
  cells (ADR 0004).
- **Node** — a point in the track graph (a junction, station, or signal
  position).
- **Edge** — a track segment between two nodes, with a length in metres.
- **Section** — the portion of track a signal protects. In the current model
  a section is one edge; the term is used so we can later model multi-edge
  sections without renaming.
- **Track segment** — a placed piece of track (costs 20). In the grid model
  it is the edge between two adjacent cells.

- **Siding** — a short dead-end branch track a train can pull onto so
  another can pass (costs 80). The player's main throughput tool (ADR 0016).
  A train parked in a siding is off the main line: it does not move, does
  not re-trade, and does not block the junction node.
- **Stop train** — `StopTrain`: clear a train's route and park it at its
  current node (free; ADR 0019). The train keeps its cargo and stays in the
  game; the player can re-route it to restart it.

- **City** — a station hub with a fixed **supply** (goods it produces) and
  **demand** (goods it wants).

## Signals

- **Signal** — a placed object (costs 50) protecting one direction of one
  section.
- **Block section** — a section that may hold at most one train. Signals
  enforce this (ADR 0005).
- **Green / Red** — signal aspects. Green: section free and destination
  node unoccupied. Red: otherwise. A train already on the section is never
  stopped by its own signal.

## Trains & goods

- **Train** — a moving agent with a carriage capacity, a **route**, and
  **cargo**. Costs 200.
- **Route** — the ordered list of nodes a train travels. `route_idx` points
  at the *next* node; `route[0]` is the starting node.
- **Broken route** — a train whose route has a next node but no track edge
  from its current node to that node (e.g. the player demolished track
  under a running route — `DeleteTrack` only rejects while a train occupies
  the edge or an endpoint). The engine parks such a train at the cut
  (`Sim::move_trains`); rebuilding the track lets it resume on its own (the
  route is never cleared). Surfaced as a derived, read-only view — engine
  `SimState::broken_route_target` (pure, unit-tested) and its client mirror
  show a "broken" fleet status, a train-hover row, and an onset toast — no
  rule changes, no new state fields. Labeled assumption (2026-12-12),
  pending owner confirmation.
- **Cargo** — the goods in a train's carriages, bounded by capacity.
- **Goods** — the tradeable items: Coal, Steel, Food, Timber.
- **Supply** — goods a city produces (per-tick capacity).
- **Demand** — goods a city wants (per-tick capacity).
- **Auto-trade** — on arrival at a station, a train unloads cargo matching
  the city's demand and loads from its supply up to capacity (ADR 0006).
  Happens once per stop, not every tick (gated by `traded_at`,
  ADR 0012); a train bought at a station trades on its first tick.

## Economy

- **Money** — the single currency. Earned from deliveries (+10/unit), spent
  on track/signals/sidings/trains (ADR 0007). No train cap: train count
  is limited only by money (ADR 0014); train speed is fixed (ADR 0013).
- **Earned (per train)** — the delivery revenue a train has generated since
  it was bought: units delivered × `DELIVERY_REWARD` (ADR 0007), gross —
  not net of build costs (track is shared, so cost attribution is the
  owner's call). Engine field `Train.earned`, incremented exactly where
  deliveries pay out (`Sim::auto_trade`); shown per train in the fleet
  panel so the player can see which trains pay for themselves (M2
  economic depth). Saves written before the field existed migrate to 0
  (ADR 0021). Labeled assumption (2026-12-10), pending owner confirmation.



- **Trade board** — a derived, read-only view of the map's economy: each
  city's supply/demand with quantities, plus the per-good global balance
  (`net = total_supply − total_demand`). Computed on demand from
  `SimState.map` (engine `SimState::trade_board`, unit-tested); not stored
  in state, so it does not affect determinism. The client computes the same
  board from the snapshot it already receives each tick.
- **Throughput** — units delivered in the trailing 10 s window (100 ticks),
  reported per second; the metric the player optimizes (M2). Computed from
  a `score_window` of the last 100 ticks (engine, deterministic).
- **Economy variability** — every 20 s (200 ticks at 1x), each city's
  supply/demand quantities re-roll around their authored baseline (±1,
  capped at 8) via the state's seeded RNG, so the sandbox has a living
  economy to optimize (ADR 0020). The client surfaces a re-roll with an
  "Economy" HUD row and a toast.


## Game modes & phases

- **Sandbox mode** — the open-ended build loop: build a network, optimize
  throughput, no win state.
- **Loop route** — the client's "Loop route" button. Builds a multi-lap
  out-and-back route covering the train's whole connected track (a DFS
  closed walk, so every hop is a real edge) and sends it as one `SetRoute`.
  Keeps the first train running (and auto-trading) instead of parking when
  its route is exhausted.
- **City route planner** — the client's "Route to city" control in the
  per-train context (M2). Finds the shortest hop path (BFS, fewest hops)
  from the selected train's node to the chosen city's station over the
  current track, and sends it as a multi-lap out-and-back `SetRoute` (same
  lap pattern as Loop route, so the train does not park after one round
  trip). A planning aid only — the engine stays the authority on route
  validity. Labeled assumption (2026-12-11), pending owner confirmation.
- **Puzzle level** — a constrained instance of the sandbox: fixed map, a
  target (deliver 100 units), a timer, win/lose.
- **M1 — Build system** — place track/signals/sidings/trains; costs; money;
  a bought + routed train moves and trades.
- **M2 — Sandbox** — the open-ended build loop is playable and fun to
  optimize; economy depth.
- **M3 — Puzzle level** — timer + 100-unit target + win/lose on a fixed map.

## People & process

- **Owner** — Dampkjetil. The design authority and merge gate.
- **Cron** — the daily improvement job. An engineer, not a game designer
  (ADR 0008).
- **DESIGN.md** — the source of truth for game design. Owned by the owner.
- **RUNBOOK.md** — the cron's step-by-step process.
- **ADR** — Architecture Decision Record (see `docs/adr/`).
