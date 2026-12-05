# 0017 — Rejected commands are echoed to the client

- Status: Proposed
- Date: 2026-12-02
- Supersedes: —

## Context
`command::apply` rejects invalid commands (ADR 0011) and the server only
logged the rejection. The player got no feedback: a click that failed
looked like nothing happened. The client's own "can afford" pre-check
duplicated a server rule (ADR 0009) and was stale (it read the last
snapshot, not the authoritative state).

## Decision
When `command::apply` returns a `CmdError`, the server sends the
connected client a `{"type":"CmdError","message":"<CmdError Display>"}`
WebSocket message; the client displays it as a toast. The server remains
the single authority for validation (ADR 0009); the client's local
pre-checks are removed.

## Consequences
- The player sees *why* a command failed ("insufficient funds: need 200,
  have 100") — what ADR 0011's consequences anticipated.
- One extra WS message per rejected command; negligible at 10 Hz.
- The client must ignore `CmdError` messages in its snapshot handler.
- The same echo channel can carry other server notices later.
