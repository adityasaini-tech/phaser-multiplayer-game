import "dotenv/config";
import cors from "cors";
import express from "express";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Redis } from "@upstash/redis";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT ?? 8787);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN ?? "*";

const WORLD_WIDTH = 960;
const WORLD_HEIGHT = 540;
const TICK_RATE = 20;
const TICK_MS = 1000 / TICK_RATE;
const PLAYER_SPEED = 220;
const DASH_SPEED = 380;
const DASH_DURATION_MS = 150;
const DASH_COOLDOWN_MS = 850;
const PLAYER_RADIUS = 16;
const BULLET_SPEED = 420;
const BULLET_RADIUS = 5;
const BULLET_LIFETIME_MS = 1400;
const SHOT_COOLDOWN_MS = 240;
const SPAWN_SHIELD_MS = 1100;
const MAX_BULLETS_PER_ROOM = 250;
const ROOM_IDLE_CLEANUP_MS = 5 * 60 * 1000;
const REDIS_TTL_SECONDS = 60 * 60;

const rooms = new Map();

const redis =
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    ? Redis.fromEnv()
    : null;

const app = express();
app.use(
  cors({
    origin: CLIENT_ORIGIN === "*" ? true : CLIENT_ORIGIN,
  }),
);
app.use(express.json());

app.get("/health", (_req, res) => {
  const connectedPlayers = [...rooms.values()].reduce((sum, room) => sum + room.players.size, 0);
  res.json({
    ok: true,
    transport: "websocket",
    tickRate: TICK_RATE,
    rooms: rooms.size,
    connectedPlayers,
    redisEnabled: Boolean(redis),
    now: Date.now(),
  });
});

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sanitizeRoomId(raw) {
  if (typeof raw !== "string") {
    return "MAIN";
  }
  const value = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  return value.length > 0 ? value.slice(0, 24) : "MAIN";
}

function sanitizePlayerName(raw) {
  if (typeof raw !== "string") {
    return "Player";
  }
  const value = raw.trim().replace(/\s+/g, " ");
  if (value.length === 0) {
    return "Player";
  }
  return value.slice(0, 16);
}

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return null;
  }
}

function sendToSocket(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(JSON.stringify(payload));
}

function broadcastToRoom(room, payload) {
  for (const player of room.players.values()) {
    sendToSocket(player.ws, payload);
  }
}

function makeRoom(roomId) {
  return {
    id: roomId,
    players: new Map(),
    bullets: new Map(),
    nextBulletId: 1,
    lastActiveAt: Date.now(),
    lastPersistAt: 0,
  };
}

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, makeRoom(roomId));
  }
  return rooms.get(roomId);
}

function randomSpawnPoint() {
  return {
    x: Math.floor(60 + Math.random() * (WORLD_WIDTH - 120)),
    y: Math.floor(60 + Math.random() * (WORLD_HEIGHT - 120)),
  };
}

function publicPlayer(player, now) {
  const shieldMs = Math.max(0, player.invulnerableUntil - now);
  return {
    id: player.id,
    name: player.name,
    x: Number(player.x.toFixed(2)),
    y: Number(player.y.toFixed(2)),
    score: player.score,
    isDashing: player.dashUntil > now,
    shieldMs,
  };
}

function publicBullet(bullet) {
  return {
    id: bullet.id,
    ownerId: bullet.ownerId,
    x: Number(bullet.x.toFixed(2)),
    y: Number(bullet.y.toFixed(2)),
  };
}

function buildSnapshot(room, now = Date.now()) {
  return {
    type: "snapshot",
    roomId: room.id,
    serverTime: now,
    playerCount: room.players.size,
    players: [...room.players.values()].map((player) => publicPlayer(player, now)),
    bullets: [...room.bullets.values()].map(publicBullet),
  };
}

function sendRoomInfo(room) {
  broadcastToRoom(room, {
    type: "room_info",
    roomId: room.id,
    playerCount: room.players.size,
  });
}

function roomStateRedisKey(roomId) {
  return `phaser:room:${roomId}:state`;
}

function roomScoreRedisKey(roomId) {
  return `phaser:room:${roomId}:scores`;
}

async function persistRoomSnapshot(room) {
  if (!redis) {
    return;
  }

  const now = Date.now();
  const payload = {
    roomId: room.id,
    updatedAt: now,
    players: [...room.players.values()].map((player) => publicPlayer(player, now)),
  };

  try {
    await redis.set(roomStateRedisKey(room.id), JSON.stringify(payload));
    await redis.expire(roomStateRedisKey(room.id), REDIS_TTL_SECONDS);
  } catch (error) {
    console.error("Redis snapshot persist failed:", error.message);
  }
}

