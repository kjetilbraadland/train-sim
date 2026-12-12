//! Scoring and stats helpers (pure, no state mutation).

use crate::state::{Goods, SimState};

/// A summary of the current game status, sent to the client with each
/// snapshot (or on demand).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Status {
    pub tick: u64,
    pub score: u32,
    pub money: u32,
    pub paused: bool,
    pub speed: f64,
    pub trains: usize,
    pub signals_green: usize,
    pub signals_red: usize,
    /// Number of placed sidings (ADR 0016).
    pub sidings: usize,
    /// Throughput: units delivered in the trailing 10 s window (100 ticks),
    /// per second (M2: the metric the player optimizes).
    pub throughput: f64,
}

impl SimState {
    pub fn status(&self) -> Status {
        let (g, r) = self.signals.iter().fold((0usize, 0usize), |(g, r), s| {
            if s.green { (g + 1, r) } else { (g, r + 1) }
        });
        Status {
            tick: self.tick,
            score: self.score,
            money: self.money,
            paused: self.paused,
            speed: self.speed,
            trains: self.trains.len(),
            signals_green: g,
            signals_red: r,
            sidings: self.sidings.len(),
            throughput: Self::throughput(self),
        }
    }

    /// Units delivered in the trailing 10 s window, per second.
    /// `score_window[i]` is the score at the start of tick `i`; the window
    /// holds the last 100 ticks (10 s).
    fn throughput(s: &SimState) -> f64 {
        if s.score_window.len() < 100 {
            return 0.0;
        }
        let delivered = s.score - s.score_window[0];
        delivered as f64 / 10.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::map::default_map;

    #[test]
    fn score_window_bounded_to_100() {
        let mut s = SimState::new_game();
        for _ in 0..300 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.score_window.len(), 100, "window must not grow unbounded");
    }

    #[test]
    fn throughput_reflects_window() {
        let mut s = SimState::new_game();
        // A train delivering 4 units over the run: after 700 ticks (70 s)
        // the trailing 10 s window contains the delivery, so throughput
        // must equal 4 units / 10 s = 0.4 u/s.
        use crate::state::Train;
        s.trains.push(Train {
            id: 0, node: 0, edge: None, progress: 0.0, speed: 15.0,
            route: vec![0, 1, 2, 3], route_idx: 1, cargo: vec![],
            capacity: 8, held_by_signal: false, just_arrived: false,
            traded_at: None, in_siding: None, earned: 0,
        });
        for _ in 0..700 {
            crate::Sim::tick(&mut s);
        }
        let st = s.status();
        assert_eq!(st.score, 4, "City B takes all 4 Coal units");
        assert!((st.throughput - 0.4).abs() < 1e-9, "got {}", st.throughput);
    }

    #[test]
    fn status_reflects_state() {
        let s = SimState {
            map: default_map(),
            trains: vec![],
            signals: vec![],
            sidings: vec![],
            tick: 7,
            paused: true,
            speed: 2.0,
            score: 5,
            money: 50,
            rng_state: 1,
            score_window: vec![],
        };
        let st = s.status();
        assert_eq!(st.tick, 7);
        assert_eq!(st.score, 5);
        assert!(st.paused);
        assert_eq!(st.speed, 2.0);
    }
}

// ---------- Trade board: the economy made visible (M2) ----------
//
// The map's supply/demand is the whole game, but the client previously
// showed it only as colour-coded pips with no quantities, so the player
// could not tell *what* to route or *where* it is profitable. `TradeBoard`
// is a pure, derived view of that data (no new state, no RNG, no wall
// clock — deterministic). It is computed on demand from `SimState.map`;
// it is not stored, so the snapshot stays unchanged.

/// One city's trade profile: its supply and demand with quantities.
#[derive(Debug, Clone, serde::Serialize)]
pub struct CityTrade {
    pub id: u32,
    pub name: String,
    pub station: u32,
    /// Goods this city produces, with per-stop quantity.
    pub supply: Vec<(Goods, u32)>,
    /// Goods this city wants, with per-stop quantity.
    pub demand: Vec<(Goods, u32)>,
}

/// The global balance of one good across the whole map:
/// `net = total_supply - total_demand`. Positive = surplus (over-produced),
/// negative = deficit (under-produced). This is the "what to route" signal.
#[derive(Debug, Clone, serde::Serialize)]
pub struct GoodBalance {
    pub good: Goods,
    pub total_supply: u32,
    pub total_demand: u32,
    /// `total_supply - total_demand` (signed; a deficit is negative).
    pub net: i64,
}

/// A derived, read-only view of the map's economy.
#[derive(Debug, Clone, serde::Serialize)]
pub struct TradeBoard {
    pub cities: Vec<CityTrade>,
    pub global: Vec<GoodBalance>,
}

