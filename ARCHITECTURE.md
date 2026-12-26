# Krikbuzz Live — Architecture

This document describes the architecture, data flow, reliability guarantees, AI guardrails, and scaling model of **Krikbuzz Live** as implemented in this repository.

---

## 1. High-Level System Overview

```mermaid
flowchart TB
  subgraph Client["React + Vite PWA Client (client/)"]
    UI["Mobile-first UI (Matches, Scoreboard, Feed, Predict, Leaderboard, Chat, Ask)"]
    WSClient["useMatchSocket hook (auto-reconnect + gap detection)"]
    SW["Service Worker (sw.js) + Manifest (offline scorecard & wicket alerts)"]
  end

  subgraph Server["Node.js + Express + ws Server (server/)"]
    API["REST API (auth, matches, predictions, chat, ask, simulate, summaries)"]
    Hub["WebSocket Hub (/ws?matchId=<id>&since=<seq>)"]
    Sim["Match Simulator (demo match, 2s/ball, endless loop)"]
    Hooks["Post-commit Hooks (commentary, innings summaries, leaderboard)"]
    LLM["LLM Adapter (llm.js: Gemini / Groq + deterministic fallbacks)"]
  end

  subgraph Data["State & Scaling"]
    PG[("PostgreSQL 16 (or embedded PGlite for start:local)")]
    Redis[("Redis 7 Pub/Sub (optional G1 multi-instance bus)")]
  end

  UI -->|HTTPS / REST + Bearer JWT| API
  WSClient <-->|WSS /ws| Hub
  UI --> SW
  API --> PG
  Sim -->|TX: SELECT FOR UPDATE| PG
  Sim -->|post-commit event| Hub
  Sim -->|post-commit event| Hooks
  Hooks --> LLM
  Hooks --> PG
  Hooks --> Hub
  API --> LLM
  Hub <-->|PUBLISH / SUBSCRIBE| Redis
```

**Single-origin serving:** In production (and `npm run start:local`), Express serves the built React app from `client/dist`, mounts REST routes under `/api/*`, and upgrades WebSocket connections on `/ws` over the same port (`3000`).

---

## 2. Repository Structure

```text
client/
  public/
    icon.svg             # App icon
    manifest.json        # PWA manifest
    sw.js                # Offline scorecard cache & notification click handler
  src/
    api/client.js        # Fetch wrapper with Bearer token handling
    hooks/
      useAuth.jsx        # Session context (/api/auth/me, login, signup, logout)
      useMatchSocket.js  # WS client with exponential backoff & seq gap reconnect
    pages/
      Matches.jsx        # Live match directory
      MatchCentre.jsx    # Sticky scoreboard, tabs, offline banner, wicket alerts
      Login.jsx / Signup.jsx
    components/
      Scoreboard.jsx     # Live score, RR, batters/bowler, admin controls, alerts toggle
      BallFeed.jsx       # Reverse-chronological ball feed with commentary
      Predictions.jsx    # Next-over bucket picker (0-5, 6-10, 11+)
      Leaderboard.jsx    # Live match prediction standings
      Chat.jsx           # Moderated real-time fan chat + admin remove
      AskMatch.jsx       # Grounded Q&A + voice input (Web Speech API)
      InningsSummary.jsx # 3-highlight innings summary card

server/
  src/
    index.js             # Production entry point (Postgres + optional Redis + hooks)
    startLocal.js        # Zero-Docker local runner (serialized embedded PGlite)
    app.js               # Express app, security headers, CORS, rate limiting, routes
    config.js            # Environment loader (.env)
    db/
      migrations/001_initial_schema.sql
      migrate.js / pool.js / seed.js
    middleware/
      auth.js            # JWT verification (24h expiry)
      requireRole.js     # Server-side role enforcement ('fan' | 'admin')
      validate.js        # Zod request validation
      rateLimit.js       # Sliding-window rate limiter (chat, ask, auth)
      errors.js          # Structured JSON error handling
    routes/
      health.js / auth.js / matches.js / predictions.js / simulate.js / chat.js / ask.js
    sim/
      teams.js           # Fictional 11-player squads for demo match
      simulator.js       # Transactional delivery engine & hooks
    services/
      scoring.js         # Outcome weights, overs (legal balls only), RR, serialization
      predictions.js     # Atomic lock/insert, over-end scoring (10 / 3 / 0), leaderboard
      moderation.js      # Deterministic rules + optional LLM moderation (HTTP 422)
      chat.js            # Persistence & retrieval of fan chat messages
      llm.js             # Single Gemini/Groq REST adapter with timeout & null fallback
      commentary.js      # Async post-commit 1-line ball commentary
      summaries.js       # 3-highlight innings summary generation & storage
      ask.js             # Grounded Q&A with strict out-of-scope refusal
    ws/
      hub.js             # Room fan-out, buffered gapless replay, 30s heartbeat
      redisBus.js        # Zero-dependency RESP2 Redis pub/sub bus (+ in-memory test bus)
  tests/
    helpers/testDb.js    # Fresh PGlite instance per suite
    phase1–phase9.test.js
```

