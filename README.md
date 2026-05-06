# Phaser Multiplayer 2D Game Assignment

This project satisfies the assignment requirements:

- Phaser.js client
- Multiplayer shared room/session
- Real-time movement synchronization
- Synced score and positions
- Join/lobby screen with connected player count
- Projectile object pooling to avoid memory leaks
- Upstash Redis integration for persisted room/score state
- Client deployable on Cloudflare Pages

## 1) Project Structure

```text
phaser/
  client/
    index.html
    package.json
    vite.config.js
    .env.example
    src/
      main.js
      style.css
  server/
    package.json
    .env.example
    src/
      index.js
  package.json
  README.md
```

## 2) Install

Run these commands from the repository root:

```bash
npm run install:all
```

If PowerShell blocks `npm` scripts on your machine, use:

```bash
cmd /c npm run install:all
```

## 3) Configure Environment Variables

### Server env

Copy:

```bash
cp server/.env.example server/.env
```

PowerShell alternative:

```powershell
Copy-Item server/.env.example server/.env
```

Set values in `server/.env`:

```env
PORT=8787
CLIENT_ORIGIN=http://localhost:5173
UPSTASH_REDIS_REST_URL=your_upstash_rest_url
UPSTASH_REDIS_REST_TOKEN=your_upstash_rest_token
```

If you leave Upstash values empty, game still runs locally, but Redis persistence is disabled.

### Client env

Copy:

```bash
cp client/.env.example client/.env
```

PowerShell alternative:

```powershell
Copy-Item client/.env.example client/.env
```

Set value in `client/.env`:

```env
VITE_WS_URL=ws://localhost:8787
```

## 4) Run Locally

Open two terminals:

Terminal 1 (server):

```bash
npm run dev:server
```

Terminal 2 (client):

```bash
npm run dev:client
```

Open `http://localhost:5173`.

## 5) Controls

- Move: `W A S D` or Arrow keys
- Shoot/Tag projectile: Hold `SPACE` or hold left mouse button

## 6) Requirement Mapping

### Networking & synchronization

- Server is authoritative and ticks at 20 Hz.
- Client sends inputs every 50 ms (or on change).
- Server broadcasts snapshots with all player positions, bullets, and scores.
- All clients render the same score and position data.

### Lobby/connection

- Join screen has player name + room ID + Join button.
- Join screen shows a live `Online now` count from server `/health`.
- `room_info` event updates visible room player count on HUD.

### Optimization

- Client pre-allocates a bullet pool (`BULLET_POOL_SIZE`).
- Bullets are recycled (`active/visible` toggled), not continuously created/destroyed.

### Latency handling

- Remote players are smoothed with interpolation (`Phaser.Math.Linear`) toward server targets.

## 7) Assignment Test Cases

### Test 1

Input:
Open game in two tabs/devices, join same room.

Expected output:
Two distinct player characters appear in the same world.

### Test 2

Input:
Player 1 moves right.

Expected output:
Player 2 sees Player 1 move right in real-time.

### Test 3

Input:
Player 1 shoots/tags Player 2.

Expected output:
Score updates on both screens at the same time (next snapshot tick).

## 8) Deployment (Upstash + Cloudflare Pages)

You need 2 deploy targets:

1. WebSocket game server (Node.js) -> any Node host (Render/Railway/Fly/VM)
2. Phaser client -> Cloudflare Pages

Cloudflare Pages serves static frontend, so the WebSocket server is deployed separately.

### A) Create Upstash Redis

1. Create a Redis database in Upstash.
2. Copy:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### B) Deploy server (example: Render)

1. Push repo to GitHub.
2. Create Render Web Service with root directory `server`.
3. Build command:
   - `npm install`
4. Start command:
   - `npm start`
5. Environment variables:
   - `PORT` = `8787` (or omit and use host-provided port)
   - `CLIENT_ORIGIN` = your Cloudflare Pages URL (for CORS), for example `https://your-game.pages.dev`
   - `UPSTASH_REDIS_REST_URL` = from Upstash
   - `UPSTASH_REDIS_REST_TOKEN` = from Upstash
6. After deploy, copy the server URL, for example:
   - `wss://your-server.onrender.com`

### C) Deploy client to Cloudflare Pages

1. Create Cloudflare Pages project connected to same GitHub repo.
2. Set **Root directory** to `client`.
3. Build command:
   - `npm run build`
4. Build output directory:
   - `dist`
5. Add Pages environment variable:
   - `VITE_WS_URL=wss://your-server.onrender.com`
6. Deploy.

Now your frontend is on Cloudflare Pages and persistent state is on Upstash Redis.

## 9) Build command for submission check

From repo root:

```bash
npm run build:client
```
