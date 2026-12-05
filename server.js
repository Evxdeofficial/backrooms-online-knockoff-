import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 3000;
const N = 203, PS = 3;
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
  const M = genMap();
  const D = new Int32Array(N * N);
  const Q = new Int32Array(N * N);
  const startCoord = (N >> 1 | 1) + .5;
  const playerId = nextPlayerId++;
  const hostPlayer = {
    id: playerId,
    name: sanitizeName(name),
    x: startCoord,
    y: startCoord,
    a: Math.random() * 6.28,
    hp: 200,
    alive: true,
    ws: hostWs
  };
  const room = {
    code,
    hostId: playerId,
    status: 'lobby',
    M,
    D,
    Q,
    spawnAcc: 0,
    players: new Map([[playerId, hostPlayer]]),
    entities: [
      { n: 'Ole', sp: PS * .25, dmg: 100, rate: 2.4, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined },
      { n: 'Jan Halvar', sp: PS * .6, dmg: 40, rate: 1.2, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined },
      { n: 'Knut Egil', sp: PS * .5, dmg: 25, rate: .6, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined }
    ]
  };
  rooms.set(code, room);
  clientToRoom.set(hostWs, { code, playerId });
  sendLobbyUpdate(room);
  return room;
}

function broadcastRoom(room, obj) {
  const msg = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(msg);
  }
}

function startRoomGame(room) {
  const startCoord = (N >> 1 | 1) + .5;
  room.status = 'playing';
  room.spawnAcc = 0;
  for (const e of room.entities) {
    e.on = false;
    e.x = 0;
    e.y = 0;
    e.cd = 1;
    e.relocT = 40;
    e.tx = undefined;
    e.ty = undefined;
  }
  for (const p of room.players.values()) {
    p.x = startCoord;
    p.y = startCoord;
    p.a = Math.random() * 6.28;
    p.hp = 200;
    p.alive = true;
    sendTo(p.ws, {
      type: 'game_start',
      code: room.code,
      playerId: p.id,
      N,
      map: Array.from(room.M),
      x: p.x,
      y: p.y,
      a: p.a,
      hp: p.hp
    });
  }
}

function activeRoomPlayers(room) {
  return [...room.players.values()].filter(p => p.alive);
}

function relocateToPlayerGrid(room, e) {
  const list = activeRoomPlayers(room);
  if (!list.length) return false;
  const targetPlayer = list[rnd(list.length)];
  const cx = targetPlayer.x | 0, cy = targetPlayer.y | 0;
  const candidates = [];
  for (let j = -10; j < 10; j++) {
    for (let i = -10; i < 10; i++) {
      const x = cx + i, y = cy + j;
      if (x < 1 || y < 1 || x >= N - 1 || y >= N - 1) continue;
      const k = y * N + x;
      if (!room.M[k] && Math.hypot(x + .5 - targetPlayer.x, y + .5 - targetPlayer.y) >= 3) {
        candidates.push(k);
      }
    }
  }
  if (!candidates.length) return false;
  const k = candidates[rnd(candidates.length)];
  e.x = k % N + .5;
  e.y = (k / N | 0) + .5;
  e.tx = undefined;
  e.ty = undefined;
  e.on = true;
  e.cd = 1;
  e.relocT = 40;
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

function mvRoomEntity(room, e, dt) {
  const { player: p } = nearestRoomPlayer(room, e.x, e.y);
  if (!p) return;
  bfsFrom(room.M, p.x, p.y, room.D, room.Q);
  const cx = e.x | 0, cy = e.y | 0;
  let tx, ty;
  if (room.D[cy * N + cx] === 0) {
    tx = p.x; ty = p.y; e.tx = undefined;
  } else {
    if (e.tx === undefined || Math.hypot(e.tx - e.x, e.ty - e.y) < .06) {
      let b = -1, bd = 1e9;
      for (const o of [1, -1, N, -N]) {
        const n = cy * N + cx + o, d = room.D[n];
        if (room.M[n] || d < 0) continue;
        if (d < bd) { bd = d; b = n; }
      }
      if (b < 0) return;
      e.tx = b % N + .5;
      e.ty = (b / N | 0) + .5;
    }
    tx = e.tx; ty = e.ty;
  }
  const dx = tx - e.x, dy = ty - e.y, l = Math.hypot(dx, dy) || 1, s = Math.min(e.sp * dt, l);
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
  } else if (activeRoomPlayers(room).length === 0) {
    broadcastRoom(room, { type: 'room_destroyed', reason: 'All players died.' });
    for (const p of room.players.values()) clientToRoom.delete(p.ws);
    rooms.delete(room.code);
  }
}