async function persistRoomScores(room) {
  if (!redis) {
    return;
  }
  const scoreObject = {};
  for (const player of room.players.values()) {
    scoreObject[player.id] = player.score;
  }

  try {
    if (Object.keys(scoreObject).length > 0) {
      await redis.hset(roomScoreRedisKey(room.id), scoreObject);
      await redis.expire(roomScoreRedisKey(room.id), REDIS_TTL_SECONDS);
    }
  } catch (error) {
    console.error("Redis score persist failed:", error.message);
  }
}

function applyInputToPlayer(player, dtSeconds, now) {
  if (player.input.dash && now - player.lastDashAt >= DASH_COOLDOWN_MS) {
    player.lastDashAt = now;
    player.dashUntil = now + DASH_DURATION_MS;
  }

  const speed = player.dashUntil > now ? DASH_SPEED : PLAYER_SPEED;
  const horizontal = (player.input.right ? 1 : 0) - (player.input.left ? 1 : 0);
  const vertical = (player.input.down ? 1 : 0) - (player.input.up ? 1 : 0);
  const hasMoveInput = horizontal !== 0 || vertical !== 0;
  const magnitude = hasMoveInput ? Math.hypot(horizontal, vertical) : 1;

  const velocityX = hasMoveInput ? (horizontal / magnitude) * speed : 0;
  const velocityY = hasMoveInput ? (vertical / magnitude) * speed : 0;

  player.x = clamp(player.x + velocityX * dtSeconds, PLAYER_RADIUS, WORLD_WIDTH - PLAYER_RADIUS);
  player.y = clamp(player.y + velocityY * dtSeconds, PLAYER_RADIUS, WORLD_HEIGHT - PLAYER_RADIUS);
}

function spawnBullet(room, player) {
  if (room.bullets.size >= MAX_BULLETS_PER_ROOM) {
    return;
  }

  const id = `${room.id}-${room.nextBulletId++}`;
  const angle = Number.isFinite(player.input.aimAngle) ? player.input.aimAngle : 0;
  const spawnOffset = PLAYER_RADIUS + 8;

  room.bullets.set(id, {
    id,
    ownerId: player.id,
    x: player.x + Math.cos(angle) * spawnOffset,
    y: player.y + Math.sin(angle) * spawnOffset,
    vx: Math.cos(angle) * BULLET_SPEED,
    vy: Math.sin(angle) * BULLET_SPEED,
    remainingMs: BULLET_LIFETIME_MS,
  });
}

function handleBulletHits(room, bullet, now) {
  const hitDistance = PLAYER_RADIUS + BULLET_RADIUS;
  const hitDistanceSq = hitDistance * hitDistance;

  for (const target of room.players.values()) {
    if (target.id === bullet.ownerId) {
      continue;
    }
    if (target.invulnerableUntil > now) {
      continue;
    }

    const dx = target.x - bullet.x;
    const dy = target.y - bullet.y;
    if (dx * dx + dy * dy <= hitDistanceSq) {
      const shooter = room.players.get(bullet.ownerId);
      if (shooter) {
        shooter.score += 1;
      }
      const spawn = randomSpawnPoint();
      target.x = spawn.x;
      target.y = spawn.y;
      target.invulnerableUntil = now + SPAWN_SHIELD_MS;
      return true;
    }
  }

  return false;
}

function updateRoom(room, now) {
  const dtSeconds = TICK_MS / 1000;

  for (const player of room.players.values()) {
    applyInputToPlayer(player, dtSeconds, now);

    if (player.input.shoot && now - player.lastShotAt >= SHOT_COOLDOWN_MS) {
      player.lastShotAt = now;
      spawnBullet(room, player);
    }
  }

  let anyScoreChanged = false;
  for (const bullet of room.bullets.values()) {
    bullet.x += bullet.vx * dtSeconds;
    bullet.y += bullet.vy * dtSeconds;
    bullet.remainingMs -= TICK_MS;

    const outOfBounds =
      bullet.x < -20 ||
      bullet.y < -20 ||
      bullet.x > WORLD_WIDTH + 20 ||
      bullet.y > WORLD_HEIGHT + 20;

    let shouldRemove = outOfBounds || bullet.remainingMs <= 0;
    if (!shouldRemove) {
      const didHit = handleBulletHits(room, bullet, now);
      if (didHit) {
        anyScoreChanged = true;
        shouldRemove = true;
      }
    }

    if (shouldRemove) {
      room.bullets.delete(bullet.id);
    }
  }

  if (anyScoreChanged) {
    void persistRoomScores(room);
  }

  if (now - room.lastPersistAt >= 2000) {
    room.lastPersistAt = now;
    void persistRoomSnapshot(room);
  }
}

