const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const STORAGE_DIR = path.join(ROOT, 'storage');
const BOTS_DIR = path.join(STORAGE_DIR, 'bots');
const MONTHS_DIR = path.join(STORAGE_DIR, 'months');
const STATE_FILE = path.join(STORAGE_DIR, 'bot_state.json');

for (const dir of [PUBLIC_DIR, STORAGE_DIR, BOTS_DIR, MONTHS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

loadEnv(path.join(ROOT, '.env'));

const PORT = Number(process.env.PORT || 3000);
const APP_NAME = process.env.APP_NAME || 'EA Mobile Bridge';
const EA_TOKEN = process.env.EA_TOKEN || process.env.BRIDGE_EA_TOKEN || 'change_me';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || 'change-this-secret';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const PUBLIC_REFRESH_MS = Number(process.env.PUBLIC_REFRESH_MS || 2000);
const ADMIN_IP_ALLOWLIST = (process.env.ADMIN_IP_ALLOWLIST || '').split(',').map(s => s.trim()).filter(Boolean);

if (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', true);
}

app.use(express.json({ limit: '300kb' }));
app.use(express.urlencoded({ extended: false }));

const loginAttempts = new Map();

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; '));

  if (acceptsHtml(req)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  }
  next();
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

app.use('/public', express.static(PUBLIC_DIR, { index: false, etag: true, maxAge: '1h' }));
app.use(express.static(PUBLIC_DIR, { index: false, etag: true, maxAge: '1h' }));

app.get('/health', (req, res) => res.json({ ok: true, app: APP_NAME, now: new Date().toISOString() }));

app.get('/api/public/meta', (req, res) => {
  res.json({ ok: true, appName: APP_NAME, refreshMs: PUBLIC_REFRESH_MS, now: new Date().toISOString() });
});

app.get('/api/public/bots', (req, res) => {
  const state = readState();
  const bots = Object.values(state.bots || {}).sort((a, b) => (b.updatedAtTs || 0) - (a.updatedAtTs || 0));
  const now = Date.now();
  const summary = {
    totalBots: bots.length,
    onlineBots: bots.filter(b => now - (b.updatedAtTs || 0) <= 15000).length,
    pausedBots: bots.filter(b => String(b.status || '').toUpperCase() === 'PAUSED').length,
    totalFloating: round2(bots.reduce((s, b) => s + num(b.floating), 0)),
    totalDayProfit: round2(bots.reduce((s, b) => s + num(b.realProfit), 0)),
    avgDd: bots.length ? round2(bots.reduce((s, b) => s + num(b.dd), 0) / bots.length) : 0
  };
  res.json({ ok: true, summary, bots: bots.map(toPublicBot) });
});

app.get('/ea/heartbeat', (req, res) => {
  const token = String(req.query.ea_token || '');
  if (token !== EA_TOKEN) {
    return res.status(403).json({ ok: false, error: 'bad_token' });
  }

  const state = readState();
  const normalized = normalizeHeartbeat(req.query);
  const botKey = normalized.botKey;
  const now = new Date();
  const updatedAt = now.toISOString();
  const updatedAtTs = now.getTime();
  const isOnline = true;

  const payload = {
    ...normalized,
    updatedAt,
    updatedAtTs,
    isOnline,
    online: true
  };

  state.bots[botKey] = payload;
  writeState(state);
  writeBotSnapshot(botKey, payload);
  const monthFile = writeMonthSnapshot(payload);

  return res.json({ ok: true, botKey, saved: true, month_file: path.basename(monthFile), server_time: updatedAt });
});

app.get('/ea/next', (req, res) => {
  const token = String(req.query.ea_token || '');
  if (token !== EA_TOKEN) {
    return res.status(403).json({ ok: false, error: 'bad_token' });
  }

  const botKey = buildBotKey(req.query.id, req.query.bot, req.query.symbol);
  const state = readState();
  const queue = ensureCommandQueue(state, botKey);
  const nextCmd = queue.find(item => item.status === 'queued');

  if (!nextCmd) {
    return res.json({ ok: true, idle: true, nonce: '', cmd: '' });
  }

  nextCmd.status = 'delivered';
  nextCmd.deliveredAt = new Date().toISOString();
  writeState(state);

  return res.json({ ok: true, nonce: nextCmd.nonce, cmd: nextCmd.cmd, createdAt: nextCmd.createdAt });
});

app.get('/ea/ack', (req, res) => {
  const token = String(req.query.ea_token || '');
  if (token !== EA_TOKEN) {
    return res.status(403).json({ ok: false, error: 'bad_token' });
  }

  const botKey = buildBotKey(req.query.id, req.query.bot, req.query.symbol);
  const nonce = String(req.query.nonce || '');
  const result = String(req.query.result || '');
  const state = readState();
  const queue = ensureCommandQueue(state, botKey);
  const item = queue.find(cmd => cmd.nonce === nonce);

  if (item) {
    item.status = 'acked';
    item.ackAt = new Date().toISOString();
    item.result = result;
    writeState(state);
  }

  return res.json({ ok: true, botKey, nonce, result });
});

app.get('/admin/login', (req, res) => {
  if (isAdminAuthenticated(req)) return res.redirect('/admin');
  res.sendFile(path.join(PUBLIC_DIR, 'admin-login.html'));
});

app.post('/admin/api/login', requireAdminAllowlist, (req, res) => {
  const ip = getIp(req);
  const limiter = consumeLoginRate(ip);
  if (!limiter.allowed) {
    return res.status(429).json({ ok: false, error: 'too_many_attempts', retryAfterSec: limiter.retryAfterSec });
  }

  const username = String(req.body.username || '');
  const password = String(req.body.password || '');

  const okUser = safeEqual(username, ADMIN_USER);
  const okPass = verifyPassword(password);

  if (!okUser || !okPass) {
    return res.status(401).json({ ok: false, error: 'invalid_credentials' });
  }

  clearLoginRate(ip);
  setAdminSessionCookie(req, res, { user: ADMIN_USER });
  return res.json({ ok: true, user: ADMIN_USER });
});

app.post('/admin/api/logout', requireAdminAuth, (req, res) => {
  clearAdminSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/admin/api/session', (req, res) => {
  const session = getAdminSession(req);
  res.json({ ok: !!session, user: session?.user || null, appName: APP_NAME });
});

app.get('/admin/api/bots', requireAdminAuth, (req, res) => {
  const state = readState();
  const bots = Object.values(state.bots || {}).sort((a, b) => (b.updatedAtTs || 0) - (a.updatedAtTs || 0));
  const commands = state.commands || {};
  res.json({
    ok: true,
    bots: bots.map(bot => ({
      ...bot,
      commands: (commands[bot.botKey] || []).slice(-10).reverse()
    }))
  });
});

app.post('/admin/api/command', requireAdminAuth, requireSameOrigin, (req, res) => {
  const botKey = String(req.body.botKey || '');
  const cmd = String(req.body.cmd || '').trim().toLowerCase();
  const allowed = new Set(['close_all', 'close_buy', 'close_sell', 'close_loss', 'close_loss_first', 'time_on', 'time_off', 'resume', 'pause', 'start', 'stop']);
  if (!botKey || !allowed.has(cmd)) {
    return res.status(400).json({ ok: false, error: 'invalid_command' });
  }

  const state = readState();
  if (!state.bots[botKey]) {
    return res.status(404).json({ ok: false, error: 'bot_not_found' });
  }

  const queue = ensureCommandQueue(state, botKey);
  const nonce = crypto.randomBytes(12).toString('hex');
  queue.push({
    nonce,
    cmd,
    status: 'queued',
    createdAt: new Date().toISOString(),
    createdBy: ADMIN_USER
  });

  if (queue.length > 50) {
    queue.splice(0, queue.length - 50);
  }

  writeState(state);
  res.json({ ok: true, botKey, nonce, cmd });
});

app.get('/admin', requireAdminPage, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((req, res) => {
  if (acceptsHtml(req)) {
    return res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
  }
  return res.status(404).json({ ok: false, error: 'not_found' });
});

app.listen(PORT, () => {
  console.log(`EA Mobile Bridge running on :${PORT}`);
});

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = val;
  }
}

function acceptsHtml(req) {
  return String(req.headers.accept || '').includes('text/html');
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { bots: {}, commands: {} };
  }
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!data.bots) data.bots = {};
    if (!data.commands) data.commands = {};
    return data;
  } catch {
    return { bots: {}, commands: {} };
  }
}

