import Phaser from "phaser";
import "./style.css";

const DEFAULT_WORLD_WIDTH = 960;
const DEFAULT_WORLD_HEIGHT = 540;
const BULLET_POOL_SIZE = 280;
const INPUT_SEND_INTERVAL_MS = 33;
const LOBBY_HEALTH_POLL_INTERVAL_MS = 3000;

const WS_URL = import.meta.env.VITE_WS_URL ?? "ws://localhost:8787";
const HEALTH_URL = (() => {
  try {
    const parsed = new URL(WS_URL);
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = "/health";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
})();

const ui = {
  joinScreen: document.querySelector("#join-screen"),
  joinForm: document.querySelector("#join-form"),
  nameInput: document.querySelector("#name-input"),
  roomInput: document.querySelector("#room-input"),
  globalCount: document.querySelector("#global-count"),
  statusLine: document.querySelector("#status-line"),
  hud: document.querySelector("#hud"),
  roomLabel: document.querySelector("#room-label"),
  playerCount: document.querySelector("#player-count"),
  scoreboard: document.querySelector("#scoreboard"),
};

const netState = {
  socket: null,
  joined: false,
  roomId: null,
  localPlayerId: null,
  scene: null,
  healthPollTimer: null,
};

function setStatus(message, isError = false) {
  ui.statusLine.textContent = message;
  ui.statusLine.style.color = isError ? "#ffa982" : "#7de3ff";
}

function setPlayerCount(count) {
  ui.playerCount.textContent = `Players: ${count}`;
}

function setGlobalCount(text) {
  ui.globalCount.textContent = text;
}

function setInGameUiVisible(visible) {
  ui.hud.classList.toggle("hidden", !visible);
  ui.scoreboard.classList.toggle("hidden", !visible);
  ui.joinScreen.classList.toggle("hidden", visible);
}

async function refreshLobbyHealth() {
  if (!HEALTH_URL) {
    setGlobalCount("Online now: unavailable");
    return;
  }

  try {
    const response = await fetch(HEALTH_URL, { cache: "no-store" });
    if (!response.ok) {
      throw new Error("health fetch failed");
    }
    const health = await response.json();
    const connectedPlayers = Number.isFinite(health.connectedPlayers) ? health.connectedPlayers : "-";
    setGlobalCount(`Online now: ${connectedPlayers}`);
  } catch {
    setGlobalCount("Online now: -");
  }
}

function startLobbyHealthPolling() {
  void refreshLobbyHealth();
  if (netState.healthPollTimer) {
    clearInterval(netState.healthPollTimer);
  }
  netState.healthPollTimer = setInterval(() => {
    void refreshLobbyHealth();
  }, LOBBY_HEALTH_POLL_INTERVAL_MS);
}

function renderScoreboard(players) {
  const sorted = [...players].sort((a, b) => b.score - a.score);
  const lines = sorted
    .map((player) => {
      const you = player.id === netState.localPlayerId ? " (You)" : "";
      return `
        <div class="entry">
          <span>${player.name}${you}</span>
          <strong>${player.score}</strong>
        </div>
      `;
    })
    .join("");

  ui.scoreboard.innerHTML = `<h2>Scoreboard</h2>${lines || "<div>No players</div>"}`;
}

function sendMessage(payload) {
  if (!netState.socket || netState.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  netState.socket.send(JSON.stringify(payload));
}

class ArenaScene extends Phaser.Scene {
  constructor() {
    super("arena");
    this.worldWidth = DEFAULT_WORLD_WIDTH;
    this.worldHeight = DEFAULT_WORLD_HEIGHT;
    this.playerNodes = new Map();
    this.bulletNodes = new Map();
    this.bulletPool = null;
    this.aimGuide = null;
    this.aimDot = null;
    this.lastSentInput = null;
    this.lastInputSentAt = 0;
  }

  create() {
    this.createTextures();
    this.drawArena();
    this.setupInput();
    this.setupBulletPool();
    this.setupAimGuide();
    netState.scene = this;
  }

  createTextures() {
    for (const key of ["player-local", "player-remote", "bullet"]) {
      if (this.textures.exists(key)) {
        this.textures.remove(key);
      }
    }

    const g = this.make.graphics({ x: 0, y: 0, add: false });

    const makeFallbackTextures = () => {
      g.clear();
      g.fillStyle(0x3ce886, 1);
      g.fillCircle(16, 16, 16);
      g.generateTexture("player-local", 32, 32);

      g.clear();
      g.fillStyle(0x5bb7ff, 1);
      g.fillCircle(16, 16, 16);
      g.generateTexture("player-remote", 32, 32);

      g.clear();
      g.fillStyle(0xff8e3b, 1);
      g.fillCircle(5, 5, 5);
      g.generateTexture("bullet", 10, 10);
    };

    const drawFunnyPlayerTexture = (key, bodyColor, cheekColor, antennaColor) => {
      g.clear();

      g.fillStyle(0x000000, 0.22);
      g.fillEllipse(24, 38, 22, 8);

      g.fillStyle(bodyColor, 1);
      g.fillCircle(24, 24, 16);
      g.lineStyle(2, 0xffffff, 0.34);
      g.strokeCircle(24, 24, 16);

      g.fillStyle(0xffffff, 1);
      g.fillCircle(18, 20, 4.1);
      g.fillCircle(30, 20, 4.1);
      g.fillStyle(0x142034, 1);
      g.fillCircle(19, 21, 1.8);
      g.fillCircle(31, 21, 1.8);

      g.fillStyle(cheekColor, 0.6);
      g.fillCircle(14, 27, 2.8);
      g.fillCircle(34, 27, 2.8);

      g.lineStyle(2, 0x15283b, 0.9);
      g.beginPath();
      g.arc(24, 27, 7, Phaser.Math.DegToRad(20), Phaser.Math.DegToRad(160), false);
      g.strokePath();

      g.fillStyle(antennaColor, 0.95);
      g.fillCircle(24, 6, 3.3);
      g.lineStyle(2, 0xffffff, 0.72);
      g.beginPath();
      g.moveTo(24, 10);
      g.lineTo(24, 14);
      g.strokePath();

      g.fillStyle(0xffffff, 0.22);
      g.fillEllipse(19, 16, 8, 5);

      g.generateTexture(key, 48, 48);
    };

    try {
      drawFunnyPlayerTexture("player-local", 0x45ec96, 0xff91bc, 0xfff07a);
      drawFunnyPlayerTexture("player-remote", 0x63beff, 0xffb07f, 0xeff8ff);

      g.clear();
      g.fillStyle(0xff9a3b, 1);
      g.fillCircle(6, 6, 5);
      g.fillStyle(0xfff4cf, 0.95);
      g.fillCircle(4, 4, 2.1);
      g.generateTexture("bullet", 12, 12);
    } catch (error) {
      console.error("Fancy texture generation failed, using fallback textures:", error);
      makeFallbackTextures();
    }

    g.destroy();
  }

  setupInput() {
    this.cursors = this.input.keyboard.createCursorKeys();
    this.keys = this.input.keyboard.addKeys("W,A,S,D,SPACE,SHIFT");
    this.input.keyboard.addCapture("UP,DOWN,LEFT,RIGHT,W,A,S,D,SPACE,SHIFT");
  }

  setupAimGuide() {
    this.aimGuide = this.add.graphics().setDepth(4);
    this.aimDot = this.add.circle(0, 0, 3, 0x9ce6ff, 0.8).setDepth(4).setVisible(false);
  }

  setupBulletPool() {
    this.bulletPool = this.add.group({
      classType: Phaser.GameObjects.Image,
      maxSize: BULLET_POOL_SIZE,
    });

    for (let i = 0; i < BULLET_POOL_SIZE; i += 1) {
      const bullet = this.bulletPool.create(-1000, -1000, "bullet");
      bullet.setActive(false).setVisible(false).setDepth(5);
    }
  }

  drawArena() {
    if (this.arenaBackground) {
      this.arenaBackground.destroy();
    }
    if (this.grid) {
      this.grid.destroy();
    }
    if (this.bounds) {
      this.bounds.destroy();
    }

    this.arenaBackground = this.add
      .rectangle(this.worldWidth / 2, this.worldHeight / 2, this.worldWidth, this.worldHeight, 0x081624)
      .setDepth(0);

    this.grid = this.add.graphics().setDepth(1);
    this.grid.lineStyle(1, 0x1f3c54, 0.65);
    for (let x = 0; x <= this.worldWidth; x += 48) {
      this.grid.lineBetween(x, 0, x, this.worldHeight);
    }
    for (let y = 0; y <= this.worldHeight; y += 48) {
      this.grid.lineBetween(0, y, this.worldWidth, y);
    }

    this.bounds = this.add
      .rectangle(this.worldWidth / 2, this.worldHeight / 2, this.worldWidth - 2, this.worldHeight - 2)
      .setDepth(2)
      .setStrokeStyle(2, 0x58d5ff, 0.42)
      .setFillStyle(0x000000, 0);

    this.cameras.main.setBounds(0, 0, this.worldWidth, this.worldHeight);
    this.cameras.main.centerOn(this.worldWidth / 2, this.worldHeight / 2);
  }

  configureWorld(width, height) {
    this.worldWidth = width;
    this.worldHeight = height;
    this.drawArena();
  }

  createPlayerNode(player) {
    const isLocal = player.id === netState.localPlayerId;
    const baseScale = isLocal ? 1.08 : 1;
    const body = this.add
      .image(player.x, player.y, isLocal ? "player-local" : "player-remote")
      .setScale(baseScale)
      .setDepth(6);
    const label = this.add
      .text(player.x, player.y - 28, player.name, {
        fontFamily: "Space Grotesk",
        fontSize: "13px",
        color: "#e8fcff",
        stroke: "#082130",
        strokeThickness: 3,
      })
      .setDepth(7)
      .setOrigin(0.5);

    return {
      isLocal,
      baseScale,
      wobbleOffset: Phaser.Math.FloatBetween(0, Math.PI * 2),
      shieldMs: 0,
      isDashing: false,
      body,
      label,
      targetX: player.x,
      targetY: player.y,
    };
  }

  applySnapshot(snapshot) {
    const visiblePlayers = new Set();
    for (const player of snapshot.players) {
      visiblePlayers.add(player.id);
      let node = this.playerNodes.get(player.id);
      if (!node) {
        node = this.createPlayerNode(player);
        this.playerNodes.set(player.id, node);
      }

      node.isLocal = player.id === netState.localPlayerId;
      node.baseScale = node.isLocal ? 1.08 : 1;
      node.shieldMs = Number.isFinite(player.shieldMs) ? player.shieldMs : 0;
      node.isDashing = Boolean(player.isDashing);
      if (node.isLocal) {
        node.body.setTexture("player-local");
        node.body.x = player.x;
        node.body.y = player.y;
      } else {
        node.body.setTexture("player-remote");
        node.targetX = player.x;
        node.targetY = player.y;
      }

      const localTag = node.isLocal ? " (You)" : "";
      node.label.setText(`${player.name}${localTag}`);
    }

    for (const [id, node] of this.playerNodes.entries()) {
      if (!visiblePlayers.has(id)) {
        node.body.destroy();
        node.label.destroy();
        this.playerNodes.delete(id);
      }
    }

    const visibleBullets = new Set();
    for (const bullet of snapshot.bullets) {
      visibleBullets.add(bullet.id);
      const existing = this.bulletNodes.get(bullet.id);
      if (existing) {
        existing.x = bullet.x;
        existing.y = bullet.y;
        continue;
      }

      const pooled = this.bulletPool.getFirstDead(false);
      if (!pooled) {
        continue;
      }
      pooled.setActive(true).setVisible(true);
      pooled.x = bullet.x;
      pooled.y = bullet.y;
      this.bulletNodes.set(bullet.id, pooled);
    }

    for (const [id, bulletSprite] of this.bulletNodes.entries()) {
      if (!visibleBullets.has(id)) {
        bulletSprite.setActive(false).setVisible(false);
        bulletSprite.x = -1000;
        bulletSprite.y = -1000;
        this.bulletNodes.delete(id);
      }
    }

    if (netState.localPlayerId) {
      const localNode = this.playerNodes.get(netState.localPlayerId);
      if (localNode) {
        this.cameras.main.startFollow(localNode.body, true, 0.08, 0.08);
      }
    }
  }

  getInputState() {
    const up = this.cursors.up.isDown || this.keys.W.isDown;
    const down = this.cursors.down.isDown || this.keys.S.isDown;
    const left = this.cursors.left.isDown || this.keys.A.isDown;
    const right = this.cursors.right.isDown || this.keys.D.isDown;
    const shoot = this.keys.SPACE.isDown || this.input.activePointer.isDown;
    const dash = this.cursors.shift.isDown || this.keys.SHIFT.isDown;

    let aimAngle = 0;
    const localNode = this.playerNodes.get(netState.localPlayerId);
    if (localNode) {
      const pointerPos = this.cameras.main.getWorldPoint(this.input.activePointer.x, this.input.activePointer.y);
      aimAngle = Phaser.Math.Angle.Between(
        localNode.body.x,
        localNode.body.y,
        pointerPos.x,
        pointerPos.y,
      );
    }

    return {
      up,
      down,
      left,
      right,
      shoot,
      dash,
      aimAngle: Number(aimAngle.toFixed(4)),
    };
  }

  sendInputIfNeeded(time) {
    if (!netState.joined) {
      return;
    }

    const currentInput = this.getInputState();
    const changed =
      !this.lastSentInput ||
      Object.keys(currentInput).some((key) => currentInput[key] !== this.lastSentInput[key]);

    if (changed || time - this.lastInputSentAt >= INPUT_SEND_INTERVAL_MS) {
      sendMessage({ type: "input", payload: currentInput });
      this.lastSentInput = currentInput;
      this.lastInputSentAt = time;
    }
  }

  update(time, delta) {
    let localNodeForAim = null;

    for (const node of this.playerNodes.values()) {
      const wobbleStrength = node.isLocal ? 0.045 : 0.03;
      const wobbleSpeed = node.isLocal ? 0.0062 : 0.0056;
      const wobble = Math.sin(time * wobbleSpeed + node.wobbleOffset) * wobbleStrength;

      node.body.setScale(node.baseScale + wobble, node.baseScale - wobble * 0.42);
      node.body.rotation = wobble * 0.1;
      node.shieldMs = Math.max(0, node.shieldMs - delta);

      if (node.shieldMs > 0) {
        const pulse = 0.84 + Math.sin(time * 0.02 + node.wobbleOffset) * 0.1;
        node.body.setTint(0xc8f4ff);
        node.body.alpha = pulse;
      } else if (node.isDashing) {
        node.body.setTint(0xfff0bf);
        node.body.alpha = 1;
      } else {
        node.body.clearTint();
        node.body.alpha = 1;
      }

      if (!node.isLocal) {
        node.body.x = Phaser.Math.Linear(node.body.x, node.targetX, 0.34);
        node.body.y = Phaser.Math.Linear(node.body.y, node.targetY, 0.34);
      } else {
        localNodeForAim = node;
      }

      node.label.x = node.body.x;
      node.label.y = node.body.y - 28;
    }

    if (localNodeForAim && this.aimGuide && this.aimDot) {
      const pointerPos = this.cameras.main.getWorldPoint(this.input.activePointer.x, this.input.activePointer.y);
      this.aimGuide.clear();
      this.aimGuide.lineStyle(1.5, 0x8dd9ff, 0.35);
      this.aimGuide.lineBetween(localNodeForAim.body.x, localNodeForAim.body.y, pointerPos.x, pointerPos.y);
      this.aimDot.setPosition(pointerPos.x, pointerPos.y).setVisible(true);
    } else if (this.aimGuide && this.aimDot) {
      this.aimGuide.clear();
      this.aimDot.setVisible(false);
    }

    this.sendInputIfNeeded(time);
  }

  resetWorld() {
    for (const node of this.playerNodes.values()) {
      node.body.destroy();
      node.label.destroy();
    }
    this.playerNodes.clear();

    for (const bulletSprite of this.bulletNodes.values()) {
      bulletSprite.setActive(false).setVisible(false);
      bulletSprite.x = -1000;
      bulletSprite.y = -1000;
    }
    this.bulletNodes.clear();
    if (this.aimGuide) {
      this.aimGuide.clear();
    }
    if (this.aimDot) {
      this.aimDot.setVisible(false);
    }

    this.lastSentInput = null;
    this.lastInputSentAt = 0;
  }
}

function handleServerMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw.data);
  } catch {
    return;
  }

  switch (message.type) {
    case "welcome":
      setStatus(`Connected. Joining room...`);
      break;
    case "joined":
      netState.joined = true;
      netState.localPlayerId = message.playerId;
      netState.roomId = message.roomId;
      ui.roomLabel.textContent = `Room: ${message.roomId}`;
      setStatus(`Joined ${message.roomId}`);
      setInGameUiVisible(true);
      if (message.world && netState.scene) {
        netState.scene.configureWorld(message.world.width, message.world.height);
      }
      break;
    case "room_info":
      setPlayerCount(message.playerCount ?? 0);
      break;
    case "snapshot":
      setPlayerCount(message.playerCount ?? message.players.length);
      renderScoreboard(message.players ?? []);
      if (netState.scene) {
        netState.scene.applySnapshot(message);
      }
      break;
    case "error":
      setStatus(message.message ?? "Server error", true);
      break;
    default:
      break;
  }
}

