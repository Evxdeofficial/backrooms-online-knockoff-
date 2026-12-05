import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 3000;
const N = 203, PS = 3;
const NEED = 5;                       // items the team must collect before the door opens
const SPAWN_P = 1 / 117;               // per absent monster, per second
const VANISH_P = 2 / 9;               // each time nobody is looking at a monster any more
const HALF_FOV = Math.atan(.66);      // same field of view as the client
const rnd = n => Math.random() * n | 0;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8'
};

const MONSTERS = [
  { n: 'Ole', sp: PS * .25, dmg: 100, rate: 2.4 },
  { n: 'Jan Halvar', sp: PS * .6, dmg: 40, rate: 1.2 },
  { n: 'Knut Egil', sp: PS * .5, dmg: 25, rate: .6 }
];
const resetEntity = e => Object.assign(e, {
  on: false, x: 0, y: 0, cd: 1, tx: undefined, ty: undefined, flee: 0, fleeId: 0, seenT: 0
});

function genMap() {
  const M = new Uint8Array(N * N);
  M.fill(1);
  M[N + 1] = 0;
  const st = [[1, 1]];
  while (st.length) {
    const [x, y] = st[st.length - 1];
    const nb = [[2, 0], [-2, 0], [0, 2], [0, -2]].filter(([p, q]) => {
      const u = x + p, v = y + q;
      return u > 0 && v > 0 && u < N - 1 && v < N - 1 && M[v * N + u];
    });
    if (!nb.length) { st.pop(); continue; }
    const [p, q] = nb[rnd(nb.length)];
    M[(y + q / 2) * N + x + p / 2] = 0;
    M[(y + q) * N + x + p] = 0;
    st.push([x + p, y + q]);
  }
  for (let i = 0; i < N * N / 14; i++) {
    const x = 1 + rnd(N - 2), y = 1 + rnd(N - 2), o = (u, v) => !M[v * N + u];
    if (M[y * N + x] && ((o(x - 1, y) && o(x + 1, y)) !== (o(x, y - 1) && o(x, y + 1)))) M[y * N + x] = 0;
  }
  for (let k = 0; k < 225; k++) {
    const w = 3 + 2 * rnd(3), h = 3 + 2 * rnd(3), x0 = 1 + rnd(N - w - 1), y0 = 1 + rnd(N - h - 1);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) M[(y0 + j) * N + x0 + i] = (i % 2 && j % 2 && Math.random() < .5) ? 1 : 0;
  }
  M[(N >> 1 | 1) * (N + 1)] = 0;
  return M;
}

function bfsFrom(M, sx0, sy0, D, Q) {
  D.fill(-1);
  let h = 0, t = 0;
  const s = (sy0 | 0) * N + (sx0 | 0);
  D[s] = 0;
  Q[t++] = s;
  while (h < t) {
    const c = Q[h++], d = D[c] + 1;
    for (const o of [1, -1, N, -N]) {
      const n = c + o;
      if (!M[n] && D[n] < 0) { D[n] = d; Q[t++] = n; }
    }
  }
}

const rooms = new Map();
const clientToRoom = new Map();
let nextPlayerId = 1;

function makeCode() {
  let code = '';
  do {
    code = String(100000 + rnd(900000));
  } while (rooms.has(code));
  return code;
}

function sanitizeName(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 16);
  return clean || 'Player';
}

function sendTo(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcastRoom(room, obj) {
  const msg = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(msg);
  }
}

function newPlayer(id, name, ws) {
  const s = (N >> 1 | 1) + .5;
  // D / fAt: cached path-distance field from this player (refreshed 4x per second, only when a monster needs it)
  return { id, name: sanitizeName(name), x: s, y: s, a: Math.random() * 6.28, hp: 200, alive: true, ws, D: null, fAt: -1, fluteUntil: 0, escaped: false, lockT: -9 };
}

