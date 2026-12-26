# Krikbuzz Live

A mobile-first real-time cricket match centre with live ball-by-ball simulation, gapless WebSocket replay, over predictions & leaderboard, moderated fan chat, AI commentary, innings summaries, and grounded match Q&A.

## Tech Stack

- **Client (`client/`):** React + Vite, React Router, Context & hooks, plain mobile-first CSS, JavaScript
- **Server (`server/`):** Node.js, Express, `ws`, JavaScript
- **Database:** PostgreSQL (`pg`) with SQL migration files (`server/src/db/migrations/`)
- **Auth & Validation:** `bcrypt`, `jsonwebtoken` (24h expiry), `zod`, security headers & sliding-window rate limiting
- **Tests:** Vitest + Supertest (uses in-memory real PostgreSQL via `@electric-sql/pglite` when running locally without Docker)
- **LLM:** Single `server/src/services/llm.js` adapter supporting `gemini` or `groq` via REST (with clean deterministic fallbacks when `LLM_API_KEY` is unset)
- **Local / Deploy stack:** Multi-stage `Dockerfile` + Docker Compose (PostgreSQL 16 + Redis 7 + Node app)

## Quick Start

### With Docker Compose

```bash
cp .env.example .env
# Optional: set LLM_PROVIDER (gemini|groq), LLM_MODEL, and LLM_API_KEY in .env
docker compose up --build
```

App runs at `http://localhost:3000` and WebSocket hub at `ws://localhost:3000/ws?matchId=demo&since=0`.

### Without Docker (Local tests & client build)

```bash
npm install
npm test
npm run build
```

For local dev with PostgreSQL running:

```bash
npm run migrate
npm run seed
npm run dev:server   # API + WS on :3000
npm run dev:client   # Vite dev server on :5173 (proxies /api and /ws)
```

## API Overview

### Public `GET` Routes
- `GET /api/health` — liveness check
- `GET /api/matches` — list matches with live score & open prediction window
- `GET /api/matches/:id` — match detail, batters, bowler, score, target, result
- `GET /api/matches/:id/balls?since=<seq>` — ordered ball history after `seq`
- `GET /api/matches/:id/leaderboard` — all-time match prediction leaderboard
- `GET /api/matches/:id/chat?limit=50` — recent moderated fan chat messages
- `GET /api/matches/:id/summaries` — persisted innings summary highlights

### Auth Routes
- `POST /api/auth/signup` — create fan account (role forced to `fan`)
- `POST /api/auth/login` — authenticate and receive 24h JWT
- `GET /api/auth/me` — current authenticated user (`Bearer` token)

### Authenticated Routes (`Authorization: Bearer <token>`)
- `POST /api/matches/:id/predictions` — submit `{ innings, over, bucket }` before the over starts
- `GET /api/matches/:id/predictions/me` — signed-in fan's predictions & points for this match
- `POST /api/matches/:id/chat` — send moderated chat message (rate-limited, blocks links/spam/abuse)
- `POST /api/matches/:id/ask` — grounded "Ask the Match" Q&A (rate-limited)

### Admin Routes (`role: 'admin'`)
- `POST /api/matches/:id/simulate` — `{ action: 'step' | 'pause' | 'resume' | 'reset' }`
- `DELETE /api/matches/:id/chat/:msgId` — remove a chat message and broadcast deletion

### WebSocket Hub (`/ws?matchId=<id>&since=<seq>`)
No token required for reading. Replays missed `ball` events strictly in ascending `seq` order before streaming live events:
- `ball` — committed delivery with cumulative score
- `commentary` — `{ type: 'commentary', ballSeq, text }`
- `leaderboard` — `{ type: 'leaderboard', leaderboard }`
- `chat` — `{ type: 'chat', message }`
- `chat_deleted` — `{ type: 'chat_deleted', messageId }`
- `summary` — `{ type: 'summary', matchId, game, innings, highlights }`

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP + WS server port |
| `DATABASE_URL` | — | PostgreSQL connection string |
| `JWT_SECRET` | dev secret | Signing secret for 24h JWTs |
| `ADMIN_EMAIL` | `admin@krikbuzz.live` | Seeded admin email |
| `ADMIN_PASSWORD` | `admin12345` | Seeded admin password |
| `LLM_PROVIDER` | `gemini` | `gemini` or `groq` |
| `LLM_MODEL` | provider default | e.g. `gemini-2.0-flash` or `llama-3.1-8b-instant` |
| `LLM_API_KEY` | empty | Optional; deterministic fallbacks are used when unset |
| `REDIS_URL` | empty | Optional Redis connection URL |

## Assumptions

1. The leaderboard is all-time across games of a match (while `game` separates match statistics and per-over predictions between demo loops).
2. All `GET` routes except `/api/auth/me` and `/api/matches/:id/predictions/me` are public; all `POST` routes except `/api/auth/signup` and `/api/auth/login` require `Authorization: Bearer <token>`.
3. `POST /api/matches/:id/simulate` accepts `{ action }` with values `step`, `pause`, `resume`, or `reset` (default: `step`).
4. WebSocket `/ws?matchId=<id>&since=<seq>` requires no token for reading.
5. `over` and `innings` numbering starts at `1`.
6. No byes, leg byes, or free hits are simulated.
7. Over predictions award `10` points for the exact bucket and `3` points for an adjacent bucket (`0-5`, `6-10`, `11+`).

## Build Status

- [x] **Phase 1:** Setup, migrations, health, auth, roles
- [x] **Phase 2:** Simulator, scoring, match and ball APIs
- [x] **Phase 3:** WebSocket hub and replay
- [x] **Phase 4:** Scoreboard and feed UI
- [x] **Phase 5:** Predictions and leaderboard
- [x] **Phase 6:** Chat and moderation (deterministic + optional LLM, rate limit, admin delete, WS broadcast)
- [x] **Phase 7:** Commentary, innings summaries, and grounded Ask (single `llm.js` adapter + deterministic fallbacks)
- [x] **Phase 8:** Polish, security headers, rate limiting, `Dockerfile`, Compose, README
- [x] **Phase 9:** G1 (Redis pub/sub WS bus + optional `app2` Compose profile), G2 (3-highlight innings summaries), strict Ask refusal, 50-client WS test, and Bonus features (offline PWA scorecard, wicket push notifications, voice "Ask the match")
