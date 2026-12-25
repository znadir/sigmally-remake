'use strict';

// Browser client: drawing, HUD, input and networking. Game rules live in world.js.
const { WORLD, FOOD_RADIUS, EJECT_MASS, COLORS, clamp, radiusOf, totalMass, centerOf, createWorld } = World;

const MIN_ZOOM = 0.8;
const MAX_ZOOM = 2.5;
const CHAT_HISTORY = 100;
const INPUT_MS = 50;
const PLAYER_COLOR = '#10ffc4';
const FONT = 'Ubuntu, "Segoe UI", system-ui, sans-serif';

const $ = (id) => document.getElementById(id);
const canvas = $('game');
const ctx = canvas.getContext('2d');
const minimap = $('minimap');
const mini = minimap.getContext('2d');
const chatInput = $('chat-input');
const chatLog = $('chat-log');
const chatScroll = $('chat-scroll');
const chatThumb = $('chat-thumb');

// Offline this is a locally simulated world; online it mirrors what the server sends.
let world = { owners: [], food: [], viruses: [], ejected: [] };
let online = false;
let player = null;
let state = 'menu'; // menu | playing | paused

// zoom = base (follows cell size) * scale (eases toward the player's chosen userZoom).
const camera = { x: WORLD / 2, y: WORLD / 2, zoom: 0.5, base: 0.5, scale: 1 };
let cameraSnap = false; // jump to the player once their first cell arrives
let userZoom = 1;
let scrollGrab = null; // pointer offset inside the chat scrollbar thumb while dragging
const mouse = { x: 0, y: 0 };
let view = { w: 0, h: 0, dpr: 1 };

const allCells = () => world.owners.flatMap((o) => o.cells);
const mouseInWorld = () => ({
  x: camera.x + (mouse.x - view.w / 2) / camera.zoom,
  y: camera.y + (mouse.y - view.h / 2) / camera.zoom,
});

/* ---------- Networking ---------- */

const net = {
  socket: null,
  connected: false, // true once the server has ever answered
  joining: false,
  focusId: 0,
  owners: new Map(),
  cells: new Map(),
  viruses: new Map(),
  ejected: new Map(),
  standings: null,
  ping: 0,
  inputAt: 0,
};

function send(message) {
  if (net.socket?.readyState === WebSocket.OPEN) net.socket.send(JSON.stringify(message));
}

function setStatus(text) {
  $('mode').textContent = text;
}

function goOffline() {
  online = false;
  world = createWorld();
  setStatus('Offline · playing against bots');
  $('play').disabled = false;
}

function connect() {
  // Opened as a local file there is no server to talk to.
  if (location.protocol === 'file:') {
    goOffline();
    return;
  }
  setStatus('Connecting…');
  online = true;
  $('play').disabled = true;
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  net.socket = socket;
  socket.addEventListener('message', (e) => {
    const message = JSON.parse(e.data);
    receive[message.t]?.(message);
  });
  socket.addEventListener('close', (e) => {
    // Served by a plain static host: fall back to bots.
    if (!net.connected && e.code !== 1013) {
      goOffline();
      return;
    }
    leaveGame();
    net.joining = false;
    $('play').disabled = true;
    setStatus(e.code === 1013 ? 'Server is full. Retrying…' : 'Connection lost. Reconnecting…');
    setTimeout(connect, 3000);
  });
}

function applyOwners(list) {
  const next = new Map();
  for (const [id, name, color] of list) {
    const owner = net.owners.get(id) || { id, cells: [] };
    owner.name = name;
    owner.color = color;
    next.set(id, owner);
  }
  net.owners = next;
  world.owners = [...next.values()];
}

