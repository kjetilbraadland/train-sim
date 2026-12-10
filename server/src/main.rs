//! train-sim-server
//!
//! Thin I/O shell around the pure engine:
//!   - Runs the tick loop (one tick per 100 ms of wall time at 1x speed).
//!   - Serves the three.js client (static files) at `/`.
//!   - Accepts commands over WebSocket (`/ws`), applies them to the state,
//!     and broadcasts a JSON snapshot to all connected clients.
//!
//! The server owns NO game rules — everything is in `train-sim-engine`.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use futures::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, RwLock};
use tower_http::services::ServeDir;

use train_sim_engine::command;
use train_sim_engine::{Command, Sim, SimState};

/// One tick per 100 ms of wall time (at 1x speed).
const TICK_MS: u64 = 100;

/// Persist the save file every N ticks (100 ticks = 10 s of sim time at 1x).
const SAVE_EVERY_TICKS: u64 = 100;

/// Where the save file lives. `TRAIN_SIM_SAVE` env var, else `save.json`
/// in the working directory (ADR 0018).
fn save_path() -> PathBuf {
    std::env::var("TRAIN_SIM_SAVE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("save.json"))
}

/// How a save was loaded (for logging).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoadOutcome {
    /// The save parsed as the current schema.
    Resumed,
    /// The save was written by an older engine version and was migrated.
    Migrated,
    /// No save, or a save that could not be parsed: a fresh game.
    Fresh,
}

/// Load the persisted state from `text`, or start a fresh game.
///
/// Schema-evolution tolerance (ADR 0021): a save written by an older
/// version of the engine may be missing fields added later (e.g.
/// `Edge.is_siding`, `City.supply_base`/`demand_base`, `SimState.sidings`,
/// `SimState.score_window`). Such a save is not corrupt — it is an older
/// version. We migrate it: parse into a JSON value, fill in missing fields
/// with safe defaults, re-parse as `SimState`. If that still fails, the
/// save is genuinely corrupt and we fall back to a fresh game (ADR 0018).
fn load_state_from_text(text: &str) -> (SimState, LoadOutcome) {
    if let Ok(state) = serde_json::from_str::<SimState>(text) {
        return (state, LoadOutcome::Resumed);
    }
    if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(text) {
        if let Some(state) = migrate_save(&mut v) {
            return (state, LoadOutcome::Migrated);
        }
    }
    (SimState::new_game(), LoadOutcome::Fresh)
}

