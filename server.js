const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const yts = require('yt-search');

const PORT = process.env.PORT || 3000;
const MAX_QUEUE = 50;
const MAX_ROOMS = 200;
const GRACE_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MS = 6 * 60 * 60 * 1000;
const SUGGEST_CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const SEARCH_RAW = 15;
const MAX_QUERY = 100;
const MAX_PAYLOAD = 16 * 1024;
const CODE_RE = /^\d{4}$/;
const VID_RE = /^[\w-]{6,20}$/;
const THUMB_RE = /^https:\/\/i\.ytimg\.com\//;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });

const rooms = new Map();

const clip = (v, n) => String(v ?? '').slice(0, n);

const ipOf = req => {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
};

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const buckets = new Map();

const hit = (name, key, windowMs) => {
  const k = `${name}:${key}`;
  const now = Date.now();
  let b = buckets.get(k);
  if (!b || now >= b.reset) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(k, b);
  }
  b.count += 1;
  return b.count;
};

const hits = (name, key) => {
  const b = buckets.get(`${name}:${key}`);
  return b && Date.now() < b.reset ? b.count : 0;
};

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now >= b.reset) buckets.delete(k);
}, 5 * 60 * 1000);
sweep.unref();

const limitHttp = (name, max, windowMs) => (req, res, next) => {
  if (hit(name, ipOf(req), windowMs) > max) {
    return res.status(429).json({ error: 'Quá nhiều yêu cầu, thử lại sau' });
  }
  next();
};

const cacheGet = (map, key, ttl) => {
  const h = map.get(key);
  return h && Date.now() - h.at < ttl ? h.items : null;
};

const cacheSet = (map, key, items) => {
  if (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, { at: Date.now(), items });
};

const newCode = () => {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
};

const sendTo = (ws, obj) => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
};

const snapshot = room => ({
  type: 'state',
  queue: room.queue,
  current: room.current,
  playing: room.playing,
  tvOnline: Boolean(room.tv)
});

const broadcast = room => {
  const msg = JSON.stringify(snapshot(room));
  if (room.tv && room.tv.readyState === 1) room.tv.send(msg);
  room.controllers.forEach(c => { if (c.readyState === 1) c.send(msg); });
};

const advance = room => {
  room.current = room.queue.shift() || null;
  room.playing = false;
  broadcast(room);
};

const destroyRoom = code => {
  const room = rooms.get(code);
  if (!room) return;
  clearTimeout(room.expire);
  room.controllers.forEach(c => {
    sendTo(c, { type: 'error', message: 'Phòng đã đóng', fatal: true });
    c.close();
  });
  if (room.tv) room.tv.close();
  rooms.delete(code);
};

const handleCreate = (ws, m) => {
  const code = clip(m.code, 4);
  const saved = CODE_RE.test(code) ? rooms.get(code) : null;

  if (saved && m.secret && safeEq(m.secret, saved.secret)) {
    if (saved.tv && saved.tv !== ws) saved.tv.close();
    clearTimeout(saved.expire);
    saved.expire = null;
    saved.tv = ws;
    ws.ctx = { code: saved.code, role: 'tv' };
    sendTo(ws, { type: 'created', code: saved.code, secret: saved.secret });
    broadcast(saved);
    return;
  }

  if (rooms.size >= MAX_ROOMS) {
    sendTo(ws, { type: 'error', message: 'Máy chủ đang đầy phòng, thử lại sau', fatal: true });
    return;
  }

  const fresh = newCode();
  const secret = crypto.randomBytes(16).toString('hex');
  const room = {
    code: fresh,
    secret,
    tv: ws,
    controllers: new Set(),
    queue: [],
    current: null,
    playing: false,
    expire: null
  };
  rooms.set(fresh, room);
  ws.ctx = { code: fresh, role: 'tv' };
  sendTo(ws, { type: 'created', code: fresh, secret });
  broadcast(room);
};

const handleJoin = (ws, ip, m) => {
  const code = clip(m.code, 4);
  const room = CODE_RE.test(code) ? rooms.get(code) : null;

  if (hits('joinfail', ip) >= 20) {
    sendTo(ws, { type: 'error', message: 'Nhập sai quá nhiều lần, thử lại sau 10 phút', fatal: true });
    return;
  }

  if (!room) {
    hit('joinfail', ip, 10 * 60 * 1000);
    sendTo(ws, { type: 'error', message: 'Phòng không tồn tại', fatal: true });
    return;
  }

  room.controllers.add(ws);
  ws.ctx = { code: room.code, role: 'controller' };
  sendTo(ws, { type: 'joined', code: room.code });
  sendTo(ws, snapshot(room));
};