// Reuses entities by id so their positions can be eased toward the latest snapshot.
function reconcile(previous, rows, create) {
  const next = new Map();
  for (const row of rows) {
    const [id] = row;
    const fresh = create(row);
    const entity = previous.get(id);
    if (entity) {
      Object.assign(entity, { tx: fresh.x, ty: fresh.y, mass: fresh.mass });
      next.set(id, entity);
    } else {
      next.set(id, Object.assign(fresh, { id, tx: fresh.x, ty: fresh.y }));
    }
  }
  return next;
}

const receive = {
  welcome({ food, owners }) {
    online = true;
    net.connected = true;
    net.cells.clear();
    net.viruses.clear();
    net.ejected.clear();
    net.standings = null;
    world = { owners: [], food: food.map(([x, y, c]) => ({ x, y, c })), viruses: [], ejected: [] };
    net.owners = new Map();
    applyOwners(owners);
    document.body.classList.add('online');
    setStatus('Online');
    $('play').disabled = false;
  },
  owners({ list }) {
    applyOwners(list);
  },
  joined({ id }) {
    net.joining = false;
    player = net.owners.get(id);
    player.cells = [];
    cameraSnap = true;
    beginPlaying();
  },
  s({ focus, cells, viruses, ejected, food }) {
    net.focusId = focus;
    for (const [i, x, y, c] of food) world.food[i] = { x, y, c };

    net.cells = reconcile(net.cells, cells.filter((row) => net.owners.has(row[1])), ([, ownerId, x, y, mass]) => (
      { owner: net.owners.get(ownerId), x, y, mass }
    ));
    for (const owner of world.owners) owner.cells = [];
    for (const cell of net.cells.values()) cell.owner.cells.push(cell);

    net.viruses = reconcile(net.viruses, viruses, ([, x, y, mass]) => ({ x, y, mass }));
    world.viruses = [...net.viruses.values()];
    net.ejected = reconcile(net.ejected, ejected, ([, x, y, color]) => ({ x, y, color, mass: EJECT_MASS }));
    world.ejected = [...net.ejected.values()];
  },
  top(message) {
    net.standings = message;
    if (state === 'menu') setStatus(`Online · ${message.humans} playing`);
  },
  dead(stats) {
    gameOver(stats);
  },
  chat({ name, text }) {
    addChatMessage(name, text);
  },
  pong({ at }) {
    net.ping = Math.round(performance.now() - at);
  },
};

function smoothRemote(dt) {
  const ease = 1 - Math.exp(-14 * dt);
  for (const group of [net.cells, net.viruses, net.ejected]) {
    for (const entity of group.values()) {
      entity.x += (entity.tx - entity.x) * ease;
      entity.y += (entity.ty - entity.y) * ease;
    }
  }
}

function sendInput() {
  // Until the camera reaches a new player, the mouse would point somewhere unrelated.
  const target = player && !cameraSnap ? mouseInWorld() : {};
  send({ t: 'input', ...target, w: view.w / camera.zoom, h: view.h / camera.zoom });
}

/* ---------- Actions ---------- */

function split() {
  if (state !== 'playing') return;
  if (online) {
    sendInput(); // aim with the latest mouse position
    send({ t: 'split' });
  } else {
    player.target = mouseInWorld();
    world.split(player);
  }
}

function setEjecting(on) {
  if (!player) return;
  if (online) {
    if (on) sendInput();
    send({ t: 'eject', on });
  } else {
    if (on) player.target = mouseInWorld();
    world.setEjecting(player, on);
  }
}

/* ---------- Camera ---------- */

function updateCamera(dt) {
  let focus = player;
  if (!focus) focus = online ? net.owners.get(net.focusId) : world.leader();
  if (!focus?.cells.length) return;

  const { x, y } = centerOf(focus);
  const size = focus.cells.reduce((s, c) => s + radiusOf(c.mass), 0);
  const screen = clamp(Math.max(view.w / 1600, view.h / 900), 0.6, 1.6);
  const zoom = Math.pow(Math.min(64 / size, 1), 0.4) * screen;

  if (cameraSnap && player) {
    Object.assign(camera, { x, y, base: 1 });
    cameraSnap = false;
  }
  const follow = 1 - Math.exp(-(player ? 9 : 2) * dt);
  camera.x += (x - camera.x) * follow;
  camera.y += (y - camera.y) * follow;
  camera.base += (zoom - camera.base) * (1 - Math.exp(-3 * dt));
  camera.scale += (userZoom - camera.scale) * (1 - Math.exp(-12 * dt));
  camera.zoom = camera.base * camera.scale;
}