function sendLobbyUpdate(room) {
  const list = [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    isHost: p.id === room.hostId
  }));
  for (const p of room.players.values()) {
    sendTo(p.ws, {
      type: 'lobby',
      youId: p.id,
      code: room.code,
      status: room.status,
      hostId: room.hostId,
      players: list
    });
  }
}

function createRoom(hostWs, name) {
  const code = makeCode();
  const playerId = nextPlayerId++;
  const room = {
    code,
    hostId: playerId,
    status: 'lobby',
    M: genMap(),
    Q: new Int32Array(N * N),
    time: 0,
    D0: new Int32Array(N * N),
    items: [], door: null, doorOpen: false, collected: 0, escapedCount: 0,
    spawnAcc: 0,
    players: new Map([[playerId, newPlayer(playerId, name, hostWs)]]),
    entities: MONSTERS.map(m => resetEntity({ ...m }))
  };
  rooms.set(code, room);
  clientToRoom.set(hostWs, { code, playerId });
  sendLobbyUpdate(room);
  return room;
}

function startRoomGame(room) {
  const startCoord = (N >> 1 | 1) + .5;
  room.status = 'playing';
  room.time = 0;
  room.spawnAcc = 0;
  room.entities.forEach(resetEntity);   // all monsters start absent and spawn randomly
  placeGoals(room);
  for (const p of room.players.values()) {
    p.x = startCoord;
    p.y = startCoord;
    p.a = Math.random() * 6.28;
    p.hp = 200;
    p.alive = true;
    p.fAt = -1;
    p.fluteUntil = 0;
    p.escaped = false;
    p.lockT = -9;
    sendTo(p.ws, {
      type: 'game_start',
      code: room.code,
      playerId: p.id,
      N,
      map: Array.from(room.M),
      x: p.x,
      y: p.y,
      a: p.a,
      hp: p.hp,
      items: room.items.map(({ id, x, y }) => ({ id, x, y })),
      door: room.door,
      need: NEED
    });
  }
}

/* Door = the cell furthest (by path) from the start. Items = NEED random cells far from start and from each other. */
function placeGoals(room) {
  const s = N >> 1 | 1, D0 = room.D0;
  bfsFrom(room.M, s + .5, s + .5, D0, room.Q);
  let best = s * N + s;
  for (let i = 0; i < N * N; i++) if (D0[i] > D0[best]) best = i;
  room.door = { x: best % N + .5, y: (best / N | 0) + .5 };
  room.items = [];
  for (let sep = 25; room.items.length < NEED && sep >= 0; sep -= 5) {   // relax spacing only if needed
    for (let t = 0; t < 8000 && room.items.length < NEED; t++) {
      const k = rnd(N * N);
      if (room.M[k] || D0[k] < 40) continue;
      const x = k % N + .5, y = (k / N | 0) + .5;
      if (Math.hypot(x - room.door.x, y - room.door.y) < 15) continue;
      if (room.items.some(it => Math.hypot(it.x - x, it.y - y) < sep)) continue;
      room.items.push({ id: room.items.length, x, y, taken: false });
    }
  }
  room.collected = 0;
  room.doorOpen = false;
  room.escapedCount = 0;
}

function destroyRoom(room, reason) {
  broadcastRoom(room, { type: 'room_destroyed', reason });
  for (const p of room.players.values()) clientToRoom.delete(p.ws);
  rooms.delete(room.code);
}

function activeRoomPlayers(room) {
  return [...room.players.values()].filter(p => p.alive && !p.escaped);
}

/* Game over when nobody is left in the maze: win if at least one player got out, otherwise loss. */
function endIfDone(room) {
  if (activeRoomPlayers(room).length > 0) return false;
  destroyRoom(room, room.escapedCount > 0 ? 'You escaped the Backrooms.' : 'All players died.');
  return true;
}