function tickRoom(room, dt) {
  if (room.status !== 'playing') return;
  const aliveList = activeRoomPlayers(room);
  if (aliveList.length === 0) {
    broadcastRoom(room, { type: 'room_destroyed', reason: 'All players died.' });
    for (const p of room.players.values()) clientToRoom.delete(p.ws);
    rooms.delete(room.code);
    return;
  }

  if ((room.spawnAcc += dt) >= 1) {
    room.spawnAcc -= 1;
    for (const e of room.entities) {
      if (!e.on && Math.random() < 1 / 60) relocateToPlayerGrid(room, e);
    }
  }

  for (const e of room.entities) {
    if (!e.on) continue;
    e.relocT -= dt;
    if (e.relocT <= 0) {
      relocateToPlayerGrid(room, e);
      continue;
    }
    e.cd -= dt;
    const { player: p, dist } = nearestRoomPlayer(room, e.x, e.y);
    if (!p) continue;
    if (dist > .75) mvRoomEntity(room, e, dt);
    const { player: pAfter, dist: dAfter } = nearestRoomPlayer(room, e.x, e.y);
    if (pAfter && dAfter < 1 && e.cd <= 0) {
      e.cd = e.rate;
      pAfter.hp = Math.max(0, pAfter.hp - e.dmg);
      sendTo(pAfter.ws, { type: 'hit', dmg: e.dmg, hp: pAfter.hp });
      if (pAfter.hp <= 0) {
        pAfter.alive = false;
        sendTo(pAfter.ws, { type: 'dead' });
        if (activeRoomPlayers(room).length === 0) {
          broadcastRoom(room, { type: 'room_destroyed', reason: 'All players died.' });
          for (const pl of room.players.values()) clientToRoom.delete(pl.ws);
          rooms.delete(room.code);
          return;
        }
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
    alive: p.alive
  }));
  const eList = room.entities.map(e => ({
    n: e.n,
    on: e.on,
    x: e.x,
    y: e.y,
    relocT: e.relocT
  }));
  broadcastRoom(room, { type: 'state', players: pList, entities: eList });
}

const server = http.createServer((req, res) => {
  const urlPath = req.url === '/' ? '/backrooms.html' : req.url.split('?')[0];
  const filePath = path.resolve('.', '.' + urlPath);
  if (!filePath.startsWith(path.resolve('.')) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  ws.on('message', raw => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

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
      const startCoord = (N >> 1 | 1) + .5;
      const player = {
        id: playerId,
        name: sanitizeName(data.name),
        x: startCoord,
        y: startCoord,
        a: Math.random() * 6.28,
        hp: 200,
        alive: true,
        ws
      };
      room.players.set(playerId, player);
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
      if (!p || !p.alive) return;
      if (typeof data.x === 'number' && Number.isFinite(data.x) && typeof data.y === 'number' && Number.isFinite(data.y)) {
        p.x = data.x;
        p.y = data.y;
      }
      if (typeof data.a === 'number' && Number.isFinite(data.a)) p.a = data.a;
    } else if (data.type === 'leave_room') {
      removeClient(ws);
      sendTo(ws, { type: 'left_room' });
    }
  });

  ws.on('close', () => {
    removeClient(ws);
  });
});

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