function resetConnectionState(disconnectMessage) {
  netState.joined = false;
  netState.roomId = null;
  netState.localPlayerId = null;
  setInGameUiVisible(false);
  setPlayerCount(0);
  ui.roomLabel.textContent = "Room: -";
  ui.scoreboard.innerHTML = "";
  if (netState.scene) {
    netState.scene.resetWorld();
  }
  setStatus(disconnectMessage, true);
}

function connectToServer(name, roomId) {
  if (netState.socket && netState.socket.readyState === WebSocket.OPEN) {
    netState.socket.close();
  }

  setStatus(`Connecting to ${WS_URL}...`);
  const socket = new WebSocket(WS_URL);
  netState.socket = socket;

  socket.addEventListener("open", () => {
    sendMessage({ type: "join", payload: { name, roomId } });
  });

  socket.addEventListener("message", handleServerMessage);
  socket.addEventListener("error", () => {
    setStatus("Connection error. Check server URL and CORS.", true);
  });
  socket.addEventListener("close", () => {
    resetConnectionState("Disconnected from game server.");
  });
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "game-root",
  width: DEFAULT_WORLD_WIDTH,
  height: DEFAULT_WORLD_HEIGHT,
  backgroundColor: "#08131f",
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [ArenaScene],
});

ui.joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = ui.nameInput.value.trim() || "Player";
  const roomId = ui.roomInput.value.trim() || "MAIN";
  connectToServer(name, roomId);
});

setInGameUiVisible(false);
setStatus("Fill name + room and press Join Game.");
startLobbyHealthPolling();

window.addEventListener("beforeunload", () => {
  if (netState.healthPollTimer) {
    clearInterval(netState.healthPollTimer);
    netState.healthPollTimer = null;
  }
  if (netState.socket && netState.socket.readyState === WebSocket.OPEN) {
    netState.socket.close();
  }
  game.destroy(true);
});