function nearestRoomPlayer(room, x, y) {
  let best = null, bd = Infinity;
  for (const p of activeRoomPlayers(room)) {
    const d = Math.hypot(p.x - x, p.y - y);
    if (d < bd) { bd = d; best = p; }
  }
  return { player: best, dist: bd };
}

function field(room, p) {
  if (!p.D) p.D = new Int32Array(N * N);
  if (room.time - p.fAt >= .25) { bfsFrom(room.M, p.x, p.y, p.D, room.Q); p.fAt = room.time; }
  return p.D;
}

/* Does player p have the monster in view? Same cone as the client, and no wall in between. */
function sees(room, p, e) {
  const dx = e.x - p.x, dy = e.y - p.y, d = Math.hypot(dx, dy);
  if (d < .3) return true;
  const df = Math.atan2(Math.sin(Math.atan2(dy, dx) - p.a), Math.cos(Math.atan2(dy, dx) - p.a));
  if (Math.abs(df) > HALF_FOV) return false;
  const steps = Math.ceil(d / .1);
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (room.M[((p.y + dy * t) | 0) * N + ((p.x + dx * t) | 0)]) return false;
  }
  return true;
}

/* 1/80 per second per absent monster: appears in a 14x14 area around a random living player */
function trySpawn(room, e) {
  const list = activeRoomPlayers(room);
  if (!list.length) return;
  const p = list[rnd(list.length)], D = field(room, p), cx = p.x | 0, cy = p.y | 0, c = [];
  for (let j = -7; j < 7; j++) {
    for (let i = -7; i < 7; i++) {
      const x = cx + i, y = cy + j;
      if (x < 1 || y < 1 || x >= N - 1 || y >= N - 1) continue;
      const k = y * N + x;
      if (!room.M[k] && D[k] >= 4 && Math.hypot(x + .5 - p.x, y + .5 - p.y) >= 3) c.push(k);
    }
  }
  if (!c.length) return;
  const k = c[rnd(c.length)];
  Object.assign(e, { on: true, x: k % N + .5, y: (k / N | 0) + .5, cd: 1, tx: undefined, ty: undefined, flee: 0, fleeId: 0, seenT: 0 });
  if (e.n === 'Knut Egil' && p.fluteUntil > room.time) { e.flee = p.fluteUntil - room.time; e.fleeId = p.id; }
  broadcastRoom(room, { type: 'spawn', n: e.n, target: p.id });
}

function despawn(room, e) {
  e.on = false;
  e.flee = 0;
  e.tx = undefined;
  broadcastRoom(room, { type: 'despawn', n: e.n });
}

/* Moves e towards p (chase) or away from p (flee, 2x speed). Returns 'stuck' if a fleeing monster is cornered. */
function stepEntity(room, e, p, dt, flee) {
  const D = field(room, p), ci = (e.y | 0) * N + (e.x | 0);
  let tx, ty;
  if (!flee && D[ci] === 0) {
    tx = p.x; ty = p.y; e.tx = undefined;
  } else {
    if (e.tx === undefined || Math.hypot(e.tx - e.x, e.ty - e.y) < .06) {
      let b = -1, bd = flee ? D[ci] : 1e9;
      for (const o of [1, -1, N, -N]) {
        const n = ci + o, d = D[n];
        if (room.M[n] || d < 0) continue;
        if (flee ? d > bd : d < bd) { bd = d; b = n; }
      }
      if (b < 0) return flee ? 'stuck' : undefined;
      e.tx = b % N + .5;
      e.ty = (b / N | 0) + .5;
    }
    tx = e.tx; ty = e.ty;
  }
  const dx = tx - e.x, dy = ty - e.y, l = Math.hypot(dx, dy) || 1, s = Math.min(e.sp * (flee ? 2 : 1) * dt, l);
  e.x += dx / l * s;
  e.y += dy / l * s;
}