function setZoom(value) {
  userZoom = clamp(value, MIN_ZOOM, MAX_ZOOM);
}

// Ease the drawn radius toward the true one so mass changes don't visibly jump.
function animateCells(dt) {
  const ease = 1 - Math.exp(-8 * dt);
  for (const cell of allCells()) {
    const radius = radiusOf(cell.mass);
    cell.shownR = cell.shownR === undefined ? radius : cell.shownR + (radius - cell.shownR) * ease;
  }
}

/* ---------- Rendering ---------- */

function circle(context, x, y, r) {
  context.beginPath();
  context.arc(x, y, r, 0, Math.PI * 2);
}

function drawVirus(v) {
  const r = radiusOf(v.mass);
  const teeth = 22;
  const step = (Math.PI * 2) / teeth;
  const point = (angle, length) => ctx.lineTo(v.x + Math.cos(angle) * length, v.y + Math.sin(angle) * length);
  ctx.beginPath();
  // Sawblade edge: a long sloping back followed by a short steep face.
  for (let i = 0; i < teeth; i++) {
    point(i * step, r * 1.03);
    point((i + 0.8) * step, r * 0.94);
  }
  ctx.closePath();
  ctx.fillStyle = '#b75510';
  ctx.strokeStyle = '#b78d10';
  ctx.lineWidth = r * 0.075;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
}

function drawCell(cell) {
  const r = cell.shownR ?? radiusOf(cell.mass);
  const { color, name } = cell.owner;

  ctx.fillStyle = color;
  circle(ctx, cell.x, cell.y, r);
  ctx.fill();
  ctx.strokeStyle = cell.owner === player ? '#fff' : 'rgba(0, 0, 0, 0.18)';
  ctx.lineWidth = Math.max(3, r * 0.07);
  circle(ctx, cell.x, cell.y, r - ctx.lineWidth / 2);
  ctx.stroke();

  if (r * camera.zoom < 14) return;
  const size = Math.max(12, r * 0.3);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.font = `${size}px ${FONT}`;
  ctx.strokeStyle = '#000';
  ctx.lineWidth = size * 0.14;
  ctx.fillStyle = '#fff';
  ctx.strokeText(name, cell.x, cell.y);
  ctx.fillText(name, cell.x, cell.y);
}

function render() {
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, view.w, view.h);

  ctx.translate(view.w / 2, view.h / 2);
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(-camera.x, -camera.y);

  const halfW = view.w / 2 / camera.zoom;
  const halfH = view.h / 2 / camera.zoom;
  const left = camera.x - halfW;
  const right = camera.x + halfW;
  const top = camera.y - halfH;
  const bottom = camera.y + halfH;
  const visible = (o, r) => o.x + r > left && o.x - r < right && o.y + r > top && o.y - r < bottom;

  ctx.strokeStyle = '#333';
  ctx.lineWidth = 8;
  ctx.strokeRect(0, 0, WORLD, WORLD);

  for (const f of world.food) {
    if (!visible(f, FOOD_RADIUS)) continue;
    ctx.fillStyle = COLORS[f.c];
    circle(ctx, f.x, f.y, FOOD_RADIUS);
    ctx.fill();
  }
  for (const e of world.ejected) {
    ctx.fillStyle = e.color;
    circle(ctx, e.x, e.y, radiusOf(e.mass));
    ctx.fill();
  }

  // Smallest first, so small cells can hide underneath viruses.
  const bodies = [...world.viruses, ...allCells()].sort((a, b) => a.mass - b.mass);
  for (const body of bodies) {
    const isCell = Boolean(body.owner);
    if (!visible(body, (body.shownR ?? radiusOf(body.mass)) + 20)) continue;
    if (isCell) drawCell(body);
    else drawVirus(body);
  }
}

