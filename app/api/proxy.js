'use strict';

/**
 * 教务系统取数代理。
 *
 * 安卓端靠 WebView 的 shouldInterceptRequest 拦下 /api/proxy，
 * 交给 JwxtClient 用系统网络栈去抓，所以网页感觉不到跨域这回事。
 * 放到公网上以后没有那层拦截器了，这个函数就是把 JwxtClient 原样搬过来。
 *
 * 两个必须照抄的细节（否则线上会失败）：
 *   1. rejectUnauthorized: false —— 教务站证书链缺中间证书，严格校验会报错；
 *   2. 白名单只有 jwxt.ecjtu.edu.cn/weixin/，避免变成任意请求通道。
 *
 * 用法： GET /api/proxy?url=https%3A%2F%2Fjwxt.ecjtu.edu.cn%2Fweixin%2F...
 * 返回： {ok:true, html:"..."}  或  {ok:false, error:"..."}
 */

const https = require('https');

const ALLOW_HOST = 'jwxt.ecjtu.edu.cn';
const ALLOW_PATH_PREFIX = '/weixin/';
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

const UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Mobile Safari/537.36';

const agent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
  maxSockets: 8,
});

// 校历原图这类图片（当前是 300KB 上下，限制放宽到 12MB 兜底）
const MAX_BODY_BYTES = 12 * 1024 * 1024;

function requestOnce(target) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch (e) {
      reject(new Error('目标地址格式不对'));
      return;
    }

    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'GET',
        agent,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,image/*,*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy(new Error('教务系统返回内容过大'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );

    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error('请求教务系统超时'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchFollowing(target) {
  let current = target;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await requestOnce(current);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const next = new URL(res.headers.location, current);
      if (next.hostname !== ALLOW_HOST) {
        throw new Error('重定向到了白名单外的地址');
      }
      current = next.href;
      continue;
    }
    return res;
  }
  throw new Error('重定向次数过多');
}

function checkTarget(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return '目标地址格式不对';
  }
  if (url.protocol !== 'https:') return '只允许 https';
  if (url.hostname !== ALLOW_HOST) return '目标地址不在白名单内';
  if (!url.pathname.startsWith(ALLOW_PATH_PREFIX)) return '目标地址不在白名单内';
  return null;
}

/**
 * 取教务站的二进制内容（校历图片等），原样回给前端。
 * 用法： GET /api/image?url=https%3A%2F%2Fjwxt.ecjtu.edu.cn%2Fweixin%2Fimgs%2Fxiaoli%2Fxiaoli_xia.png
 * 返回： 图片字节 + 原 Content-Type；失败返回 JSON {ok:false,error}
 * 注意：这是 /api/proxy 的旁路，不带 url 参数找不到校历页时前端可以退回 /api/proxy 拿页面。
 */
async function imageHandler(req, res) {
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: '只支持 GET' }));
    return;
  }

  let raw = '';
  try {
    const parsed = new URL(req.url, 'http://localhost');
    raw = parsed.searchParams.get('url') || '';
  } catch (e) {
    raw = '';
  }

  if (!raw) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: '缺少 url 参数' }));
    return;
  }

  const bad = checkTarget(raw);
  if (bad) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: bad }));
    return;
  }

  try {
    const result = await fetchFollowing(raw);
    if (result.status < 200 || result.status >= 300) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: '教务系统返回 HTTP ' + result.status }));
      return;
    }
    // 教务站有时回 application/octet-stream / text/html 包着图片，按扩展名兜底成真正的图片类型
    let mime = String(result.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!mime || mime === 'application/octet-stream' || mime === 'text/html' || mime === 'text/plain') {
      const ext = (new URL(raw).pathname.match(/\.([a-z0-9]+)$/i) || [])[1];
      const byExt = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
      mime = byExt[String(ext || '').toLowerCase()] || 'application/octet-stream';
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(result.body.length));
    res.end(req.method === 'HEAD' ? undefined : result.body);
  } catch (err) {
    const message = err && err.message ? err.message : String(err || '未知错误');
    res.statusCode = 502;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: '网络请求失败：' + message }));
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: '只支持 GET' });
    return;
  }

  let raw = '';
  try {
    const parsed = new URL(req.url, 'http://localhost');
    raw = parsed.searchParams.get('url') || '';
  } catch (e) {
    raw = '';
  }

  if (!raw) {
    res.status(400).json({ ok: false, error: '缺少 url 参数' });
    return;
  }

  const bad = checkTarget(raw);
  if (bad) {
    res.status(400).json({ ok: false, error: bad });
    return;
  }

  try {
    const result = await fetchFollowing(raw);
    const html = result.body.toString('utf8');

    if (result.status < 200 || result.status >= 300) {
      res.status(502).json({
        ok: false,
        error: '教务系统返回 HTTP ' + result.status,
        status: result.status,
      });
      return;
    }

    res.status(200).json({ ok: true, html });
  } catch (err) {
    const message =
      err && err.message ? err.message : String(err || '未知错误');
    res.status(502).json({ ok: false, error: '网络请求失败：' + message });
  }
};

module.exports.imageHandler = imageHandler;