impl TradeBoard {
    /// The balance row for one good (None if the good never appears).
    pub fn good_balance(&self, g: Goods) -> Option<&GoodBalance> {
        self.global.iter().find(|b| b.good == g)
    }
}

impl SimState {
    /// Build the trade board from the current map. Pure: reads only
    /// `self.map`, mutates nothing, so it is deterministic and I/O-free.
    /// Goods are reported in a fixed canonical order (Coal, Steel, Food,
    /// Timber), so the output is deterministic without any RNG.
    pub fn trade_board(&self) -> TradeBoard {
        const ALL_GOODS: [Goods; 4] = [
            Goods::Coal,
            Goods::Steel,
            Goods::Food,
            Goods::Timber,
        ];
        let cities: Vec<CityTrade> = self
            .map
            .cities
            .iter()
            .map(|c| CityTrade {
                id: c.id,
                name: c.name.clone(),
                station: c.station,
                supply: c.supply.clone(),
                demand: c.demand.clone(),
            })
            .collect();
        let global: Vec<GoodBalance> = ALL_GOODS
            .iter()
            .map(|g| {
                let total_supply: u32 = self
                    .map
                    .cities
                    .iter()
                    .flat_map(|c| c.supply.iter())
                    .filter(|(gg, _)| *gg == *g)
                    .map(|(_, q)| *q)
                    .sum();
                let total_demand: u32 = self
                    .map
                    .cities
                    .iter()
                    .flat_map(|c| c.demand.iter())
                    .filter(|(gg, _)| *gg == *g)
                    .map(|(_, q)| *q)
                    .sum();
                GoodBalance {
                    good: *g,
                    total_supply,
                    total_demand,
                    net: i64::from(total_supply) - i64::from(total_demand),
                }
            })
            .collect();
        TradeBoard { cities, global }
    }
}

// ---------- Broken route: the silently stranded train (M2) ----------
//
// `DeleteTrack` only rejects while a train occupies the edge or an endpoint
// (command.rs), so demolishing track *further along* a running route is
// allowed — and the engine then parks the train at the cut with no feedback
// (`Sim::move_trains`, no-edge branch). The fleet panel showed the same
// "routed" status for a train waiting at a signal, one finished, and one
// stranded forever. `broken_route_target` is a pure, derived read (same
// pattern as `trade_board`: no new state, no rule change, deterministic)
// that makes the stranded state observable, so the client can surface it.

impl SimState {
    /// The node a train is trying to reach but has **no track** to — or
    /// `None` when its route is intact.
    ///
    /// A route is *broken* when all of these hold:
    /// - the train is stopped at a node (`edge` is `None`) and not parked in
    ///   a siding;
    /// - the route has a next node (`route_idx` is in bounds — a train at
    ///   the end of its route is parked by design, not broken);
    /// - no edge adjacent to the current node reaches that node — the same
    ///   lookup `Sim::move_trains` performs (siding edges included, exactly
    ///   as movement resolves them).
    ///
    /// Pure read: mutates nothing, so determinism is unaffected. Rebuilding
    /// the missing track makes the train resume on its own (the route was
    /// never cleared), and this returns `None` again.
    pub fn broken_route_target(&self, t: &crate::state::Train) -> Option<u32> {
        if t.in_siding.is_some() || t.edge.is_some() {
            return None;
        }
        let target = *t.route.get(t.route_idx)?; // out of bounds / no route
        let has_track = self
            .map
            .edges_at(t.node)
            .into_iter()
            .any(|e| (e.a == t.node && e.b == target) || (e.b == t.node && e.a == target));
        if has_track {
            None
        } else {
            Some(target)
        }
    }
}

#[cfg(test)]
mod broken_route_tests {
    use super::*;
    use crate::command;
    use crate::state::Train;

    fn train(node: u32, route: Vec<u32>, route_idx: usize) -> Train {
        Train {
            id: 1,
            node,
            edge: None,
            progress: 0.0,
            speed: 15.0,
            route,
            route_idx,
            cargo: vec![],
            capacity: 8,
            held_by_signal: false,
            just_arrived: false,
            traded_at: None,
            in_siding: None,
            earned: 0,
        }
    }

    #[test]
    fn intact_and_waiting_trains_are_not_broken() {
        let s = SimState::new_game();
        // At node 0, next hop 0->1: edge exists.
        assert_eq!(s.broken_route_target(&train(0, vec![0, 1, 2, 3], 1)), None);
        // Waiting at a signal: the track to the next node exists (the hold
        // is a signal, not a gap).
        assert_eq!(s.broken_route_target(&train(1, vec![0, 1, 2, 3], 2)), None);
    }