function drawMinimap() {
  if (!player?.cells.length) return;
  const size = minimap.clientWidth;
  const pixels = Math.round(size * view.dpr);
  if (minimap.width !== pixels) minimap.width = minimap.height = pixels;
  mini.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  mini.clearRect(0, 0, size, size);

  const { x, y } = centerOf(player);
  const step = size / 5;
  const col = clamp(Math.floor((x / WORLD) * 5), 0, 4);
  const row = clamp(Math.floor((y / WORLD) * 5), 0, 4);
  mini.fillStyle = '#545408';
  mini.fillRect(col * step, row * step, step, step);

  mini.textAlign = 'center';
  mini.textBaseline = 'middle';
  mini.font = `${size * 0.065}px ${FONT}`;
  mini.fillStyle = '#555';
  for (let c = 0; c < 5; c++) {
    for (let r = 0; r < 5; r++) {
      if (c !== col || r !== row) mini.fillText(`${'ABCDE'[c]}${r + 1}`, (c + 0.5) * step, (r + 0.5) * step);
    }
  }

  const px = (x / WORLD) * size;
  const py = (y / WORLD) * size;
  mini.fillStyle = '#fff';
  mini.fillText(player.name, px, py - 6);
  mini.fillStyle = player.color;
  circle(mini, px, py + 3, 2.5);
  mini.fill();
}

const currentStandings = () => (online ? net.standings : world.standings(player?.id));

function updateServerInfo(fps, frameMs, load) {
  const standings = currentStandings();
  if (!standings) return;
  const minutes = Math.floor(performance.now() / 60000);
  $('perf').textContent = `${Math.round(fps)} FPS ${online ? `${net.ping}ms ping` : `${frameMs.toFixed(1)}ms frame`}`;
  $('server').textContent = [
    `Dark Cells-${online ? 'Online' : 'Local'} (FFA)`,
    `${standings.alive} / ${standings.total} players`,
    `${standings.humans} playing + ${standings.bots} bots`,
    `${standings.spectators ?? 0} spectating`,
    `${load.toFixed(1)}% load @ ${Math.floor(minutes / 60)}hr ${minutes % 60}min`,
  ].join('\n');
}

/* ---------- Chat ---------- */

function updateChatScroll() {
  const { scrollTop, scrollHeight, clientHeight } = chatLog;
  const track = chatScroll.clientHeight;
  if (!track) return;
  const range = scrollHeight - clientHeight;
  const thumb = range > 0 ? Math.max(16, (track * clientHeight) / scrollHeight) : track;
  const position = range > 0 ? clamp(scrollTop / range, 0, 1) : 1;
  chatThumb.style.height = `${thumb}px`;
  chatThumb.style.top = `${position * (track - thumb)}px`;
  chatScroll.setAttribute('aria-valuenow', Math.round(position * 100));
}

function scrollChatToBottom() {
  chatLog.scrollTop = chatLog.scrollHeight;
  updateChatScroll();
}

function dragChatScroll(event) {
  const room = chatScroll.clientHeight - chatThumb.offsetHeight;
  if (room <= 0) return;
  const top = event.clientY - chatScroll.getBoundingClientRect().top - chatScroll.clientTop - scrollGrab;
  chatLog.scrollTop = clamp(top / room, 0, 1) * (chatLog.scrollHeight - chatLog.clientHeight);
}