function removeClient(ws) {
  const info = clientToRoom.get(ws);
  if (!info) return;
  clientToRoom.delete(ws);
  const room = rooms.get(info.code);
  if (!room) return;
  room.players.delete(info.playerId);
  if (room.players.size === 0) {
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === info.playerId) {
    const nextHost = room.players.values().next().value;
    if (nextHost) room.hostId = nextHost.id;
  }
  if (room.status === 'lobby') {
    sendLobbyUpdate(room);
  } else {
    endIfDone(room);
  }
}

function tickRoom(room, dt) {
  if (room.status !== 'playing') return;
  let aliveList = activeRoomPlayers(room);
  if (!aliveList.length) { endIfDone(room); return; }
  room.time += dt;

  /* items, door and escape */
  for (const p of aliveList) {
    for (const it of room.items) {
      if (!it.taken && Math.hypot(it.x - p.x, it.y - p.y) < .8) { it.taken = true; room.collected++; }
    }
  }
  if (!room.doorOpen && room.collected >= NEED) room.doorOpen = true;
  for (const p of aliveList) {
    if (room.door && Math.hypot(room.door.x - p.x, room.door.y - p.y) < 1) {
      if (room.doorOpen) {
        p.escaped = true;
        room.escapedCount++;
        sendTo(p.ws, { type: 'escaped' });
      } else if (room.time - p.lockT > 1.5) {
        p.lockT = room.time;
        sendTo(p.ws, { type: 'locked' });
      }
    }
  }
  aliveList = activeRoomPlayers(room);
  if (!aliveList.length) { endIfDone(room); return; }

  if ((room.spawnAcc += dt) >= 1) {
    room.spawnAcc -= 1;
    for (const e of room.entities) {
      if (!e.on && Math.random() < SPAWN_P) trySpawn(room, e);
    }
  }

  for (const e of room.entities) {
    if (!e.on) continue;

    /* 2/9 chance to vanish each time nobody is looking at it any more */
    if (aliveList.some(p => sees(room, p, e))) {
      e.seenT += dt;
    } else {
      if (e.seenT > .3 && Math.random() < VANISH_P) { despawn(room, e); continue; }
      e.seenT = 0;
    }

    e.cd -= dt;
    const { player: p, dist } = nearestRoomPlayer(room, e.x, e.y);
    if (!p) continue;

    if (e.flee > 0) {                       // scared away by the flute
      e.flee -= dt;
      const fp = room.players.get(e.fleeId);
      const from = fp && fp.alive && !fp.escaped ? fp : p;
      if (e.flee <= 0 || stepEntity(room, e, from, dt, true) === 'stuck') despawn(room, e);
      continue;                             // a fleeing monster never attacks
    }

    if (dist > .75) stepEntity(room, e, p, dt, false);
    const { player: pAfter, dist: dAfter } = nearestRoomPlayer(room, e.x, e.y);
    if (pAfter && dAfter < 1 && e.cd <= 0) {
      e.cd = e.rate;
      pAfter.hp = Math.max(0, pAfter.hp - e.dmg);
      sendTo(pAfter.ws, { type: 'hit', dmg: e.dmg, hp: pAfter.hp });
      if (pAfter.hp <= 0) {
        pAfter.alive = false;
        sendTo(pAfter.ws, { type: 'dead' });
        if (endIfDone(room)) return;
      }
    }
  }

  const pList = [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    x: p.x,
    y: p.y,
    a: p.a,
    hp: p.hp,
    alive: p.alive && !p.escaped,
    escaped: p.escaped
  }));
  const eList = room.entities.map(e => ({
    n: e.n,
    on: e.on,
    x: e.x,
    y: e.y,
    flee: e.flee > 0
  }));
  broadcastRoom(room, {
    type: 'state', players: pList, entities: eList,
    got: room.items.filter(i => i.taken).map(i => i.id),
    open: room.doorOpen
  });
}

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); }   // so "fl%C3%B8yte.mp3" finds "fløyte.mp3"
  catch { res.writeHead(400); res.end('Bad request'); return; }
  if (urlPath === '/') urlPath = '/backrooms.html';
  const root = path.resolve('.');
  const filePath = path.resolve(root, '.' + urlPath);
  const ext = path.extname(filePath).toLowerCase();
  if (!filePath.startsWith(root + path.sep) || !MIME[ext] || path.basename(filePath) === 'server.js' ||
      !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const size = fs.statSync(filePath).size, type = MIME[ext];
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {               // Range requests (needed for audio in Safari)
    let s, e;
    if (m[1] === '') { s = Math.max(0, size - Number(m[2])); e = size - 1; }
    else { s = Number(m[1]); e = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
    if (s > e || s >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1 });
    fs.createReadStream(filePath, { start: s, end: e }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
  fs.createReadStream(filePath).pipe(res);
});

const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  ws.on('error', () => {});
  ws.on('message', raw => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (!data || typeof data !== 'object') return;

    if (data.type === 'create_room') {
      removeClient(ws);
      createRoom(ws, data.name);
    } else if (data.type === 'join_room') {
      const code = String(data.code || '').trim();
      const room = rooms.get(code);
      if (!room) {
        sendTo(ws, { type: 'error', message: 'No backroom found with that 6-digit code.' });
        return;
      }
      if (room.status === 'playing') {
        sendTo(ws, { type: 'error', message: 'Cannot join: this backroom game has already started.' });
        return;
      }
      removeClient(ws);
      const playerId = nextPlayerId++;
      room.players.set(playerId, newPlayer(playerId, data.name, ws));
      clientToRoom.set(ws, { code: room.code, playerId });
      sendLobbyUpdate(room);
    } else if (data.type === 'start_game') {
      const info = clientToRoom.get(ws);
      if (!info) return;
      const room = rooms.get(info.code);
      if (!room || room.hostId !== info.playerId || room.status !== 'lobby') return;
      startRoomGame(room);
    } else if (data.type === 'move') {
      const info = clientToRoom.get(ws);
      if (!info) return;
      const room = rooms.get(info.code);
      if (!room || room.status !== 'playing') return;
      const p = room.players.get(info.playerId);
      if (!p || !p.alive || p.escaped) return;
      if (Number.isFinite(data.x) && Number.isFinite(data.y) && data.x > 0 && data.y > 0 && data.x < N && data.y < N) {
        p.x = data.x;
        p.y = data.y;
      }
      if (Number.isFinite(data.a)) p.a = data.a;
    } else if (data.type === 'flute') {
      /* Client: {type:'flute', dur: <seconds the flute sound lasts>}. Knut Egil flees if this player is his target. */
      const info = clientToRoom.get(ws);
      if (!info) return;
      const room = rooms.get(info.code);
      if (!room || room.status !== 'playing') return;
      const p = room.players.get(info.playerId);
      if (!p || !p.alive || p.escaped || p.fluteUntil > room.time) return;
      const dur = Math.min(15, Math.max(1, Number(data.dur) || 6.5));
      p.fluteUntil = room.time + dur;
      for (const e of room.entities) {
        if (e.n === 'Knut Egil' && e.on && nearestRoomPlayer(room, e.x, e.y).player === p) {
          e.flee = dur;
          e.fleeId = p.id;
        }
      }
    } else if (data.type === 'leave_room') {
      removeClient(ws);
      sendTo(ws, { type: 'left_room' });
    }
  });

  ws.on('close', () => {
    removeClient(ws);
  });
});

/* keep idle websocket connections alive on hosts that time them out */
setInterval(() => { for (const c of wss.clients) { try { c.ping(); } catch {} } }, 25000);

let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(.05, (now - last) / 1000);
  last = now;
  for (const room of [...rooms.values()]) {
    tickRoom(room, dt);
  }
}, 50);

server.listen(PORT, () => {
  console.log(`Backrooms server listening on port ${PORT}`);
});
