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

/// Load the persisted state, or start a fresh game. A missing or corrupt
/// save file never blocks startup: the server logs a warning and starts
/// a new game (the next periodic save overwrites the bad file).
fn load_state() -> SimState {
    let path = save_path();
    match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<SimState>(&text) {
            Ok(state) => {
                tracing::info!("resumed game from {} (tick {})", path.display(), state.tick);
                state
            }
            Err(e) => {
                tracing::warn!("save file {} is corrupt ({e}); starting a new game", path.display());
                SimState::new_game()
            }
        },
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
