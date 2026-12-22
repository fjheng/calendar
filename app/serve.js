'use strict';

/**
 * 日历 服务器版 1.4（HTTPS 域名 + PWA + Altare KV 持久化 + /api/image）
 *
 * 本地开发服务器：静态文件 + /api/proxy + /api/image + /api/session 一起跑，跟线上的同源结构一致。
 *
 *   node serve.js            默认 http://localhost:8787
 *   PORT=9000 node serve.js
 *   DATA_DIR=/data node serve.js   服务器端凭证保存目录（默认 ./data，文件存储时用）
 *   ACCESS_PASSWORD=xxx node serve.js   开启访问口令（HTTP Basic Auth，用户名默认 admin）
 *   KV_URL / KV_NAMESPACE / KV_TOKEN   三个都设置后改用 Altare KV 保存凭证（重新部署不丢），
 *                                      KV_URL 缺省 https://kv.altare.global；在 Altare 把 KV 连接到应用会自动注入
 *
 * 服务器版 /api/session（按设备独立保存）：
 *   每台设备第一次访问时，服务器通过 Set-Cookie 下发一个随机设备标识 hj_dev（HttpOnly，一年有效）。
 *   绑定教务链接成功后，该设备各自的 weiXinID 存到 DATA_DIR/sessions.json；
 *   同一台设备下次打开（即使浏览器本地存储被清）会自动取回；换设备/换浏览器没有对应记录，
 *   需要重新粘贴教务链接。GET 读取 / POST 保存 / DELETE 解除绑定清空，都只作用于当前这台设备。
 *
 * 安全加固：设置环境变量 ACCESS_PASSWORD 后，所有页面、接口都必须先通过
 *   HTTP Basic Auth 验证（浏览器会弹出原生的用户名/密码框，验证一次后自动记住），
 *   未验证的请求一律 401，不暴露页面和服务器上的凭证。
 *
 * Service Worker 只在 https 或 localhost 下注册，所以本机用 localhost 访问
 * 就能完整测到离线缓存；用手机连局域网 IP 测试时 SW 不会生效，这是浏览器的规矩。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const proxyHandler = require('./api/proxy.js');
const runImage = proxyHandler.imageHandler;

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8787;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const LEGACY_FILE = path.join(DATA_DIR, 'session.json');
const ID_RE = /^[A-Za-z0-9_-]{6,}$/;

const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.ALTARE === '1';

/* ---------- 凭证存储后端：Altare KV（云端）或本地文件 ---------- */

const KV_URL = (process.env.KV_URL || 'https://kv.altare.global').replace(/\/+$/, '');
const KV_NAMESPACE = process.env.KV_NAMESPACE || '';
const KV_TOKEN = process.env.KV_TOKEN || '';
const USE_KV = Boolean(KV_NAMESPACE && KV_TOKEN);
const KV_KEY = 'sessions.json'; // 整张设备表存成一个 JSON 值
const KV_TIMEOUT_MS = Number(process.env.KV_TIMEOUT_MS) || 8000;
const KV_BASE = USE_KV
  ? KV_URL + '/v1/ns/' + encodeURIComponent(KV_NAMESPACE) + '/values/' + encodeURIComponent(KV_KEY)
  : '';