function removePlayerFromRoom(ws) {
  if (!ws.session) {
    return;
  }

  const { roomId, playerId } = ws.session;
  const room = rooms.get(roomId);
  if (!room) {
    ws.session = null;
    return;
  }

  room.players.delete(playerId);
  room.lastActiveAt = Date.now();
  ws.session = null;

  if (room.players.size === 0) {
    room.lastActiveAt = Date.now();
  } else {
    sendRoomInfo(room);
    broadcastToRoom(room, buildSnapshot(room));
    void persistRoomSnapshot(room);
  }
}

function handleJoin(ws, payload) {
  if (ws.session) {
    sendToSocket(ws, { type: "error", message: "You are already in a room." });
    return;
  }

  const roomId = sanitizeRoomId(payload?.roomId);
  const name = sanitizePlayerName(payload?.name);
  const room = getOrCreateRoom(roomId);
  const playerId = randomUUID();
  const spawn = randomSpawnPoint();

  room.players.set(playerId, {
    id: playerId,
    ws,
    name,
    x: spawn.x,
    y: spawn.y,
    score: 0,
    input: {
      up: false,
      down: false,
      left: false,
      right: false,
      shoot: false,
      dash: false,
      aimAngle: 0,
    },
    lastShotAt: 0,
    lastDashAt: 0,
    dashUntil: 0,
    invulnerableUntil: Date.now() + SPAWN_SHIELD_MS,
  });

  room.lastActiveAt = Date.now();
  ws.session = { roomId, playerId };

  sendToSocket(ws, {
    type: "joined",
    playerId,
    roomId,
    world: { width: WORLD_WIDTH, height: WORLD_HEIGHT },
  });

  sendRoomInfo(room);
  broadcastToRoom(room, buildSnapshot(room));
  void persistRoomSnapshot(room);
}

function handleInput(ws, payload) {
  if (!ws.session) {
    return;
  }

  const room = rooms.get(ws.session.roomId);
  if (!room) {
    return;
  }

  const player = room.players.get(ws.session.playerId);
  if (!player) {
    return;
  }

  player.input.up = Boolean(payload?.up);
  player.input.down = Boolean(payload?.down);
  player.input.left = Boolean(payload?.left);
  player.input.right = Boolean(payload?.right);
  player.input.shoot = Boolean(payload?.shoot);
  player.input.dash = Boolean(payload?.dash);

  if (Number.isFinite(payload?.aimAngle)) {
    player.input.aimAngle = payload.aimAngle;
  }

  room.lastActiveAt = Date.now();
}

function handleClientMessage(ws, raw) {
  const message = safeJsonParse(raw);
  if (!message || typeof message.type !== "string") {
    sendToSocket(ws, { type: "error", message: "Invalid message format." });
    return;
  }

  if (message.type === "join") {
    handleJoin(ws, message.payload);
    return;
  }

  if (message.type === "input") {
    handleInput(ws, message.payload);
  }
}

wss.on("connection", (ws) => {
  sendToSocket(ws, { type: "welcome", message: "Connected to game server." });

  ws.on("message", (data) => handleClientMessage(ws, data));

  ws.on("close", () => {
    removePlayerFromRoom(ws);
  });

  ws.on("error", () => {
    removePlayerFromRoom(ws);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.players.size === 0 && now - room.lastActiveAt > ROOM_IDLE_CLEANUP_MS) {
      rooms.delete(room.id);
      continue;
    }

    if (room.players.size === 0) {
      continue;
    }

    updateRoom(room, now);
    broadcastToRoom(room, buildSnapshot(room));
  }
}, TICK_MS);

httpServer.listen(PORT, () => {
  console.log(`Multiplayer server listening on http://localhost:${PORT}`);
  if (!redis) {
    console.log(
      "Upstash Redis disabled (set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to enable persistence).",
    );
  } else {
    console.log("Upstash Redis enabled.");
  }
});
