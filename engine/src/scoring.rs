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