/** 读 KV 里的整张设备表；key 不存在返回 null，其他错误抛出（不能当成空表，否则会覆盖掉别的设备） */
async function kvGetRaw() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), KV_TIMEOUT_MS);
  try {
    const res = await fetch(KV_BASE, {
      headers: { Authorization: 'Bearer ' + KV_TOKEN },
      signal: ctrl.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('KV HTTP ' + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function kvPutRaw(text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), KV_TIMEOUT_MS);
  try {
    const res = await fetch(KV_BASE, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' },
      body: text,
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('KV HTTP ' + res.status);
  } finally {
    clearTimeout(timer);
  }
}

const DEVICE_COOKIE = 'hj_dev';
const TOKEN_RE = /^[a-f0-9]{32}$/;
const LEGACY_KEY = 'legacy'; // 旧版全局绑定迁移到按设备保存时的临时标记
const COOKIE_MAX_AGE = 365 * 24 * 3600;
const DEVICE_MAX_AGE = 180 * 24 * 3600 * 1000;
const DEVICE_LIMIT = 500;

/* ---------- 访问口令（HTTP Basic Auth） ---------- */

const ACCESS_USER = process.env.ACCESS_USER || 'admin';
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || '';
const AUTH_REALM = 'Calendar';

// 简单的失败次数限制：同一 IP 5 分钟内连续错 10 次，先冻结 10 分钟
const AUTH_FAIL_LIMIT = 10;
const AUTH_FAIL_WINDOW = 5 * 60 * 1000;
const AUTH_LOCK_TIME = 10 * 60 * 1000;
const authFails = new Map(); // ip -> { count, first, lockedUntil }

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  // 只有明确在反向代理（Caddy/Nginx）后面才信任 X-Forwarded-For，否则可被伪造绕过限流
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function authFailRecord(ip) {
  const now = Date.now();
  // 防止大量陌生 IP 把记录表撑大：超过 5000 条时清掉已过期的
  if (authFails.size > 5000) {
    for (const [k, v] of authFails) {
      if ((v.lockedUntil && v.lockedUntil <= now) || (!v.lockedUntil && now - v.first > AUTH_FAIL_WINDOW)) {
        authFails.delete(k);
      }
    }
  }
  let rec = authFails.get(ip);
  if (!rec) {
    rec = { count: 0, first: now, lockedUntil: 0 };
    authFails.set(ip, rec);
  }
  if (rec.lockedUntil && rec.lockedUntil <= now) {
    rec.count = 0;
    rec.first = now;
    rec.lockedUntil = 0;
  }
  if (!rec.lockedUntil && now - rec.first > AUTH_FAIL_WINDOW) {
    rec.count = 0;
    rec.first = now;
  }
  return rec;
}

/** 通过返回 true；否则直接回 401/429 并返回 false */
function checkAccess(req, res) {
  if (!ACCESS_PASSWORD) return true; // 未设置口令则不启用

  const ip = clientIp(req);
  const rec = authFailRecord(ip);
  if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
    res.statusCode = 429;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Retry-After', String(Math.ceil((rec.lockedUntil - Date.now()) / 1000)));
    res.end('尝试次数过多，请稍后再试');
    return false;
  }

  const header = req.headers['authorization'] || '';
  let ok = false;
  if (header.slice(0, 6).toLowerCase() === 'basic ') {
    try {
      const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        const user = decoded.slice(0, idx);
        const pass = decoded.slice(idx + 1);
        ok = safeEqual(user, ACCESS_USER) && safeEqual(pass, ACCESS_PASSWORD);
      }
    } catch (e) {
      ok = false;
    }
  }

  if (ok) {
    if (rec.count || rec.lockedUntil) authFails.delete(ip);
    return true;
  }

  rec.count += 1;
  if (rec.count >= AUTH_FAIL_LIMIT) rec.lockedUntil = Date.now() + AUTH_LOCK_TIME;

  res.statusCode = 401;
  res.setHeader('WWW-Authenticate', 'Basic realm="' + AUTH_REALM + '", charset="UTF-8"');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end('需要访问口令');
  return false;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers['cookie'] || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function isHttps(req) {
  if (TRUST_PROXY) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto) return proto === 'https';
  }
  return Boolean(req.socket && req.socket.encrypted);
}

/** 取当前请求的设备标识；没有就新发一个（通过 Set-Cookie 种到浏览器里） */
function ensureDevice(req, res) {
  let token = parseCookies(req)[DEVICE_COOKIE];
  if (!TOKEN_RE.test(token || '')) token = crypto.randomBytes(16).toString('hex');
  const attrs = [
    DEVICE_COOKIE + '=' + token,
    'Path=/',
    'Max-Age=' + COOKIE_MAX_AGE,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
  return token;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** 把 Vercel 风格的 res.status().json() 补到原生 res 上 */
function adapt(handler) {
  return (req, res) => {
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj) => {
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(obj));
      return res;
    };
    return handler(req, res);
  };
}

