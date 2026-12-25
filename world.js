'use strict';

// Game rules, shared by the browser (offline play) and the server (multiplayer).
(function (root) {
  const WORLD = 6000;
  const FOOD_COUNT = 1600;
  const FOOD_MASS = 4; // mass gained per pellet
  const FOOD_RADIUS = 10;
  const VIRUS_COUNT = 24;
  const MAX_VIRUSES = 45;
  const BOT_COUNT = 28;

  const START_MASS = 20;
  const MAX_CELLS = 16;
  const MAX_CELL_MASS = 22500;
  const MIN_SPLIT_MASS = 36;
  const MIN_EJECT_MASS = 36;
  const EJECT_COST = 18;
  const EJECT_MASS = 14;
  const VIRUS_MASS = 100;
  const VIRUS_FEEDS_TO_SHOOT = 7;
  // Projectiles slow by drag, so each travels about speed / 3.5 world units.
  const VIRUS_NUDGE = 220;
  const VIRUS_SHOT_SPEED = 2200;
  const EAT_RATIO = 1.25;

  const COLORS = ['#1159ff', '#ff1207', '#ff4a0f', '#10ff10', '#ff10a8', '#a414ff', '#ffd20a', '#10c8ff', '#8cff0a', '#ff8a0a'];
  const BOT_NAMES = ['Nova', 'Vortex', 'Pixel', 'Shadow', 'Blobby', 'Nebula', 'Comet', 'Ghost', 'Mochi', 'Quasar', 'Ember', 'Zed', 'Orbit', 'Luna', 'Glitch', 'Tofu', 'Phantom', 'Byte', 'Kraken', 'Echo', 'Onyx', 'Pulsar', 'Waffle', 'Rogue', 'Drift', 'Cosmo', 'Sprout', 'Viper'];

  const rand = (min, max) => min + Math.random() * (max - min);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const radiusOf = (mass) => Math.sqrt(mass) * 6;
  const totalMass = (owner) => owner.cells.reduce((sum, c) => sum + c.mass, 0);
  const centerOf = (owner) => {
    const mass = totalMass(owner);
    return {
      x: owner.cells.reduce((s, c) => s + c.x * c.mass, 0) / mass,
      y: owner.cells.reduce((s, c) => s + c.y * c.mass, 0) / mass,
    };
  };

  function direction(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const d = Math.hypot(dx, dy);
    return d > 0.001 ? { x: dx / d, y: dy / d, d } : { x: 1, y: 0, d: 0 };
  }

  function createWorld() {
    let nextId = 1;
    const world = {
      time: 0,
      owners: [], // bots and living human players
      food: [],
      viruses: [],
      ejected: [],
      changedFood: new Set(), // food indices respawned since the server last synced
      version: 0, // bumps when an owner joins, leaves or changes color
    };

    const allCells = () => world.owners.flatMap((o) => o.cells);

    function makeFood() {
      return { x: Math.round(rand(10, WORLD - 10)), y: Math.round(rand(10, WORLD - 10)), c: Math.floor(Math.random() * COLORS.length) };
    }

    function makeVirus(x = rand(200, WORLD - 200), y = rand(200, WORLD - 200)) {
      return { id: nextId++, x, y, vx: 0, vy: 0, mass: VIRUS_MASS, feeds: 0 };
    }

    function makeCell(owner, x, y, mass) {
      return { id: nextId++, owner, x, y, mass, vx: 0, vy: 0, mergeAt: 0, solidAt: 0, dead: false };
    }

    function safeSpot() {
      const threats = allCells();
      let spot;
      for (let i = 0; i < 30; i++) {
        spot = { x: rand(200, WORLD - 200), y: rand(200, WORLD - 200) };
        const safe = threats.every((c) => Math.hypot(c.x - spot.x, c.y - spot.y) > radiusOf(c.mass) + 350);
        if (safe) break;
      }
      return spot;
    }

    function spawn(owner, mass) {
      const { x, y } = safeSpot();
      owner.cells = [makeCell(owner, x, y, mass)];
      owner.target = { x, y };
    }

    function makeOwner(name, color, bot) {
      return {
        id: nextId++, name, color, bot, cells: [], target: null,
        thinkAt: 0, respawnAt: 0,
        ejecting: false, ejectTimer: 0, lastEject: -1,
        kills: 0, peak: START_MASS, bornAt: world.time,
      };
    }

    function addPlayer(name, color) {
      const owner = makeOwner(name, color, false);
      spawn(owner, START_MASS);
      world.owners.push(owner);
      world.version++;
      return owner;
    }

    function removePlayer(owner) {
      const index = world.owners.indexOf(owner);
      if (index < 0) return;
      world.owners.splice(index, 1);
      world.version++;
    }

    /* ---------- Actions ---------- */

    function launch(owner, cell, mass, dx, dy, boost) {
      const child = makeCell(owner, cell.x, cell.y, mass);
      child.vx = dx * boost;
      child.vy = dy * boost;
      child.solidAt = world.time + 0.6;
      child.mergeAt = cell.mergeAt = world.time + 12 + mass * 0.02;
      cell.solidAt = child.solidAt;
      owner.cells.push(child);
    }

    function split(owner) {
      const candidates = owner.cells.filter((c) => c.mass >= MIN_SPLIT_MASS).sort((a, b) => b.mass - a.mass);
      for (const cell of candidates) {
        if (owner.cells.length >= MAX_CELLS) break;
        const dir = direction(cell, owner.target);
        cell.mass /= 2;
        launch(owner, cell, cell.mass, dir.x, dir.y, 750 + radiusOf(cell.mass) * 2);
      }
    }

    function eject(owner) {
      owner.lastEject = world.time;
      for (const cell of owner.cells) {
        if (cell.mass < MIN_EJECT_MASS) continue;
        const dir = direction(cell, owner.target);
        const offset = radiusOf(cell.mass) + 12;
        cell.mass -= EJECT_COST;
        world.ejected.push({
          id: nextId++,
          x: clamp(cell.x + dir.x * offset, 0, WORLD),
          y: clamp(cell.y + dir.y * offset, 0, WORLD),
          vx: dir.x * 800,
          vy: dir.y * 800,
          mass: EJECT_MASS,
          color: owner.color,
        });
      }
    }

    // Ejects at once so a short tap registers; the cooldown stops spamming.
    function setEjecting(owner, on) {
      if (on && !owner.ejecting && world.time - owner.lastEject >= 0.08) {
        eject(owner);
        owner.ejectTimer = 0.1;
      }
      owner.ejecting = on;
    }

    function pop(cell) {
      const owner = cell.owner;
      const pieces = Math.min(MAX_CELLS - owner.cells.length, Math.floor(cell.mass / 25));
      if (pieces <= 0) return;
      const pieceMass = Math.min(cell.mass / (pieces + 1), 60);
      cell.mass -= pieceMass * pieces;
      for (let i = 0; i < pieces; i++) {
        const angle = (i / pieces) * Math.PI * 2 + rand(-0.2, 0.2);
        launch(owner, cell, pieceMass, Math.cos(angle), Math.sin(angle), rand(450, 700));
      }
    }

    /* ---------- Bot AI ---------- */

    function think(bot) {
      const me = bot.cells.reduce((a, b) => (a.mass > b.mass ? a : b));
      const r = radiusOf(me.mass);
      let fleeX = 0;
      let fleeY = 0;
      let prey = null;
      let preyScore = 0;

      for (const other of allCells()) {
        if (other.owner === bot) continue;
        const dir = direction(me, other);
        const gap = dir.d - radiusOf(other.mass);
        if (other.mass > me.mass * EAT_RATIO && gap < 320 + r) {
          const weight = 1 / Math.max(gap - r, 20);
          fleeX -= dir.x * weight;
          fleeY -= dir.y * weight;
        } else if (me.mass > other.mass * EAT_RATIO && dir.d < 500 + r) {
          const score = other.mass / (dir.d + 50);
          if (score > preyScore) {
            preyScore = score;
            prey = other;
          }
        }
      }

      if (me.mass > VIRUS_MASS * EAT_RATIO) {
        for (const v of world.viruses) {
          const dir = direction(me, v);
          if (dir.d < r + 130) {
            fleeX -= dir.x / 60;
            fleeY -= dir.y / 60;
          }
        }
      }

      if (fleeX || fleeY) {
        // Steer away from walls so fleeing bots don't pin themselves in corners.
        const margin = r + 250;
        if (me.x < margin) fleeX += 0.03;
        if (me.x > WORLD - margin) fleeX -= 0.03;
        if (me.y < margin) fleeY += 0.03;
        if (me.y > WORLD - margin) fleeY -= 0.03;
        const len = Math.hypot(fleeX, fleeY) || 1;
        bot.target = { x: me.x + (fleeX / len) * 600, y: me.y + (fleeY / len) * 600 };
        return;
      }

      if (prey) {
        bot.target = { x: prey.x, y: prey.y };
        const dist = direction(me, prey).d;
        const canSplitKill = bot.cells.length === 1 && me.mass / 2 > prey.mass * EAT_RATIO && prey.mass > me.mass * 0.15;
        if (canSplitKill && dist > r && dist < r + 260 && Math.random() < 0.15) split(bot);
        return;
      }

      let best = null;
      let bestDist = Infinity;
      for (const f of world.food) {
        const d = (f.x - me.x) ** 2 + (f.y - me.y) ** 2;
        // Skip pellets hugging the wall: a large cell can't get its center close enough.
        if (d < bestDist && f.x > r / 2 && f.x < WORLD - r / 2 && f.y > r / 2 && f.y < WORLD - r / 2) {
          bestDist = d;
          best = f;
        }
      }
      bot.target = best ? { x: best.x, y: best.y } : { x: WORLD / 2, y: WORLD / 2 };
    }

    /* ---------- Simulation ---------- */

    function moveCell(cell, dt) {
      const dir = direction(cell, cell.owner.target);
      const r = radiusOf(cell.mass);
      const throttle = Math.min(1, dir.d / (r * 0.8 + 20));
      const speed = 600 * Math.pow(cell.mass, -0.23) * throttle;

      cell.x += (dir.x * speed + cell.vx) * dt;
      cell.y += (dir.y * speed + cell.vy) * dt;
      const drag = Math.exp(-4 * dt);
      cell.vx *= drag;
      cell.vy *= drag;

      if (cell.mass > 100) cell.mass -= cell.mass * 0.0015 * dt;
      cell.mass = Math.min(cell.mass, MAX_CELL_MASS);
      keepInside(cell);
    }

    function keepInside(cell) {
      const margin = radiusOf(cell.mass) / 2;
      cell.x = clamp(cell.x, margin, WORLD - margin);
      cell.y = clamp(cell.y, margin, WORLD - margin);
    }

    function resolveSiblings(owner) {
      const cells = owner.cells;
      for (let i = 0; i < cells.length; i++) {
        for (let j = i + 1; j < cells.length; j++) {
          const a = cells[i];
          const b = cells[j];
          if (a.dead || b.dead) continue;
          const dir = direction(a, b);
          const ra = radiusOf(a.mass);
          const rb = radiusOf(b.mass);

          if (world.time >= a.mergeAt && world.time >= b.mergeAt) {
            if (dir.d < Math.max(ra, rb)) {
              const [big, small] = a.mass >= b.mass ? [a, b] : [b, a];
              big.mass += small.mass;
              small.dead = true;
            }
          } else if (world.time >= a.solidAt && world.time >= b.solidAt) {
            const overlap = ra + rb - dir.d;
            if (overlap > 0) {
              const share = b.mass / (a.mass + b.mass);
              a.x -= dir.x * overlap * share;
              a.y -= dir.y * overlap * share;
              b.x += dir.x * overlap * (1 - share);
              b.y += dir.y * overlap * (1 - share);
              keepInside(a);
              keepInside(b);
            }
          }
        }
      }
    }

    function updateProjectiles(dt) {
      const drag = Math.exp(-3.5 * dt);
      for (const item of [...world.ejected, ...world.viruses]) {
        item.x = clamp(item.x + item.vx * dt, 0, WORLD);
        item.y = clamp(item.y + item.vy * dt, 0, WORLD);
        item.vx *= drag;
        item.vy *= drag;
      }

      const spawned = [];
      world.ejected = world.ejected.filter((pellet) => {
        const virus = world.viruses.find((v) => Math.hypot(v.x - pellet.x, v.y - pellet.y) < radiusOf(v.mass));
        if (!virus) return true;
        virus.feeds++;
        virus.mass += 6;
        const speed = Math.hypot(pellet.vx, pellet.vy) || 1;
        const dirX = pellet.vx / speed;
        const dirY = pellet.vy / speed;
        virus.vx += dirX * VIRUS_NUDGE;
        virus.vy += dirY * VIRUS_NUDGE;
        if (virus.feeds >= VIRUS_FEEDS_TO_SHOOT) {
          virus.feeds = 0;
          virus.mass = VIRUS_MASS;
          if (world.viruses.length + spawned.length < MAX_VIRUSES) {
            const child = makeVirus(virus.x, virus.y);
            child.vx = dirX * VIRUS_SHOT_SPEED;
            child.vy = dirY * VIRUS_SHOT_SPEED;
            spawned.push(child);
          }
        }
        return false;
      });
      world.viruses.push(...spawned);
    }

    function eatThings() {
      const cells = allCells().sort((a, b) => b.mass - a.mass);
      const { food, viruses } = world;

      for (const cell of cells) {
        if (cell.dead) continue;
        const r = radiusOf(cell.mass);
        const covers = (item) => {
          const dx = item.x - cell.x;
          const dy = item.y - cell.y;
          return dx * dx + dy * dy < r * r;
        };

        for (let i = 0; i < food.length; i++) {
          if (covers(food[i])) {
            cell.mass += FOOD_MASS;
            food[i] = makeFood();
            world.changedFood.add(i);
          }
        }

        world.ejected = world.ejected.filter((pellet) => {
          if (cell.mass < pellet.mass * EAT_RATIO || !covers(pellet)) return true;
          cell.mass += pellet.mass;
          return false;
        });

        for (let i = viruses.length - 1; i >= 0; i--) {
          const v = viruses[i];
          if (cell.mass > v.mass * EAT_RATIO && direction(cell, v).d < r - radiusOf(v.mass) * 0.4) {
            cell.mass += v.mass;
            viruses.splice(i, 1);
            pop(cell);
          }
        }

        for (const prey of cells) {
          if (prey.owner === cell.owner || prey.dead || cell.mass < prey.mass * EAT_RATIO) continue;
          if (direction(cell, prey).d < radiusOf(cell.mass) - radiusOf(prey.mass) * 0.4) {
            cell.mass += prey.mass;
            prey.dead = true;
            cell.owner.kills++;
          }
        }
      }

      while (viruses.length < VIRUS_COUNT) viruses.push(makeVirus());
    }

    // Advances the game and returns the human players who were eaten (now removed).
    function update(dt) {
      world.time += dt;

      for (const owner of world.owners) {
        if (owner.bot) {
          if (!owner.cells.length) {
            if (world.time >= owner.respawnAt) {
              owner.color = pick(COLORS);
              world.version++;
              spawn(owner, rand(START_MASS, 80));
            }
          } else if (world.time >= owner.thinkAt) {
            owner.thinkAt = world.time + rand(0.12, 0.3);
            think(owner);
          }
        } else {
          owner.ejectTimer -= dt;
          if (owner.ejecting && owner.ejectTimer <= 0) {
            eject(owner);
            owner.ejectTimer = 0.1;
          }
        }
      }

      for (const owner of world.owners) {
        for (const cell of owner.cells) moveCell(cell, dt);
        resolveSiblings(owner);
      }
      updateProjectiles(dt);
      eatThings();

      const eaten = [];
      for (const owner of world.owners) {
        const alive = owner.cells.filter((c) => !c.dead);
        if (owner.bot && owner.cells.length && !alive.length) owner.respawnAt = world.time + rand(2, 6);
        owner.cells = alive;
        if (owner.bot) continue;
        if (alive.length) owner.peak = Math.max(owner.peak, totalMass(owner));
        else eaten.push(owner);
      }
      eaten.forEach(removePlayer);
      return eaten;
    }

    function statsOf(owner) {
      return { score: Math.floor(owner.peak), seconds: Math.floor(world.time - owner.bornAt), kills: owner.kills };
    }

    function leader() {
      let best = null;
      let bestMass = 0;
      for (const owner of world.owners) {
        const mass = totalMass(owner);
        if (mass > bestMass) {
          best = owner;
          bestMass = mass;
        }
      }
      return best;
    }

    function standings(id) {
      const ranked = world.owners
        .filter((o) => o.cells.length)
        .map((o) => ({ owner: o, mass: totalMass(o) }))
        .sort((a, b) => b.mass - a.mass);
      const row = ({ owner }, i) => ({ rank: i + 1, name: owner.name, me: owner.id === id });
      const rows = ranked.slice(0, 10).map(row);
      const mine = ranked.findIndex((e) => e.owner.id === id);
      if (mine >= 10) rows.push(row(ranked[mine], mine));
      return {
        rows,
        alive: ranked.length,
        total: world.owners.length,
        humans: world.owners.filter((o) => !o.bot).length,
        bots: ranked.filter((e) => e.owner.bot).length,
      };
    }

    world.food = Array.from({ length: FOOD_COUNT }, makeFood);
    world.viruses = Array.from({ length: VIRUS_COUNT }, () => makeVirus());
    for (let i = 0; i < BOT_COUNT; i++) {
      const bot = makeOwner(BOT_NAMES[i % BOT_NAMES.length], pick(COLORS), true);
      spawn(bot, rand(START_MASS, 220));
      world.owners.push(bot);
    }

    return Object.assign(world, { addPlayer, removePlayer, split, setEjecting, update, statsOf, leader, standings });
  }

  const api = { WORLD, FOOD_RADIUS, EJECT_MASS, COLORS, pick, clamp, radiusOf, totalMass, centerOf, createWorld };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.World = api;
})(this);