---

## 3. Database Schema (PostgreSQL)

Defined in [001_initial_schema.sql](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/db/migrations/001_initial_schema.sql):

| Table | Purpose & Key Constraints |
| --- | --- |
| `schema_migrations` | Tracks applied SQL migration filenames for idempotent startup. |
| `users` | `email` (UNIQUE), `name`, `password_hash` (`bcrypt`), `role` (`CHECK IN ('fan', 'admin')`). |
| `matches` | Single row per match (`demo`), storing `status`, `game`, `innings`, monotonic `last_seq`, and live `state` (`JSONB`). |
| `players` | 11-player squads per team with `batting_order` and `is_bowler` flag. |
| `balls` | Primary key `(match_id, seq)` — every delivery with `game`, `innings`, `over_no`, `ball_in_over`, `is_legal`, batter/bowler IDs, runs, extras, wicket, cumulative `score` JSONB, and async `commentary`. |
| `predictions` | Unique `(match_id, user_id, game, innings, over_no)` — prevents double predictions at the DB layer; `bucket` in `('0-5', '6-10', '11+')`; `points` is `NULL` until scored. |
| `chat_messages` | Indexed `(match_id, id DESC)` for fast tail reads of moderated fan chat. |
| `innings_summaries` | Primary key `(match_id, game, innings)` storing `highlights` (`JSONB` array of 3 strings). |

**Monotonic `seq` across games:** When a demo match finishes or is reset, `game` increments and `state` resets to Innings 1, while `last_seq` **never resets**. Reconnecting clients always have an unambiguous cursor.

---

## 4. Transactional Integrity & Concurrency

### Simulator Delivery Transaction ([simulator.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/sim/simulator.js))
Every delivery executes inside a single PostgreSQL transaction:
1. `SELECT * FROM matches WHERE id = $1 FOR UPDATE` locks the match row.
2. Computes bowler selection (no consecutive overs, max 4 overs per bowler), strike rotation, wicket/incoming batter, legal ball count, and cumulative score.
3. Increments `last_seq` and inserts into `balls`.
4. Updates `matches.state.startedOver` on the very first delivery of an over (including illegal wides/no-balls), immediately locking predictions for that over.
5. If the over or innings ends, runs registered `onOverFinished` hooks inside the same transaction to score pending predictions (`10` exact, `3` adjacent, `0` otherwise).
6. Commits, **then** emits `onBallCommitted` so WebSocket clients never receive an uncommitted ball.

### Prediction Locking ([predictions.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/services/predictions.js))
`POST /api/matches/:id/predictions` locks the exact same `matches` row with `SELECT ... FOR UPDATE`. Because both the simulator and prediction insert serialize on the same row lock, a late pick cannot slip through after an over's first delivery.

---

## 5. Gapless WebSocket Replay & Real-Time Fan-Out

Mounted at `/ws?matchId=<id>&since=<seq>` (no token required for reading).

```mermaid
sequenceDiagram
  participant C as Client (lastSeq = 10)
  participant H as WS Hub (hub.js)
  participant DB as PostgreSQL

  C->>H: Connect /ws?matchId=demo&since=10
  Note over H: 1. Add client to room with replaying=true & empty buffer
  H->>DB: SELECT * FROM balls WHERE match_id='demo' AND seq > 10 ORDER BY seq ASC
  par Live ball committed during DB query
    H->>H: Buffer live ball seq=13 in client.buffer
  end
  DB-->>H: Rows seq=11, seq=12
  H-->>C: Send ball seq=11, seq=12 (lastSentSeq=12)
  Note over H: 2. Sort & flush buffered balls with seq > 12
  H-->>C: Send buffered ball seq=13 (lastSentSeq=13)
  Note over H: 3. Set replaying=false (direct live mode)
  H-->>C: Send live ball seq=14
```