    #[test]
    fn end_of_route_and_stopped_trains_are_not_broken() {
        let s = SimState::new_game();
        // Route exhausted (route_idx past the end): parked at the last node
        // by design — not broken.
        assert_eq!(s.broken_route_target(&train(3, vec![0, 1, 2, 3], 4)), None);
        // Stopped with no route (e.g. after StopTrain).
        assert_eq!(s.broken_route_target(&train(0, vec![], 0)), None);
    }

    #[test]
    fn moving_and_siding_trains_are_not_broken() {
        let s = SimState::new_game();
        // Moving along an edge.
        let mut t = train(0, vec![0, 1, 2], 1);
        t.edge = Some(0);
        assert_eq!(s.broken_route_target(&t), None);
        // Parked in a siding (the value is the main-line junction node).
        let mut t = train(1, vec![0, 1, 2], 2);
        t.in_siding = Some(1);
        assert_eq!(s.broken_route_target(&t), None);
    }

    #[test]
    fn deleted_track_ahead_breaks_the_route_and_rebuilding_fixes_it() {
        let mut s = SimState::new_game();
        command::apply(&mut s, &crate::Command::BuyTrain { node: 0 }).unwrap();
        let tid = s.trains[0].id;
        command::apply(&mut s, &crate::Command::SetRoute { train_id: tid, route: vec![0, 1, 2, 3] })
            .unwrap();
        // Intact: at node 0, edge 0-1 exists.
        assert_eq!(s.broken_route_target(&s.trains[0]), None);
        // 200 ticks: 15 m/s * 0.1 s = 1.5 m/tick; the 300 m edge takes 200
        // ticks, so the train arrives at node 1 (route_idx -> 2).
        for _ in 0..200 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.trains[0].node, 1);
        // Delete edge 2 (nodes 2-3) *further along* the route: allowed —
        // the train is neither on the edge nor at an endpoint (the
        // DeleteTrack occupancy rule only guards those).
        command::apply(&mut s, &crate::Command::DeleteTrack { edge: 2 }).unwrap();
        // Advance to node 2 (edge 1-2 intact; its signal is green — nothing
        // blocks).
        for _ in 0..200 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.trains[0].node, 2);
        // The train wants node 3 but the track is gone: broken, target 3.
        crate::Sim::tick(&mut s);
        assert_eq!(s.broken_route_target(&s.trains[0]), Some(3));
        // Rebuild the track (ray-connect from node 2 east reaches node 3):
        // the train resumes on its own — the route was never cleared.
        command::apply(&mut s, &crate::Command::BuildTrack { from: 2, dir: 0 }).unwrap();
        crate::Sim::tick(&mut s);
        assert_eq!(s.broken_route_target(&s.trains[0]), None);
        for _ in 0..200 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.trains[0].node, 3, "the train must resume along its route");
    }

    #[test]
    fn deleting_unrelated_track_does_not_break() {
        let mut s = SimState::new_game();
        command::apply(&mut s, &crate::Command::BuyTrain { node: 0 }).unwrap();
        let tid = s.trains[0].id;
        command::apply(&mut s, &crate::Command::SetRoute { train_id: tid, route: vec![0, 1, 2, 3] })
            .unwrap();
        // Edge 10 connects nodes 2-12 — not on the train's route, and no
        // train is at its endpoints. Deleting it must not break the route.
        command::apply(&mut s, &crate::Command::DeleteTrack { edge: 10 }).unwrap();
        assert_eq!(s.broken_route_target(&s.trains[0]), None);
    }

    #[test]
    fn broken_route_target_is_a_pure_read_and_deterministic() {
        let mut s = SimState::new_game();
        command::apply(&mut s, &crate::Command::BuyTrain { node: 0 }).unwrap();
        let tid = s.trains[0].id;
        command::apply(&mut s, &crate::Command::SetRoute { train_id: tid, route: vec![0, 1, 2, 3] })
            .unwrap();
        // Advance to node 1 (200 ticks), delete the track *ahead* of the
        // train (edge 2, nodes 2-3 — neither endpoint is the train's node),
        // then let it roll into the gap: it stops at node 2, broken.
        for _ in 0..200 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.trains[0].node, 1);
        command::apply(&mut s, &crate::Command::DeleteTrack { edge: 2 }).unwrap();
        for _ in 0..200 {
            crate::Sim::tick(&mut s);
        }
        assert_eq!(s.trains[0].node, 2);
        let before = serde_json::to_string(&s).unwrap();
        let a = s.broken_route_target(&s.trains[0]);
        let after = serde_json::to_string(&s).unwrap();
        assert_eq!(before, after, "broken_route_target must not mutate state");
        assert_eq!(a, Some(3));
        // Identical states give identical answers (no hidden inputs).
        let s2 = s.clone();
        assert_eq!(a, s2.broken_route_target(&s2.trains[0]));
    }
}