function addChatMessage(name, text) {
  // Don't yank the view down while someone is reading older messages.
  const atBottom = chatLog.scrollHeight - chatLog.clientHeight - chatLog.scrollTop < 4;
  const li = document.createElement('li');
  li.textContent = `${name}: ${text}`;
  chatLog.append(li);
  while (chatLog.children.length > CHAT_HISTORY) chatLog.firstChild.remove();
  if (atBottom || name === player?.name) scrollChatToBottom();
  else updateChatScroll();
}

function setChatHidden(hidden) {
  $('chat').classList.toggle('collapsed', hidden);
  const button = $('chat-toggle');
  button.title = hidden ? 'Show chat' : 'Hide chat';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-expanded', String(!hidden));
  if (hidden) chatInput.blur();
  else scrollChatToBottom();
}

/* ---------- HUD text ---------- */

function updateHud() {
  if (!player) return;
  $('mass').textContent = Math.floor(totalMass(player));

  const rows = currentStandings()?.rows ?? [];
  $('leaders').replaceChildren(...rows.map(({ rank, name, me }) => {
    const li = document.createElement('li');
    li.textContent = `${rank}. ${name}`;
    if (me) li.className = 'me';
    return li;
  }));
}

/* ---------- Game flow ---------- */

function startGame() {
  if (state !== 'menu') return;
  const name = $('name').value.trim() || 'An unnamed cell';
  if (online) {
    if (net.joining) return;
    net.joining = true;
    send({ t: 'join', name });
    return;
  }
  player = world.addPlayer(name, PLAYER_COLOR);
  cameraSnap = true;
  beginPlaying();
}

function beginPlaying() {
  camera.base = 1;
  camera.zoom = camera.base * camera.scale;
  mouse.x = view.w / 2;
  mouse.y = view.h / 2;
  state = 'playing';
  document.activeElement.blur();
  $('menu').classList.add('hidden');
  $('hud').classList.remove('hidden');
  scrollChatToBottom();
  updateCamera(0);
  updateHud();
}

function leaveGame() {
  chatInput.blur();
  chatInput.value = '';
  $('hud').classList.add('hidden');
  $('paused').classList.add('hidden');
  $('menu').classList.remove('hidden');
  player = null;
  state = 'menu';
}

function gameOver({ score, seconds, kills }) {
  $('stat-mass').textContent = score;
  $('stat-time').textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  $('stat-kills').textContent = kills;
  $('subtitle').textContent = 'You were eaten';
  $('play').textContent = 'Play again';
  $('stats').classList.remove('hidden');
  leaveGame();
}

// A shared world can't be paused, so this only applies offline.
function setPaused(paused) {
  if (state === 'menu' || online) return;
  state = paused ? 'paused' : 'playing';
  setEjecting(false);
  $('paused').classList.toggle('hidden', !paused);
}

/* ---------- Input ---------- */

function resize() {
  view = { w: window.innerWidth, h: window.innerHeight, dpr: Math.min(window.devicePixelRatio || 1, 2) };
  canvas.width = view.w * view.dpr;
  canvas.height = view.h * view.dpr;
  updateChatScroll();
}

function aim(event) {
  mouse.x = event.clientX;
  mouse.y = event.clientY;
}

window.addEventListener('resize', resize);
// A mouse steers even over HUD panels; touches only steer on the playfield.
window.addEventListener('pointermove', (e) => {
  if (scrollGrab === null && (e.pointerType === 'mouse' || e.target === canvas)) aim(e);
});
canvas.addEventListener('pointerdown', aim);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (state !== 'playing') return;
  const pixels = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  setZoom(userZoom * Math.exp(-pixels * 0.0015));
}, { passive: false });

chatLog.addEventListener('scroll', updateChatScroll);
chatScroll.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const thumb = chatThumb.getBoundingClientRect();
  scrollGrab = e.target === chatThumb ? e.clientY - thumb.top : thumb.height / 2;
  chatScroll.setPointerCapture(e.pointerId);
  dragChatScroll(e);
});
chatScroll.addEventListener('pointermove', (e) => {
  if (scrollGrab !== null) dragChatScroll(e);
});
chatScroll.addEventListener('lostpointercapture', () => {
  scrollGrab = null;
});