const runProxy = adapt(proxyHandler);

/* ---------- 服务器端按设备保存教务凭证 ---------- */

function sendJson(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function parseSessions(raw) {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch (e) {
    /* 按空处理 */
  }
  return {};
}

/** 读取全部设备记录；KV 模式下 KV 出错会抛出（由调用方回 500，避免拿空表覆盖） */
async function loadSessions() {
  if (USE_KV) {
    return parseSessions(await kvGetRaw());
  }
  try {
    return parseSessions(fs.readFileSync(SESSIONS_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

/** KV 模式写 KV；文件模式原子写入（先写临时文件再 rename，避免断电/崩溃留下半截 JSON） */
async function saveSessions(map) {
  const text = JSON.stringify(map);
  if (USE_KV) {
    await kvPutRaw(text);
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SESSIONS_FILE + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, SESSIONS_FILE);
}

/** 清掉格式不对、超过 180 天没更新的记录，并把设备总数限制在 500 以内 */
function pruneSessions(map) {
  const now = Date.now();
  for (const k of Object.keys(map)) {
    if (k === LEGACY_KEY) continue;
    const rec = map[k];
    const ok = rec && typeof rec.weiXinID === 'string' && ID_RE.test(rec.weiXinID);
    if (!ok || now - (Number(rec.updatedAt) || 0) > DEVICE_MAX_AGE) delete map[k];
  }
  const devices = Object.keys(map).filter((k) => k !== LEGACY_KEY);
  if (devices.length > DEVICE_LIMIT) {
    devices.sort((a, b) => (Number(map[a].updatedAt) || 0) - (Number(map[b].updatedAt) || 0));
    devices.slice(0, devices.length - DEVICE_LIMIT).forEach((k) => delete map[k]);
  }
  // 旧版全局绑定超过 30 天没人来领就作废
  if (map[LEGACY_KEY] && now - (Number(map[LEGACY_KEY].updatedAt) || 0) > 30 * 24 * 3600 * 1000) {
    delete map[LEGACY_KEY];
  }
  return map;
}

/** 旧版用全局 session.json 保存的那种记录：转入 sessions.json 的 legacy 槽位，由第一台带口令打开的设备继承一次 */
async function migrateLegacy() {
  if (USE_KV) return; // KV 模式没有旧文件
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8'));
  } catch (e) {
    raw = null;
  }
  if (!raw) return;
  try {
    const id = typeof raw.weiXinID === 'string' ? raw.weiXinID.trim() : '';
    const map = pruneSessions(await loadSessions());
    if (ID_RE.test(id) && !map[LEGACY_KEY]) {
      map[LEGACY_KEY] = { weiXinID: id, updatedAt: Number(raw.updatedAt) || Date.now() };
    }
    await saveSessions(map);
    fs.unlinkSync(LEGACY_FILE);
    console.log('旧全局绑定已转入待继承状态（' + LEGACY_KEY + '），首个打开的设备会自动继承一次');
  } catch (e) {
    console.log('迁移旧全局凭证失败：' + (e && e.message ? e.message : e));
  }
}

/** 首次启用 KV 时，把本地 data/sessions.json 里的设备表搬到 KV（KV 为空才搬，失败不影响启动） */
async function migrateLocalToKv() {
  if (!USE_KV) return;
  let raw = '';
  try {
    raw = fs.readFileSync(SESSIONS_FILE, 'utf8');
  } catch (e) {
    return; // 本地没有文件
  }
  try {
    const existing = await kvGetRaw();
    if (existing && parseSessions(existing) && Object.keys(parseSessions(existing)).length) return; // KV 已有数据，不覆盖
    const map = pruneSessions(parseSessions(raw));
    if (!Object.keys(map).length) return;
    await saveSessions(map);
    console.log('本地凭证表已迁移到 Altare KV（' + Object.keys(map).length + ' 条）');
  } catch (e) {
    console.log('本地凭证迁移到 KV 失败（不影响启动）：' + (e && e.message ? e.message : e));
  }
}

function readBody(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleSession(req, res, device) {
  if (req.method === 'GET') {
    let map;
    try {
      map = pruneSessions(await loadSessions());
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '读取凭证失败：' + (e && e.message ? e.message : e) });
      return;
    }
    let rec = map[device];

    // 旧版全局绑定：由升级后第一台打开页面的设备继承一次，之后其他设备都要各自粘贴
    if (!rec && map[LEGACY_KEY]) {
      rec = map[device] = map[LEGACY_KEY];
      delete map[LEGACY_KEY];
      try {
        await saveSessions(map);
      } catch (e) {
        console.log('迁移旧全局凭证失败：' + (e && e.message ? e.message : e));
      }
    }

    if (!rec) {
      sendJson(res, 404, { ok: false });
      return;
    }
    sendJson(res, 200, { ok: true, weiXinID: rec.weiXinID, updatedAt: Number(rec.updatedAt) || 0 });
    return;
  }

  if (req.method === 'POST') {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (e) {
      sendJson(res, 400, { ok: false, error: '请求格式不对' });
      return;
    }
    const id = body && typeof body.weiXinID === 'string' ? body.weiXinID.trim() : '';
    if (!ID_RE.test(id)) {
      sendJson(res, 400, { ok: false, error: 'weiXinID 格式不对' });
      return;
    }
    try {
      const map = pruneSessions(await loadSessions());
      map[device] = { weiXinID: id, updatedAt: Date.now() };
      pruneSessions(map);
      await saveSessions(map);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '保存失败：' + (e && e.message ? e.message : e) });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'DELETE') {
    try {
      const map = pruneSessions(await loadSessions());
      delete map[device];
      await saveSessions(map);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '清空失败：' + (e && e.message ? e.message : e) });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  res.setHeader('Allow', 'GET, POST, DELETE');
  sendJson(res, 405, { ok: false, error: '不支持的方法' });
}

/* ---------- 静态文件 ---------- */

function serveStatic(req, res) {
  let pathname = decodeURIComponent(url.parse(req.url).pathname);
  if (pathname === '/') pathname = '/index.html';

  // 服务器端凭证目录不允许被当静态文件读走（本地开发 DATA_DIR 默认在项目目录里）
  if (pathname === '/data' || pathname.startsWith('/data/')) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('404 ' + pathname);
    return;
  }

  const target = path.join(ROOT, path.normalize(pathname));

  // 目录穿越兜底
  if (!target.startsWith(ROOT)) {
    res.statusCode = 403;
    res.end('forbidden');
    return;
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('404 ' + pathname);
      return;
    }
    res.setHeader('Content-Type', MIME[path.extname(target).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(data);
  });
}

migrateLegacy().catch((e) => console.log('迁移旧全局凭证失败：' + (e && e.message ? e.message : e)));
migrateLocalToKv().catch(() => {});

const server = http.createServer((req, res) => {
  if (!checkAccess(req, res)) return;
  const device = ensureDevice(req, res);
  if (req.url.startsWith('/api/session')) {
    handleSession(req, res, device).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
      }
    });
    return;
  }
  if (req.url.startsWith('/api/image')) {
    Promise.resolve(runImage(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
    });
    return;
  }
  if (req.url.startsWith('/api/proxy')) {
    Promise.resolve(runProxy(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
    });
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('日历 服务器版 1.4  http://localhost:' + PORT);
  console.log('代理自检        http://localhost:' + PORT + '/api/proxy?url=' +
    encodeURIComponent('https://jwxt.ecjtu.edu.cn/weixin/'));
  console.log('图片代理        /api/image?url=...（校历图片等二进制内容）');
  console.log('凭证存储        ' + (USE_KV
    ? 'Altare KV（' + KV_URL + ' / ' + KV_NAMESPACE + ' / ' + KV_KEY + '，按设备独立保存）'
    : DATA_DIR + '/sessions.json（按设备独立保存）'));
  console.log('访问口令        ' + (ACCESS_PASSWORD ? '已开启（用户名 ' + ACCESS_USER + '）' : '未开启（设置 ACCESS_PASSWORD 可开启）'));
});
