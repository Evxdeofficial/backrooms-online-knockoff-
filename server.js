import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 3000;
const N = 203, PS = 3;
const M = new Uint8Array(N * N);
const D = new Int32Array(N * N);
const Q = new Int32Array(N * N);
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

function gen() {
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
}

function bfsFrom(sx0, sy0) {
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

gen();

const players = new Map();
let nextId = 1;

const E = [
  { n: 'Ole', sp: PS * .25, dmg: 100, rate: 2.4, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined },
  { n: 'Jan Halvar', sp: PS * .6, dmg: 40, rate: 1.2, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined },
  { n: 'Knut Egil', sp: PS * .5, dmg: 25, rate: .6, on: false, x: 0, y: 0, cd: 1, relocT: 40, tx: undefined, ty: undefined }
];

function activePlayers() {
  return [...players.values()].filter(p => p.alive);
}

function relocateToPlayerGrid(e) {
  const list = activePlayers();
  if (!list.length) return false;
  const targetPlayer = list[rnd(list.length)];
  const cx = targetPlayer.x | 0, cy = targetPlayer.y | 0;
  const candidates = [];
  for (let j = -10; j < 10; j++) {
    for (let i = -10; i < 10; i++) {
      const x = cx + i, y = cy + j;
      if (x < 1 || y < 1 || x >= N - 1 || y >= N - 1) continue;
      const k = y * N + x;
      if (!M[k] && Math.hypot(x + .5 - targetPlayer.x, y + .5 - targetPlayer.y) >= 3) {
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

function nearestPlayer(x, y) {
  let best = null, bd = Infinity;
  for (const p of activePlayers()) {
    const d = Math.hypot(p.x - x, p.y - y);
    if (d < bd) { bd = d; best = p; }
  }
  return { player: best, dist: bd };
}

function mvEntity(e, dt) {
  const { player: p } = nearestPlayer(e.x, e.y);
  if (!p) return;
  bfsFrom(p.x, p.y);
  const cx = e.x | 0, cy = e.y | 0;
  let tx, ty;
  if (D[cy * N + cx] === 0) {
    tx = p.x; ty = p.y; e.tx = undefined;
  } else {
    if (e.tx === undefined || Math.hypot(e.tx - e.x, e.ty - e.y) < .06) {
      let b = -1, bd = 1e9;
      for (const o of [1, -1, N, -N]) {
        const n = cy * N + cx + o, d = D[n];
        if (M[n] || d < 0) continue;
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

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.ws.readyState === 1) p.ws.send(msg);
  }
}

let spawnAcc = 0;
function tick(dt) {
  if (!activePlayers().length) return;
  if ((spawnAcc += dt) >= 1) {
    spawnAcc -= 1;
    for (const e of E) {
      if (!e.on && Math.random() < 1 / 60) relocateToPlayerGrid(e);
    }
  }

  for (const e of E) {
    if (!e.on) continue;
    e.relocT -= dt;
    if (e.relocT <= 0) {
      relocateToPlayerGrid(e);
      continue;
    }
    e.cd -= dt;
    const { player: p, dist } = nearestPlayer(e.x, e.y);
    if (!p) continue;
    if (dist > .75) mvEntity(e, dt);
    const { player: pAfter, dist: dAfter } = nearestPlayer(e.x, e.y);
    if (pAfter && dAfter < 1 && e.cd <= 0) {
      e.cd = e.rate;
      pAfter.hp = Math.max(0, pAfter.hp - e.dmg);
      if (pAfter.ws.readyState === 1) {
        pAfter.ws.send(JSON.stringify({ type: 'hit', dmg: e.dmg, hp: pAfter.hp }));
      }
      if (pAfter.hp <= 0) {
        pAfter.alive = false;
        if (pAfter.ws.readyState === 1) pAfter.ws.send(JSON.stringify({ type: 'dead' }));
      }
    }
  }

  const pList = [...players.values()].map(p => ({ id: p.id, x: p.x, y: p.y, a: p.a, hp: p.hp, alive: p.alive }));
  const eList = E.map(e => ({ n: e.n, on: e.on, x: e.x, y: e.y, relocT: e.relocT }));
  broadcast({ type: 'state', players: pList, entities: eList });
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
  const id = nextId++;
  const startCoord = (N >> 1 | 1) + .5;
  const player = { id, x: startCoord, y: startCoord, a: Math.random() * 6.28, hp: 200, alive: true, ws };
  players.set(id, player);

  ws.send(JSON.stringify({
    type: 'init',
    id,
    N,
    map: Array.from(M),
    x: player.x,
    y: player.y,
    a: player.a,
    hp: player.hp
  }));

  ws.on('message', raw => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.type === 'move' && player.alive) {
      if (typeof data.x === 'number' && Number.isFinite(data.x) && typeof data.y === 'number' && Number.isFinite(data.y)) {
        player.x = data.x;
        player.y = data.y;
      }
      if (typeof data.a === 'number' && Number.isFinite(data.a)) player.a = data.a;
    } else if (data.type === 'respawn') {
      player.x = startCoord;
      player.y = startCoord;
      player.a = Math.random() * 6.28;
      player.hp = 200;
      player.alive = true;
      ws.send(JSON.stringify({ type: 'spawned', x: player.x, y: player.y, a: player.a, hp: player.hp }));
    }
  });

  ws.on('close', () => {
    players.delete(id);
  });
});

let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(.05, (now - last) / 1000);
  last = now;
  tick(dt);
}, 50);

server.listen(PORT, () => {
  console.log(`Backrooms online server kjører på http://localhost:${PORT}`);
});