function writeState(state) {
  atomicWriteJson(STATE_FILE, state);
}

function writeBotSnapshot(botKey, payload) {
  const file = path.join(BOTS_DIR, `${sanitizeFile(botKey)}.json`);
  atomicWriteJson(file, payload);
}

function writeMonthSnapshot(payload) {
  const d = new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const file = path.join(MONTHS_DIR, `lich_thang_${yyyy}_${mm}.json`);
  const month = fs.existsSync(file) ? safeJson(fs.readFileSync(file, 'utf8'), {}) : {};
  const dateKey = `${yyyy}-${mm}-${dd}`;
  if (!month[dateKey]) month[dateKey] = {};
  month[dateKey][payload.botKey] = {
    botKey: payload.botKey,
    bot: payload.bot,
    symbol: payload.symbol,
    realProfit: payload.realProfit,
    realPct: payload.realPct,
    dd: payload.dd,
    balance: payload.balance,
    equity: payload.equity,
    floating: payload.floating,
    target: payload.target,
    remain: payload.remain,
    status: payload.status,
    updatedAt: payload.updatedAt
  };
  atomicWriteJson(file, month);
  return file;
}

function normalizeHeartbeat(q) {
  const id = String(q.id || '');
  const bot = String(q.bot || 'UNKNOWN');
  const symbol = String(q.symbol || 'UNKNOWN');
  const botKey = buildBotKey(id, bot, symbol);
  return {
    botKey,
    id,
    bot,
    symbol,
    balance: num(q.balance),
    equity: num(q.equity),
    realProfit: num(q.realProfit),
    realPct: num(q.realPct),
    dayTotal: num(q.dayTotal),
    dd: num(q.dd),
    orders: intNum(q.orders),
    dayOrders: intNum(q.dayOrders),
    targetHit: intNum(q.targetHit),
    status: String(q.status || '').toUpperCase() || 'UNKNOWN',
    timeMode: String(q.timeMode || ''),
    action: String(q.action || ''),
    hedge: String(q.hedge || ''),
    sigm5: intNum(q.sigm5),
    sigm1: intNum(q.sigm1),
    sigall: intNum(q.sigall),
    buy: intNum(q.buy),
    sell: intNum(q.sell),
    floating: num(q.floating),
    target: num(q.target),
    remain: num(q.remain)
  };
}