$('chat-toggle').addEventListener('click', () => setChatHidden(!$('chat').classList.contains('collapsed')));
// Keep focus off the toggle so Space and Enter stay game keys after a click.
$('chat-toggle').addEventListener('mousedown', (e) => e.preventDefault());

chatInput.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    const text = chatInput.value.trim();
    if (text && player) {
      if (online) send({ t: 'chat', text });
      else addChatMessage(player.name, text);
    }
  }
  if (e.key === 'Enter' || e.key === 'Escape') {
    chatInput.value = '';
    chatInput.blur();
  }
});
chatInput.addEventListener('focus', () => setEjecting(false));

window.addEventListener('keydown', (e) => {
  if (state === 'menu' || e.target === chatInput) return;
  // Let a keyboard-focused button handle its own activation.
  if (e.target.tagName === 'BUTTON' && (e.code === 'Space' || e.key === 'Enter')) return;
  if (e.key === 'Enter' && state === 'playing' && e.target === document.body) {
    e.preventDefault();
    setChatHidden(false);
    chatInput.focus();
    return;
  }
  if (e.code === 'KeyP' || e.code === 'Escape') {
    if (!e.repeat) setPaused(state === 'playing');
    return;
  }
  if (state !== 'playing') return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) split();
  } else if (e.code === 'KeyW' && !e.repeat) {
    setEjecting(true);
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'KeyW') setEjecting(false);
});
window.addEventListener('blur', () => {
  setEjecting(false);
  setPaused(true);
});

$('menu-card').addEventListener('submit', (e) => {
  e.preventDefault();
  startGame();
});
$('resume').addEventListener('click', () => setPaused(false));
$('btn-pause').addEventListener('click', () => setPaused(true));
$('btn-split').addEventListener('pointerdown', split);
$('btn-eject').addEventListener('pointerdown', () => {
  if (state === 'playing') setEjecting(true);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  $('btn-eject').addEventListener(type, () => setEjecting(false));
}

/* ---------- Loop ---------- */

let last = performance.now();
let hudTimer = 0;
let pingTimer = 0;
const meter = { frames: 0, work: 0, since: performance.now() };

function frame(now) {
  const dt = clamp((now - last) / 1000, 0, 0.25);
  last = now;
  const workStart = performance.now();

  if (online) {
    smoothRemote(dt);
    if (now - net.inputAt >= INPUT_MS) {
      net.inputAt = now;
      sendInput();
    }
    pingTimer -= dt;
    if (pingTimer <= 0) {
      pingTimer = 2;
      send({ t: 'ping', at: performance.now() });
    }
  } else if (state !== 'paused' && world.update) {
    if (player) player.target = mouseInWorld();
    // Sub-step slow frames so the game keeps real-time speed without tunnelling.
    const steps = Math.ceil(dt / 0.033);
    for (let i = 0; i < steps; i++) {
      if (world.update(dt / steps).includes(player)) gameOver(world.statsOf(player));
    }
  }
  if (state !== 'paused') {
    animateCells(dt);
    updateCamera(dt);
  }
  render();

  meter.frames++;
  meter.work += performance.now() - workStart;
  const elapsed = performance.now() - meter.since;
  if (elapsed >= 500) {
    updateServerInfo((meter.frames * 1000) / elapsed, meter.work / meter.frames, (meter.work / elapsed) * 100);
    Object.assign(meter, { frames: 0, work: 0, since: performance.now() });
  }

  hudTimer -= dt;
  if (hudTimer <= 0 && state === 'playing') {
    hudTimer = 0.25;
    updateHud();
    drawMinimap();
  }
  requestAnimationFrame(frame);
}

resize();
connect();
requestAnimationFrame(frame);