/// Fill in fields added by newer engine versions so an older save can be
/// parsed as the current `SimState`. Returns `None` if the value is not a
/// plausible save at all (a genuinely corrupt file). The defaults are the
/// exact values the old state would have had: a pre-sidings save has no
/// sidings (`is_siding` false, `in_siding` null, no `sidings`), and the
/// best available baseline for the economy re-roll (ADR 0020) is the last
/// live quantities.
fn migrate_save(v: &mut serde_json::Value) -> Option<SimState> {
    let obj = v.as_object_mut()?;
    // A plausible save has at least a map and a tick.
    if obj.get("map").is_none() || obj.get("tick").is_none() {
        return None;
    }
    // Top-level collections added after the save was written.
    obj.entry("sidings").or_insert(serde_json::Value::Array(Vec::new()));
    obj.entry("score_window").or_insert(serde_json::Value::Array(Vec::new()));
    // Map.sidings: added with the sidings feature (ADR 0016).
    if let Some(m) = obj.get_mut("map").and_then(|m| m.as_object_mut()) {
        m.entry("sidings").or_insert(serde_json::Value::Array(Vec::new()));
    }
    // Edge.is_siding: a pre-sidings save has no sidings, so false is exact.
    if let Some(edges) = obj
        .get_mut("map")
        .and_then(|m| m.get_mut("edges"))
        .and_then(|e| e.as_array_mut())
    {
        for e in edges.iter_mut() {
            if let Some(o) = e.as_object_mut() {
                o.entry("is_siding").or_insert(serde_json::Value::Bool(false));
            }
        }
    }
    // City.supply_base / demand_base: the authored baseline is the center
    // of the economy re-roll; the last live quantities are the best
    // available default for an older save.
    if let Some(cities) = obj
        .get_mut("map")
        .and_then(|m| m.get_mut("cities"))
        .and_then(|c| c.as_array_mut())
    {
        for c in cities.iter_mut() {
            if let Some(o) = c.as_object_mut() {
                let supply = o
                    .get("supply")
                    .cloned()
                    .unwrap_or(serde_json::Value::Array(Vec::new()));
                o.entry("supply_base").or_insert(supply);
                let demand = o
                    .get("demand")
                    .cloned()
                    .unwrap_or(serde_json::Value::Array(Vec::new()));
                o.entry("demand_base").or_insert(demand);
            }
        }
    }
    // Train.in_siding: a pre-sidings save has no parked trains.
    // Train.earned: the per-train revenue stat (M2 economic depth) did not
    // exist yet — a train that never showed earnings had earned nothing,
    // so 0 is the exact default (ADR 0021: one line per new field).
    if let Some(trains) = obj.get_mut("trains").and_then(|t| t.as_array_mut()) {
        for t in trains.iter_mut() {
            if let Some(o) = t.as_object_mut() {
                o.entry("in_siding").or_insert(serde_json::Value::Null);
                o.entry("earned").or_insert(serde_json::Value::from(0u32));
            }
        }
    }
    serde_json::to_value(obj)
        .ok()
        .and_then(|v| serde_json::from_value::<SimState>(v).ok())
}

/// Load the persisted state, or start a fresh game. A missing save file
/// never blocks startup: the server starts a new game (the next periodic
/// save overwrites the bad file, ADR 0018). An older-version save is
/// migrated (ADR 0021); a genuinely corrupt one degrades to a fresh game.
fn load_state() -> SimState {
    let path = save_path();
    match fs::read_to_string(&path) {
        Ok(text) => {
            let (state, outcome) = load_state_from_text(&text);
            match outcome {
                LoadOutcome::Resumed => {
                    tracing::info!("resumed game from {} (tick {})", path.display(), state.tick);
                }
                LoadOutcome::Migrated => {
                    tracing::warn!(
                        "save file {} was written by an older version; migrated and resumed (tick {})",
                        path.display(),
                        state.tick
                    );
                }
                LoadOutcome::Fresh => {
                    tracing::warn!("save file {} is corrupt; starting a new game", path.display());
                }
            }
            state
        }
        Err(_) => SimState::new_game(),
    }
}

/// Write the save atomically: write to a temp file, then rename over the
/// target, so a crash mid-write never leaves a truncated save file.
fn write_save(snapshot: &str) {
    let path = save_path();
    let tmp = path.with_extension("json.tmp");
    if let Err(e) = fs::write(&tmp, snapshot) {
        tracing::warn!("failed to write save file {}: {e}", tmp.display());
        return;
    }
    if let Err(e) = fs::rename(&tmp, &path) {
        tracing::warn!("failed to rename save file into place: {e}");
    }
}

struct AppState {
    state: RwLock<SimState>,
    tx: broadcast::Sender<String>,
    /// Command-rejection notices, sent to every connected client.
    err_tx: broadcast::Sender<String>,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8771);

    let (tx, _rx) = broadcast::channel(1024);
    let (err_tx, _err_rx) = broadcast::channel(64);
    let app = Arc::new(AppState {
        state: RwLock::new(load_state()),
        tx,
        err_tx,
    });

    // Tick loop: advance the sim, broadcast a snapshot each tick.
    {
        let app = app.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
                let mut state = app.state.write().await;
                Sim::tick(&mut state);
                let snapshot = serde_json::to_string(&*state).unwrap();
                // Periodic save (ADR 0018): the server is the I/O shell, so
                // persistence lives here, not in the pure engine.
                if state.tick % SAVE_EVERY_TICKS == 0 {
                    write_save(&snapshot);
                }
                let _ = app.tx.send(snapshot);
            }
        });
    }

    let router = Router::new()
        .route("/", get(root_handler))
        .route("/ws", get(ws_handler))
        .route("/status", get(status_handler))
        .fallback_service(ServeDir::new("static"))
        .with_state(app);

    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("train-sim server on http://{}", addr);
    let listener = TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, router).await.unwrap();
}