function toPublicBot(bot) {
  const online = Date.now() - (bot.updatedAtTs || 0) <= 15000;
  return {
    botKey: bot.botKey,
    id: bot.id,
    bot: bot.bot,
    symbol: bot.symbol,
    balance: bot.balance,
    equity: bot.equity,
    realProfit: bot.realProfit,
    realPct: bot.realPct,
    dd: bot.dd,
    orders: bot.orders,
    targetHit: bot.targetHit,
    status: bot.status,
    timeMode: bot.timeMode,
    action: bot.action,
    hedge: bot.hedge,
    sigm5: bot.sigm5,
    sigm1: bot.sigm1,
    sigall: bot.sigall,
    buy: bot.buy,
    sell: bot.sell,
    floating: bot.floating,
    target: bot.target,
    remain: bot.remain,
    updatedAt: bot.updatedAt,
    online
  };
}

function buildBotKey(id, bot, symbol) {
  return [String(id || '0').trim(), String(bot || 'bot').trim(), String(symbol || 'symbol').trim()].join('__');
}

function ensureCommandQueue(state, botKey) {
  if (!state.commands) state.commands = {};
  if (!state.commands[botKey]) state.commands[botKey] = [];
  return state.commands[botKey];
}

function atomicWriteJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function safeJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function sanitizeFile(name) {
  return String(name).replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function intNum(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function signSession(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || !data.exp || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function getAdminSession(req) {
  const cookies = parseCookies(req);
  return verifySession(cookies.admin_session || '');
}

function isAdminAuthenticated(req) {
  return !!getAdminSession(req);
}

function setAdminSessionCookie(req, res, data) {
  const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const token = signSession({ ...data, exp });
  const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https') || process.env.NODE_ENV === 'production';
  const parts = [
    `admin_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAdminSessionCookie(req, res) {
  const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https') || process.env.NODE_ENV === 'production';
  const parts = ['admin_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function requireAdminAllowlist(req, res, next) {
  if (!ADMIN_IP_ALLOWLIST.length) return next();
  const ip = getIp(req);
  if (!ADMIN_IP_ALLOWLIST.includes(ip)) {
    return res.status(403).json({ ok: false, error: 'ip_not_allowed' });
  }
  next();
}

function requireAdminAuth(req, res, next) {
  if (ADMIN_IP_ALLOWLIST.length) {
    const ip = getIp(req);
    if (!ADMIN_IP_ALLOWLIST.includes(ip)) {
      return res.status(403).json({ ok: false, error: 'ip_not_allowed' });
    }
  }
  if (!isAdminAuthenticated(req)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

function requireAdminPage(req, res, next) {
  if (ADMIN_IP_ALLOWLIST.length) {
    const ip = getIp(req);
    if (!ADMIN_IP_ALLOWLIST.includes(ip)) {
      return res.status(403).send('Forbidden');
    }
  }
  if (!isAdminAuthenticated(req)) {
    return res.redirect('/admin/login');
  }
  next();
}

function requireSameOrigin(req, res, next) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.host !== host) {
        return res.status(403).json({ ok: false, error: 'bad_origin' });
      }
    } catch {
      return res.status(403).json({ ok: false, error: 'bad_origin' });
    }
  }
  next();
}

function verifyPassword(password) {
  const input = String(password || '');
  if (ADMIN_PASSWORD_HASH) {
    return verifyPasswordHash(input, ADMIN_PASSWORD_HASH);
  }
  if (!ADMIN_PASSWORD) return false;
  return safeEqual(input, ADMIN_PASSWORD);
}

function verifyPasswordHash(password, packed) {
  const [algo, iterRaw, salt, hashHex] = String(packed).split('$');
  if (algo !== 'pbkdf2_sha256' || !iterRaw || !salt || !hashHex) return false;
  const iterations = Number(iterRaw);
  if (!Number.isFinite(iterations) || iterations < 10000) return false;
  const calc = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
  return safeEqual(calc, hashHex);
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function getIp(req) {
  return String(req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function consumeLoginRate(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const max = 6;
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  loginAttempts.set(ip, entry);
  if (entry.count > max) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

function clearLoginRate(ip) {
  loginAttempts.delete(ip);
}
