'use strict';

// Multiplayer server: serves the game files and runs the authoritative world.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, OPEN } = require('ws');
const { WORLD, COLORS, pick, clamp, radiusOf, centerOf, createWorld } = require('./world.js');

const PORT = process.env.PORT || 3000;
const TICK_MS = 1000 / 30;
const SNAPSHOT_MS = 1000 / 20;
const STANDINGS_MS = 250;
const MAX_CONNECTIONS = 60;
const PLAYER_COLORS = ['#10ffc4', ...COLORS];

// Only these files are public.
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/world.js': ['world.js', 'text/javascript; charset=utf-8'],
  '/game.js': ['game.js', 'text/javascript; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  const entry = FILES[req.url.split('?')[0]];
  if (!entry) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, entry[0]), (error, data) => {
    if (error) res.writeHead(500).end('Error');
    else res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache' }).end(data);
  });
});

// Compression matters: free hosts meter outbound traffic.
const wss = new WebSocketServer({ server, maxPayload: 1024, perMessageDeflate: { threshold: 256 } });
const world = createWorld();
const clients = new Set();
let syncedVersion = world.version;

function send(client, message) {
  const { ws } = client;
  if (ws.readyState !== OPEN) return;
  if (ws.bufferedAmount > 1e6) ws.terminate(); // too far behind to catch up
  else ws.send(typeof message === 'string' ? message : JSON.stringify(message));
}

function broadcast(message) {
  const text = JSON.stringify(message);
  for (const client of clients) send(client, text);
}

const ownerList = () => world.owners.map((o) => [o.id, o.name, o.color]);

function syncOwners() {
  if (world.version === syncedVersion) return;
  syncedVersion = world.version;
  broadcast({ t: 'owners', list: ownerList() });
}

// Strips control characters and trims to a length.
const clean = (value, length) => (typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, length) : '');

const handlers = {
  join(client, message) {
    if (client.player) return;
    client.player = world.addPlayer(clean(message.name, 15) || 'An unnamed cell', pick(PLAYER_COLORS));
    syncOwners();
    send(client, { t: 'joined', id: client.player.id });
  },
  input(client, { x, y, w, h }) {
    if (Number.isFinite(w) && Number.isFinite(h)) {
      client.view = { w: clamp(w, 200, 4000), h: clamp(h, 200, 2500) };
    }
    if (client.player && Number.isFinite(x) && Number.isFinite(y)) {
      client.player.target = { x: clamp(x, -WORLD, WORLD * 2), y: clamp(y, -WORLD, WORLD * 2) };
    }
  },
  split(client) {
    if (client.player) world.split(client.player);
  },
  eject(client, message) {
    if (client.player) world.setEjecting(client.player, message.on === true);
  },
  chat(client, message) {
    const text = clean(message.text, 80);
    if (!client.player || !text || Date.now() - client.lastChat < 700) return;
    client.lastChat = Date.now();
    broadcast({ t: 'chat', name: client.player.name, text });
  },
  ping(client, message) {
    if (Number.isFinite(message.at)) send(client, { t: 'pong', at: message.at });
  },
};

wss.on('connection', (ws) => {
  ws.on('error', () => ws.terminate());
  if (clients.size >= MAX_CONNECTIONS) {
    ws.close(1013, 'Server full');
    return;
  }
  const client = { ws, player: null, view: { w: 1600, h: 900 }, lastChat: 0, alive: true };
  clients.add(client);
  send(client, { t: 'welcome', food: world.food.map((f) => [f.x, f.y, f.c]), owners: ownerList() });

  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message && Object.hasOwn(handlers, message.t)) handlers[message.t](client, message);
  });
  ws.on('pong', () => {
    client.alive = true;
  });
  ws.on('close', () => {
    clients.delete(client);
    if (client.player) world.removePlayer(client.player);
  });
});

/* ---------- Loops ---------- */

let last = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.25);
  last = now;
  if (!clients.size) return; // idle while nobody is connected

  const steps = Math.ceil(dt / 0.034);
  for (let i = 0; i < steps; i++) {
    for (const player of world.update(dt / steps)) {
      const client = [...clients].find((c) => c.player === player);
      if (!client) continue;
      client.player = null;
      send(client, { t: 'dead', ...world.statsOf(player) });
    }
  }
}, TICK_MS);

// Each client only receives what is near its view; food changes are small enough to send to all.
setInterval(() => {
  const food = [...world.changedFood].map((i) => [i, world.food[i].x, world.food[i].y, world.food[i].c]);
  world.changedFood.clear();
  if (!clients.size) return;
  syncOwners();
  const leader = world.leader();

  for (const client of clients) {
    const focus = client.player || leader;
    const center = focus && focus.cells.length ? centerOf(focus) : { x: WORLD / 2, y: WORLD / 2 };
    const halfW = client.view.w / 2 + 250;
    const halfH = client.view.h / 2 + 250;
    const near = (o, r) => Math.abs(o.x - center.x) < halfW + r && Math.abs(o.y - center.y) < halfH + r;

    const cells = [];
    for (const owner of world.owners) {
      for (const c of owner.cells) {
        if (owner === focus || near(c, radiusOf(c.mass))) {
          cells.push([c.id, owner.id, Math.round(c.x), Math.round(c.y), Math.round(c.mass)]);
        }
      }
    }
    send(client, {
      t: 's',
      focus: focus ? focus.id : 0,
      cells,
      viruses: world.viruses.filter((v) => near(v, radiusOf(v.mass))).map((v) => [v.id, Math.round(v.x), Math.round(v.y), v.mass]),
      ejected: world.ejected.filter((e) => near(e, 30)).map((e) => [e.id, Math.round(e.x), Math.round(e.y), e.color]),
      food,
    });
  }
}, SNAPSHOT_MS);

setInterval(() => {
  const spectators = [...clients].filter((c) => !c.player).length;
  for (const client of clients) {
    send(client, { t: 'top', spectators, ...world.standings(client.player?.id) });
  }
}, STANDINGS_MS);

// Drop connections that stopped answering.
setInterval(() => {
  for (const client of clients) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    client.ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Dark Cells running on http://localhost:${PORT}`));
