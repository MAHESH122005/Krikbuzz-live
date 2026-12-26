# Krikbuzz Live — Round 2 Submission

A mobile-first real-time cricket match centre with authentication, persistent ball-by-ball storage, WebSocket replay, over predictions, leaderboard, moderated fan chat and data-grounded AI Q&A/commentary.

## Stack
- Node.js + Express REST API
- SQLite (`better-sqlite3`) persistent storage
- Socket.IO WebSocket transport at `/ws`
- Vanilla responsive HTML/CSS/JavaScript client
- JWT bearer authentication + bcrypt password hashing
- Optional OpenAI-compatible LLM endpoint; deterministic data-grounded fallback works without an API key

## Requirements
Node.js 20+ and npm.

## Run locally
```bash
cp .env.example .env
npm install
npm start
```
Open http://localhost:4000. The simulator creates a live `demo` match and stores a delivery approximately every 3 seconds. It continues while the server is running.

## Demo accounts
- Fan: `fan@krikbuzz.local` / `Fan@12345`
- Admin: `admin@krikbuzz.local` / `Admin@12345`

Change both passwords and `JWT_SECRET` before public deployment. Admin-only simulator endpoint: `POST /api/matches/demo/simulate` with admin bearer token.

## Required API contract
- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` → `{email,password,name}`; creates fan and returns bearer token
- `POST /api/auth/login` → `{email,password}`; returns bearer token and user
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → missed balls in ascending sequence plus scoreboard
- Socket.IO at path `/ws`, query `matchId=<id>&since=<seq>`; emits `connected`, then replays missed `ball` events in order, then live `ball` events
- `POST /api/matches/:id/predictions` → `{innings,over,bucket}` where bucket is `0-5`, `6-10`, or `11+`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` → `{text}`; max 5 messages per 10 seconds, abusive text returns HTTP 422
- `POST /api/matches/:id/ask` → `{question}`; answer is grounded in stored score and recent balls
- `POST /api/matches/:id/simulate` → admin only

## Functional notes
1. Ball records have monotonically increasing `seq`; SQLite enforces unique `(match_id, seq)`.
2. Legal-ball count excludes wides/no-balls; scoreboard calculates overs from legal deliveries only.
3. Reconnecting clients pass their last sequence and receive every later stored ball before live events.
4. Predictions are unique per user, match, innings and over. They are rejected after the target over starts.
5. Prediction points are settled automatically when the sixth legal ball of an over is recorded: 10 points for the exact bucket, 3 for an adjacent bucket, and 0 otherwise. The leaderboard displays accumulated points.
6. Chat is authenticated, persisted, rate-limited and includes a moderation guard. Replace/extend the sample keyword rule with a provider moderation model for production.
7. AI commentary is generated from each ball's actual data. Ask-the-match receives a compact JSON context; the optional LLM is instructed not to invent stats. Without provider configuration, a safe deterministic response is returned.
8. Demo data is simulated, not a live external cricket feed.

## Optional LLM
Set `LLM_API_URL`, `LLM_API_KEY`, and `LLM_MODEL` in `.env` to an OpenAI-compatible `/chat/completions` endpoint. Never commit API keys.

## Tests
```bash
npm test
```

## Submission checklist
- [ ] `npm install` and `npm start` work on the evaluator's machine
- [ ] `/api/health` returns status ok
- [ ] Signup/login and role enforcement verified
- [ ] Demo match continuously emits balls
- [ ] Reconnect with `since` replays missed sequence numbers in order
- [ ] Chat rate limit and moderation responses verified
- [ ] Prediction locking/duplicate prevention verified
- [ ] README, architecture and test evidence included
- [ ] Add screenshots of running UI and terminal/API tests to your submission

## Architecture
Browser → Express REST API (JWT) → SQLite
Browser ← Socket.IO `/ws` ← persisted ball events
Simulator → SQLite ball insert → WebSocket fan-out
Ask endpoint → stored match facts → optional LLM / grounded fallback

## Important production hardening
Use HTTPS, rotate secrets, configure CORS to the deployed origin, add persistent moderation provider, settle prediction points at over close, and use Redis adapter + shared database for multi-instance WebSocket fan-out.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, reconnect strategy, security decisions and scaling trade-offs.