**Client safety net ([useMatchSocket.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/client/src/hooks/useMatchSocket.js)):**
- Tracks `lastSeqRef` and drops any duplicate with `seq <= lastSeq`.
- If a sequence gap is detected (`seq > lastSeq + 1`), closes and reconnects from `lastSeq` with exponential backoff (`500ms` → `10s` max).
- Server pings every `30s` and terminates unresponsive sockets.

**WebSocket Event Types:** `ball`, `commentary`, `leaderboard`, `chat`, `chat_deleted`, `summary`, `error`.

---

## 6. AI Architecture & Guardrails

All AI calls flow through a single adapter: [llm.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/services/llm.js), supporting `gemini` and `groq` via `LLM_PROVIDER`, `LLM_MODEL`, and `LLM_API_KEY`. Every feature degrades gracefully to grounded deterministic logic when the API key is unset or the provider times out.

| Feature | How It Works | Guardrail Against Hallucination / Blocking |
| --- | --- | --- |
| **Ball commentary** (`commentary.js`) | Runs asynchronously post-commit; persists to `balls.commentary`; broadcasts `{ type: 'commentary', ballSeq, text }`. | Never blocks `ball` fan-out. Prompt contains only the single delivery's facts (`max 22 words`). |
| **Ask the Match** (`ask.js`) | Builds a fresh factual JSON snapshot from `matches`, `balls`, `players`, and `innings_summaries` per request. | Strict grounding system prompt; fallback explicitly **refuses** out-of-scope questions (weather, toss, umpires, stadium, injuries, etc.). |
| **Innings summary** (`summaries.js`) | Triggered by `onInningsFinished`; computes exact DB aggregates; stores in `innings_summaries`; broadcasts `summary`. | Always capped to **3 factual highlights**. |
| **Chat moderation** (`moderation.js`) | Runs deterministic blocklist/obfuscation/link/spam/caps check first, then optional LLM classification. | Blocked messages return **HTTP `422`** and are never stored or broadcast. If LLM fails/times out, deterministic result stands. |

---

## 7. Security & Rate Limiting

- **Auth:** `bcrypt` password hashing (10 rounds), HS256 JWT (`24h` expiry). Signup strips client-supplied `role` and forces `'fan'`.
- **RBAC:** `requireRole('admin')` protects `POST /api/matches/:id/simulate` and `DELETE /api/matches/:id/chat/:msgId`.
- **Validation:** `zod` schemas on every write endpoint; malformed JSON returns `400`; body limit capped at `64kb`.
- **Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`.
- **Rate Limits:** Chat (`5 / 10s` per user → `429`), Ask (`6 / 15s` per user → `429`), Auth (`60 / 60s` per IP → `429`).

---

## 8. Horizontal Scaling (G1) & 100k Fans Walkthrough

### Multi-Instance WS Hub ([redisBus.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/ws/redisBus.js))
When `REDIS_URL` is configured, each server instance attaches a zero-dependency RESP2 pub/sub bus (`PUBLISH` + `SUBSCRIBE` sockets):
- Local `broadcast()` delivers immediately to connected room sockets **and** publishes to `krikbuzz:match:events` with an `instanceId`.
- Peer instances receive the event, ignore messages matching their own `instanceId` (no echo loop), and fan out to their local room sockets.
- Run locally with `docker compose --profile scale up --build` (`app` on `:3000`, `app2` on `:3001`, shared `postgres` + `redis`).

### What Breaks First at 100,000 Concurrent Fans
1. **Single-process WebSocket memory / event loop / FD limits:** Partition sockets across multiple WS gateway instances behind an L4/L7 load balancer connected via Redis pub/sub (or dedicated fan-out broker).
2. **Reconnect storm hitting PostgreSQL (`since=0`):** Cap replay queries with a bounded window + cached match snapshot in Redis, add read replicas, and jitter client reconnect backoff.
3. **In-memory rate limiting:** Replace [rateLimit.js](file:///c:/Users/alaga/OneDrive/Desktop/skill%20ai/server/src/middleware/rateLimit.js) with Redis-backed sliding windows so limits stay consistent across instances.
4. **LLM API rate limits / cost:** Commentary is already generated once per ball (shared by all fans, never per viewer), and Ask/chat can add Redis response caching and per-user quotas.
5. **Static asset bandwidth:** Serve `client/dist` via a CDN while routing only `/api/*` and `/ws` to app servers.