async fn status_handler(State(app): State<Arc<AppState>>) -> impl IntoResponse {
    let state = app.state.read().await;
    (axum::http::StatusCode::OK, serde_json::to_string(&state.status()).unwrap())
}

async fn root_handler() -> impl IntoResponse {
    axum::response::Html(include_str!("../../static/index.html"))
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(app): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, app))
}

async fn handle_ws(socket: WebSocket, app: Arc<AppState>) {
    let (mut sender, mut receiver) = socket.split();

    // Outbound: forward broadcast snapshots (and command-rejection
    // notices) to this client.
    let mut rx = app.tx.subscribe();
    let mut err_rx = app.err_tx.subscribe();
    let out = tokio::spawn(async move {
        loop {
            // A rejection is urgent: deliver it before the next snapshot.
            match err_rx.try_recv() {
                Ok(msg) => {
                    if sender.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                    continue;
                }
                Err(broadcast::error::TryRecvError::Empty) => {}
                Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                Err(broadcast::error::TryRecvError::Closed) => break,
            }
            match rx.recv().await {
                Ok(msg) => {
                    if sender.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Inbound: decode commands, apply to state (rules live in the engine).
    while let Some(Ok(msg)) = receiver.next().await {
        let Message::Text(text) = msg else { continue };
        let text = text.to_string();
        match serde_json::from_str::<Command>(&text) {
            Ok(cmd) => {
                let mut state = app.state.write().await;
                if let Err(e) = command::apply(&mut state, &cmd) {
                    // Echo the rejection to the client so the player sees
                    // *why* (e.g. "insufficient funds: need 200, have 100").
                    // The server stays the authority (ADR 0009, ADR 0011).
                    tracing::warn!("rejected command: {e}");
                    let _ = app.err_tx.send(
                        serde_json::json!({
                            "type": "CmdError",
                            "message": e.to_string()
                        })
                        .to_string(),
                    );
                }
            }
            Err(e) => tracing::warn!("bad command: {e}"),
        }
    }
    out.abort();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A save in the pre-sidings / pre-persistence schema: no `is_siding`
    /// on edges, no `supply_base`/`demand_base` on cities, no top-level
    /// `sidings`/`score_window` — the exact shape of the save the
    /// 2026-12-05 restart rejected as "corrupt".
    const OLD_SCHEMA_SAVE: &str = r#"{
      "map": {
        "id": "default",
        "nodes": [{"id": 0, "pos": [150.0, 1150.0], "city": 0}],
        "edges": [{"id": 0, "a": 0, "b": 1, "length": 300.0, "has_signal": false}],
        "cities": [{"id": 0, "name": "A", "station": 0,
                    "supply": [["Coal", 4]], "demand": [["Food", 2]]}]
      },
      "trains": [], "signals": [], "tick": 1711000, "paused": false,
      "speed": 1.0, "score": 0, "money": 500, "rng_state": 61412
    }"#;

    #[test]
    fn old_schema_save_is_migrated_and_loads() {
        let (state, outcome) = load_state_from_text(OLD_SCHEMA_SAVE);
        assert_eq!(
            outcome,
            LoadOutcome::Migrated,
            "an older-version save must be migrated, not discarded"
        );
        assert_eq!(state.tick, 1711000, "the migrated state must keep its tick");
        assert_eq!(state.money, 500);
        assert_eq!(
            state.map.cities[0].supply_base,
            vec![(train_sim_engine::Goods::Coal, 4)],
            "supply_base defaults to the live supply"
        );
        assert_eq!(state.map.edges[0].is_siding, false);
    }

    #[test]
    fn migrated_save_ticks_deterministically() {
        let (mut a, _) = load_state_from_text(OLD_SCHEMA_SAVE);
        let (mut b, _) = load_state_from_text(OLD_SCHEMA_SAVE);
        // 250 ticks crosses an economy re-roll boundary (tick 200), so the
        // re-roll runs against the migrated baselines.
        for _ in 0..250 {
            Sim::tick(&mut a);
            Sim::tick(&mut b);
        }
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            serde_json::to_string(&b).unwrap(),
            "a migrated state must stay deterministic"
        );
    }

    #[test]
    fn current_schema_save_loads_directly() {
        let mut s = SimState::new_game();
        Sim::tick(&mut s);
        let text = serde_json::to_string(&s).unwrap();
        let (state, outcome) = load_state_from_text(&text);
        assert_eq!(outcome, LoadOutcome::Resumed);
        assert_eq!(state.tick, s.tick);
    }

    #[test]
    fn garbage_save_falls_back_to_fresh_game() {
        let (state, outcome) = load_state_from_text("not a save at all");
        assert_eq!(outcome, LoadOutcome::Fresh);
        assert_eq!(state.tick, 0);
    }

    /// A current-schema save whose trains predate `earned` (the per-train
    /// revenue stat, M2 economic depth): the train objects lack the field,
    /// so it must be migrated with `earned` defaulted to 0 — not discarded
    /// (ADR 0021).
    const PRE_EARNED_SAVE: &str = r#"{
      "map": {
        "id": "default",
        "nodes": [{"id": 0, "pos": [150.0, 1150.0], "city": 0},
                  {"id": 1, "pos": [450.0, 1150.0], "city": null}],
        "edges": [{"id": 0, "a": 0, "b": 1, "length": 300.0,
                   "has_signal": false, "is_siding": false}],
        "cities": [{"id": 0, "name": "A", "station": 0,
                    "supply": [["Coal", 4]], "demand": [["Food", 2]],
                    "supply_base": [["Coal", 4]], "demand_base": [["Food", 2]]}],
        "sidings": []
      },
      "trains": [{"id": 1, "node": 0, "edge": null, "progress": 0.0,
                  "speed": 15.0, "route": [], "route_idx": 0, "cargo": [],
                  "capacity": 8, "held_by_signal": false, "just_arrived": false,
                  "traded_at": null, "in_siding": null}],
      "signals": [], "tick": 4200, "paused": false,
      "speed": 1.0, "score": 12, "money": 620, "rng_state": 61412,
      "score_window": [], "sidings": []
    }"#;

    #[test]
    fn pre_earned_save_migrates_with_zero_earned() {
        let (state, outcome) = load_state_from_text(PRE_EARNED_SAVE);
        assert_eq!(
            outcome,
            LoadOutcome::Migrated,
            "a save without Train.earned must be migrated, not discarded"
        );
        assert_eq!(state.trains.len(), 1);
        assert_eq!(state.trains[0].earned, 0, "earned defaults to 0 on migration");
        assert_eq!(state.money, 620, "the rest of the save must survive");
    }

    #[test]
    fn plausible_but_broken_save_falls_back_to_fresh_game() {
        // Has map + tick, but a broken field: not migratable, not
        // parseable — a genuinely corrupt file.
        let text = r#"{"map": {"id": "x", "nodes": "not an array"}, "tick": 5}"#;
        let (state, outcome) = load_state_from_text(text);
        assert_eq!(outcome, LoadOutcome::Fresh);
        assert_eq!(state.tick, 0);
    }
}