const handleController = (ws, room, m) => {
  switch (m.type) {
    case 'add': {
      const s = m.song;
      if (!s || typeof s !== 'object' || !VID_RE.test(String(s.videoId))) {
        sendTo(ws, { type: 'error', message: 'Bài hát không hợp lệ' });
        return;
      }
      if (room.queue.length >= MAX_QUEUE) {
        sendTo(ws, { type: 'error', message: 'Hàng chờ đã đầy' });
        return;
      }
      const videoId = String(s.videoId);
      if ([room.current, ...room.queue].some(x => x && x.videoId === videoId)) return;

      const thumb = clip(s.thumb, 300);
      room.queue.push({
        id: crypto.randomUUID(),
        videoId,
        title: clip(s.title, 200),
        thumb: THUMB_RE.test(thumb) ? thumb : '',
        channel: clip(s.channel, 100),
        duration: clip(s.duration, 20),
        mode: s.mode === 'music' ? 'music' : 'karaoke'
      });
      if (!room.current) advance(room);
      else broadcast(room);
      return;
    }
    case 'promote': {
      const i = room.queue.findIndex(s => s.id === m.id);
      if (i <= 0) return;
      const [song] = room.queue.splice(i, 1);
      room.queue.unshift(song);
      broadcast(room);
      return;
    }
    case 'remove': {
      const before = room.queue.length;
      room.queue = room.queue.filter(s => s.id !== m.id);
      if (room.queue.length !== before) broadcast(room);
      return;
    }
    case 'reorder': {
      const i = room.queue.findIndex(s => s.id === m.id);
      if (i < 0) return;
      const [song] = room.queue.splice(i, 1);
      const j = room.queue.findIndex(s => s.id === m.beforeId);
      room.queue.splice(j < 0 ? room.queue.length : j, 0, song);
      broadcast(room);
      return;
    }
    case 'skip':
      if (room.current && room.current.id === m.id) advance(room);
      return;
    case 'control':
      if (m.action === 'toggle') sendTo(room.tv, { type: 'control', action: 'toggle' });
      return;
  }
};

const handleTv = (room, m) => {
  switch (m.type) {
    case 'ended':
      if (room.current && room.current.id === m.id) advance(room);
      return;
    case 'playstate':
      room.playing = Boolean(m.value);
      broadcast(room);
      return;
  }
};

wss.on('connection', (ws, req) => {
  const ip = ipOf(req);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', err => console.error('Lỗi WebSocket:', err.message));

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.type !== 'string') return;

    if (m.type === 'create') {
      if (!ws.ctx) handleCreate(ws, m);
      return;
    }
    if (m.type === 'join') {
      if (!ws.ctx) handleJoin(ws, ip, m);
      return;
    }

    const ctx = ws.ctx;
    if (!ctx) return;
    const room = rooms.get(ctx.code);
    if (!room) return;

    if (ctx.role === 'controller') handleController(ws, room, m);
    else if (room.tv === ws) handleTv(room, m);
  });

  ws.on('close', () => {
    const ctx = ws.ctx;
    if (!ctx) return;
    const room = rooms.get(ctx.code);
    if (!room) return;

    if (ctx.role === 'controller') {
      room.controllers.delete(ws);
      return;
    }
    if (room.tv !== ws) return;
    room.tv = null;
    broadcast(room);
    clearTimeout(room.expire);
    room.expire = setTimeout(() => destroyRoom(room.code), GRACE_MS);
  });
});

const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);
heartbeat.unref();
server.on('close', () => clearInterval(heartbeat));

const searchCache = new Map();
const suggestCache = new Map();

app.get('/api/search', limitHttp('search', 30, 60 * 1000), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, MAX_QUERY);
  const mode = req.query.mode === 'music' ? 'music' : 'karaoke';
  if (!q) return res.json({ items: [] });

  const key = `${mode}:${q.toLowerCase()}`;
  const cached = cacheGet(searchCache, key, SEARCH_CACHE_MS);
  if (cached) return res.json({ items: cached });

  try {
    const r = await yts(mode === 'karaoke' ? `${q} karaoke` : q);
    const items = r.videos.slice(0, SEARCH_RAW).map(v => ({
      videoId: v.videoId,
      title: v.title,
      thumb: v.thumbnail,
      channel: v.author?.name || '',
      duration: v.timestamp || ''
    }));
    if (items.length) cacheSet(searchCache, key, items);
    res.json({ items });
  } catch (err) {
    console.error('Lỗi tìm kiếm:', err.message);
    res.status(502).json({ error: 'Không tìm được, thử lại sau' });
  }
});

app.get('/api/suggest', limitHttp('suggest', 60, 60 * 1000), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, MAX_QUERY);
  if (!q) return res.json({ items: [] });

  const cached = cacheGet(suggestCache, q.toLowerCase(), SUGGEST_CACHE_MS);
  if (cached) return res.json({ items: cached });

  try {
    const url = 'https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=vi&ie=utf-8&oe=utf-8&q=' + encodeURIComponent(q);
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    const data = await r.json();
    const items = (Array.isArray(data[1]) ? data[1] : []).slice(0, 6).map(x => String(x));
    if (items.length) cacheSet(suggestCache, q.toLowerCase(), items);
    res.json({ items });
  } catch {
    res.json({ items: [] });
  }
});

app.get('/api/ping', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*').json({ app: 'singbox' });
});

app.get('/api/qr', async (req, res) => {
  const code = String(req.query.code || '');
  if (!CODE_RE.test(code) || !rooms.has(code)) return res.status(404).end();
  try {
    const url = `${req.protocol}://${req.get('host')}/controller.html?code=${code}`;
    const png = await QRCode.toBuffer(url, { width: 400 });
    res.set('Cache-Control', 'no-store').type('png').send(png);
  } catch (err) {
    console.error('Lỗi tạo QR:', err.message);
    res.status(500).end();
  }
});

const lanIp = () => {
  const nets = Object.values(os.networkInterfaces()).flat();
  const candidates = nets.filter(i => i.family === 'IPv4' && !i.internal);
  const lan = candidates.find(i =>
    i.address.startsWith('192.168.') ||
    i.address.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(i.address)
  );
  return (lan || candidates[0])?.address || 'localhost';
};

server.listen(PORT, '0.0.0.0', () => {
  const base = `http://${lanIp()}:${PORT}`;
  console.log('SingBox đang chạy');
  console.log(`Trang chọn:  ${base}/`);
  console.log(`TV:          ${base}/tv.html`);
  console.log(`Điều khiển:  ${base}/controller.html`);
});