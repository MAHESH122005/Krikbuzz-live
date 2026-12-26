# Krikbuzz Live — Architecture

## System overview

```text
Mobile/Desktop Browser
  |-- HTTPS REST + JWT --------------------> Express API
  |                                           |-- bcrypt/JWT authentication
  |                                           |-- match, prediction, chat, ask APIs
  |                                           |-- SQLite persistent storage
  |
  |<-- Socket.IO (/ws) ---------------------|  |
  |     ordered ball events + replay          |
                                               |
Ball simulator (3-second interval) ----------> SQLite
  |                                            |
  +----> WebSocket room fan-out --------------> Connected fans

Ask-the-match API --> stored match facts --> optional LLM endpoint
                                      \-----> grounded fallback response
```

## Data model

- `users`: account identity, bcrypt password hash, and server-enforced `fan` / `admin` role.
- `matches`: match identifier, teams, and status.
- `balls`: immutable delivery events with a unique `(match_id, seq)` sequence, innings, over, ball, runs, extras, wicket, legality, and commentary.
- `predictions`: one prediction per user/match/innings/over, with bucket, actual total, and awarded points.
- `chat`: persisted fan messages with author and timestamp.

## Real-time and reconnect design

Every delivery is written to SQLite before it is broadcast. Each match has a Socket.IO room. A client connects with `matchId` and its last seen `since` sequence. The server replays stored events with a greater sequence in ascending order, then streams new events. Clients ignore already-seen sequence numbers. This supports reconnect catch-up without skipping a stored ball.

## Score calculation

The scoreboard is derived from persisted deliveries. Legal balls determine overs; wides/no-balls do not increase the legal-ball count. Runs and wickets are aggregated from the current innings. Run rate is total runs divided by completed legal-ball overs.

## Security and product decisions

- Passwords are hashed with bcrypt; API routes requiring a user validate a signed bearer JWT.
- Only an admin token can call the manual simulator endpoint.
- Prediction uniqueness is enforced by a database constraint; a prediction is rejected after the target over begins.
- Chat requires authentication, caps messages at 300 characters, limits each user to five messages per ten seconds, and rejects messages caught by the moderation guard.
- The optional LLM receives a compact snapshot of stored match data and is instructed not to invent statistics. If no provider is configured or it fails, the app returns a deterministic answer derived from stored data.

## Trade-offs and scaling

SQLite keeps the demo simple and persistent on a single host. For multi-instance production, move to PostgreSQL, use Redis as the Socket.IO adapter/pub-sub layer, add a managed moderation provider, and deploy behind HTTPS. The included simulator is demo data, not an external live cricket data feed.
