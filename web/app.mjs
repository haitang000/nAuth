import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { CaptchaError } from './ncaptcha/src/index.js';
import { normalizeIp } from './ncaptcha/src/ip.js';
import { createHttpHandler, getClientIp, readJson, sendJson } from './ncaptcha/src/http.js';
import { Problem } from './accounts.mjs';

const publicFiles = new Map([
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'], ['/valley.svg', 'valley.svg', 'image/svg+xml']
].map(([path, file, type]) => [path, { type, data: readFileSync(new URL('./public/' + file, import.meta.url)) }]));
const expired = () => new Problem('链接已失效，请回到游戏重新连接。', 410);
const nonce = () => randomBytes(32).toString('base64url');

export function createApp({ accounts, captcha, origin, proxies = [], matchIp = true, days = 30, send }) {
  const url = new URL(origin);
  const secure = url.protocol === 'https:';
  if (url.origin !== origin || (!secure && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))
    throw new Error('public-url 需要独立的 HTTPS 来源，HTTP 只允许本机调试');
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('remember-days 应在 1 到 365 之间');
  const captchaHttp = createHttpHandler(captcha, { allowedOrigins: [origin], trustedProxies: proxies });
  const sessions = new Map();
  const limits = new Map();

  function check(s) {
    if (!s || sessions.get(s.id) !== s || Date.now() >= s.expires) throw expired();
  }

  function close(id) {
    const s = sessions.get(id);
    sessions.delete(id);
    s?.wait?.reject(expired());
  }

  function fromGame(line) {
    const [op, id, uuid, encoded, until, ip] = line.split(' ');
    if (op === 'OPEN') {
      if (!/^[\w-]{43}$/.test(id) || !/^[a-f0-9-]{36}$/.test(uuid) || !isIP(ip) || !Number.isSafeInteger(+until)) return;
      const player = Buffer.from(encoded, 'base64url').toString('utf8');
      sessions.set(id, { id, uuid, player, expires: +until, ip: normalizeIp(ip), attempts: 0 });
    } else if (op === 'CLOSE') {
      close(id);
    } else if (op === 'FORGET') {
      accounts.forget(id);
      send('FORGOT ' + id + ' ok');
    } else {
      const wait = sessions.get(id)?.wait;
      if (wait && wait.expected === op) wait.resolve();
    }
  }

  async function ask(s, op, expected) {
    check(s);
    let timer;
    try {
      await new Promise((resolve, reject) => {
        s.wait = { expected, resolve, reject };
        timer = setTimeout(() => reject(new Problem('游戏服务器响应超时，请重新连接。', 503)), 5000);
        send([op, s.uuid, s.id].join(' '));
      });
    } finally {
      clearTimeout(timer);
      delete s.wait;
    }
  }

  function throttle(key, max) {
    let record = limits.get(key);
    if (!record || record.until <= Date.now()) {
      if (limits.size > 50000) throw new Problem('服务繁忙，请稍后再试。', 503);
      record = { count: 0, until: Date.now() + 60000 };
      limits.set(key, record);
    }
    if (++record.count > max) throw new Problem('请求太频繁，请稍后再试。', 429);
  }

  const sweep = setInterval(() => {
    for (const s of sessions.values()) if (s.expires <= Date.now()) close(s.id);
    for (const [key, value] of limits) if (value.until <= Date.now()) limits.delete(key);
  }, 15000).unref();

  async function verifyLogin(s, ip, action, body, cookie) {
    throttle('login:' + s.uuid, 8);
    s.attempts++;
    const binding = s.binding;
    delete s.binding;
    if (!binding || binding.ip !== ip || binding.action !== action ||
        !await captcha.consumeToken({ ...binding, token: body.token }))
      throw new Problem('人机验证无效或已过期，请重新验证。', 403);
    check(s);
    const proof = await accounts.prepare(s, body, cookie);
    check(s);
    const remember = body.remember === true;
    if (proof.shortPassword) {
      // Only the browser that proved the password gets this extra secret. The QR link alone cannot continue.
      s.reminder = { id: nonce(), ip, proof, remember };
      return { reminder: s.reminder.id };
    }
    return { proof, remember };
  }

  async function completeReminder(s, ip, body) {
    const pending = s.reminder;
    if (!pending || pending.ip !== ip || pending.id !== body.reminder)
      throw new Problem('改密提示已失效，请重新登录。', 403);
    if (body.choice === 'skip') return pending;
    if (body.choice !== 'change') throw new Problem('请选择修改密码或稍后修改。');
    throttle('change:' + s.uuid, 8);
    const replacement = await accounts.newPassword(body.password);
    return { proof: { ...pending.proof, replacement }, remember: pending.remember };
  }

  async function handle(req, res) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers.host?.toLowerCase() !== url.host) throw new Problem('请使用游戏内的登录地址。', 403);
    if (req.method === 'GET' && publicFiles.has(req.url)) {
      const file = publicFiles.get(req.url);
      res.writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' });
      return res.end(file.data);
    }
    if (req.method === 'POST' && req.headers.origin !== origin) throw new Problem('请求来源无效。', 403);
    if (req.url.startsWith('/captcha/') && await captchaHttp(req, res)) return;
    if (req.method !== 'POST' || !['/api/session', '/api/intent', '/api/login', '/api/password'].includes(req.url))
      throw new Problem('页面不存在。', 404);
    const ip = getClientIp(req, proxies);
    throttle('ip:' + ip, 90);
    const body = await readJson(req, 4096);
    const s = sessions.get(body.ticket);
    check(s);
    const local = addr => addr === '127.0.0.1' || addr === '::1';
    if (matchIp && s.ip !== ip && !(local(ip) && local(s.ip)))
      throw new Problem('网页与游戏的网络地址不同，请使用同一网络，或联系服主检查代理设置。', 403);
    const name = (secure ? '__Host-' : '') + 'nauth_' + s.uuid;
    const cookie = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(name + '='))?.slice(name.length + 1);
    const account = accounts.lookup(s);
    const action = account ? 'login' : 'bind';
    if (req.url === '/api/session') {
      const trusted = account && accounts.trusted(s.uuid, cookie);
      return sendJson(res, 200, { player: s.player, action, remaining: s.expires - Date.now(),
        remembered: Boolean(trusted), days });
    }
    if (s.busy) throw new Problem('正在处理登录，请稍候。', 409);
    const continuing = req.url === '/api/password';
    if (!continuing && s.attempts >= 5) throw new Problem('尝试次数过多，请重新连接游戏。', 429);
    s.busy = true;
    try {
      if (req.url === '/api/intent') {
        throttle('intent:' + s.uuid, 12);
        s.binding = { ip, action, sessionId: s.id, intentId: nonce() };
        const { intent } = await captcha.createIntent(s.binding);
        return sendJson(res, 200, { intent });
      }
      const result = continuing ? await completeReminder(s, ip, body) : await verifyLogin(s, ip, action, body, cookie);
      if (result.reminder) return sendJson(res, 200, { reminder: result.reminder });
      await ask(s, 'CHECK', 'COMMIT');
      check(s);
      const token = accounts.commit(s, result.proof, cookie, result.remember, days);
      try {
        await ask(s, 'PASS', 'ACK');
      } finally {
        close(s.id);
      }
      res.setHeader('Set-Cookie', name + '=' + token + '; Path=/; Max-Age=' + (token ? days * 86400 : 0)
        + '; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : ''));
      sendJson(res, 200, { ok: true });
    } finally {
      s.busy = false;
    }
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      const known = error instanceof Problem || error instanceof CaptchaError;
      if (!known) console.error('nAuth 请求异常', error.code ?? error.name);
      sendJson(res, known ? error.status : 500, { error: known ? error.message : '验证服务暂时不可用。' });
    });
  });
  server.on('close', () => clearInterval(sweep));
  return { server, fromGame };
}