#[cfg(test)]
mod trade_board_tests {
    use super::*;
    use crate::map::{City, Map, Node};

    #[test]
    fn trade_board_reflects_default_map() {
        let s = SimState {
            map: crate::map::default_map(),
            trains: vec![],
            signals: vec![],
            tick: 0,
            paused: false,
            speed: 1.0,
            score: 0,
            money: 500,
            rng_state: 1,
            sidings: vec![],
            score_window: vec![],
        };
        let b = s.trade_board();
        assert_eq!(b.cities.len(), 6, "default map has 6 cities");
        // Coal: supply = A(4)+F(3) = 7; demand = B(3)+C(1)+D(2)+E(1) = 7.
        let coal = b.good_balance(Goods::Coal).unwrap();
        assert_eq!(coal.total_supply, 7, "Coal supply 7, got {}", coal.total_supply);
        assert_eq!(coal.total_demand, 7, "Coal demand 7, got {}", coal.total_demand);
        assert_eq!(coal.net, 0, "Coal is balanced");
        // Food: supply = C(4)+D(2)+E(2) = 8; demand = A(2)+F(3) = 5.
        let food = b.good_balance(Goods::Food).unwrap();
        assert_eq!(food.total_supply, 8, "Food supply 8, got {}", food.total_supply);
        assert_eq!(food.total_demand, 5, "Food demand 5, got {}", food.total_demand);
        assert_eq!(food.net, 3, "Food surplus 3");
        // Steel: supply = B(3)+E(2) = 5; demand = A(1)+C(2)+D(2) = 5.
        let steel = b.good_balance(Goods::Steel).unwrap();
        assert_eq!(steel.total_supply, 5, "Steel supply 5, got {}", steel.total_supply);
        assert_eq!(steel.total_demand, 5, "Steel demand 5, got {}", steel.total_demand);
        assert_eq!(steel.net, 0, "Steel is balanced");
        // Timber: supply = A(2)+D(3) = 5; demand = B(1)+E(2)+F(2) = 5.
        let timber = b.good_balance(Goods::Timber).unwrap();
        assert_eq!(timber.total_supply, 5, "Timber supply 5, got {}", timber.total_supply);
        assert_eq!(timber.total_demand, 5, "Timber demand 5, got {}", timber.total_demand);
        assert_eq!(timber.net, 0, "Timber is balanced");
        // All four goods must be present.
        assert_eq!(b.global.len(), 4, "4 goods, got {}", b.global.len());
    }

    #[test]
    fn trade_board_is_deterministic() {
        let s = SimState {
            map: crate::map::default_map(),
            trains: vec![],
            signals: vec![],
            tick: 0,
            paused: false,
            speed: 1.0,
            score: 0,
            money: 500,
            rng_state: 1,
            sidings: vec![],
            score_window: vec![],
        };
        let a = serde_json::to_string(&s.trade_board()).unwrap();
        let b = serde_json::to_string(&s.trade_board()).unwrap();
        assert_eq!(a, b, "trade_board must be deterministic");
    }

    #[test]
    fn trade_board_custom_map() {
        let map = Map {
            id: "test".into(),
            nodes: vec![Node { id: 0, pos: [0.0, 0.0], city: Some(0) }],
            edges: vec![],
            cities: vec![City {
                id: 0,
                name: "X".into(),
                station: 0,
                supply: vec![(Goods::Coal, 10)],
                demand: vec![(Goods::Food, 3)],
                supply_base: vec![(Goods::Coal, 10)],
                demand_base: vec![(Goods::Food, 3)],
            }],
            sidings: vec![],
        };
        let s = SimState {
            map,
            trains: vec![],
            signals: vec![],
            tick: 0,
            paused: false,
            speed: 1.0,
            score: 0,
            money: 500,
            rng_state: 1,
            sidings: vec![],
            score_window: vec![],
        };
        let b = s.trade_board();
        assert_eq!(b.cities.len(), 1);
        assert_eq!(b.cities[0].supply, vec![(Goods::Coal, 10)]);
        assert_eq!(b.cities[0].demand, vec![(Goods::Food, 3)]);
        let coal = b.good_balance(Goods::Coal).unwrap();
        assert_eq!(coal.total_supply, 10);
        assert_eq!(coal.total_demand, 0);
        assert_eq!(coal.net, 10, "Coal surplus 10");
        let food = b.good_balance(Goods::Food).unwrap();
        assert_eq!(food.total_supply, 0);
        assert_eq!(food.total_demand, 3);
        assert_eq!(food.net, -3, "Food deficit -3");
    }
}
