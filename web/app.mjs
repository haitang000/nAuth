import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { CaptchaError, createCaptcha } from './ncaptcha/src/index.js';
import { captchaOptions } from './captcha-options.mjs';
import { normalizeIp } from './ncaptcha/src/ip.js';
import { createHttpHandler, getClientIp, readJson, sendJson } from './ncaptcha/src/http.js';
import { PasswordProblem, Problem } from './accounts.mjs';

const publicFiles = new Map([
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'], ['/valley.svg', 'valley.svg', 'image/svg+xml'],
  ['/ncaptcha.svg', 'ncaptcha.svg', 'image/svg+xml'],
  ['/favicon.svg', 'favicon.svg', 'image/svg+xml'], ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png']
].map(([path, file, type]) => [path, { type, data: readFileSync(new URL('./public/' + file, import.meta.url)) }]));
const expired = () => new Problem('链接已失效，请回到游戏重新获取链接。', 410);
const nonce = () => randomBytes(32).toString('base64url');
const browserErrors = new Map([
  ['CLICK_REQUIRED', '未检测到完整的点击或按键操作。'], ['CLIENT_ERROR', '浏览器端验证码组件出错。'],
  ['REQUEST_TIMEOUT', '浏览器等待验证响应超时。'], ['CHALLENGE_EXPIRED', '图片挑战已过期。'],
  ['TOKEN_EXPIRED', '人机验证令牌已过期。'], ['NETWORK_ERROR', '浏览器连接验证服务失败。']
]);
const tracedPath = /^\/(?:api\/(?:session|intent|login|change-password|password|proxy-password|client-error)|captcha\/v1\/(?:pow|verify|challenge|cancel|compat|intent|reputation|siteverify))$/;

export function createApp({
  accounts, captchaConfig = captchaOptions(), origin, proxies = [], matchIp = true, allowRegistration = true, days = 30, send,
  logError = console.error
}) {
  const url = new URL(origin);
  const secure = url.protocol === 'https:';
  if (url.origin !== origin || (!secure && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))
    throw new Error('public-url 需要独立的 HTTPS 来源，HTTP 只允许本机调试');
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('remember-days 应在 1 到 365 之间');
  const captcha = createCaptcha(captchaConfig);
  const captchaHttp = createHttpHandler(captcha, { allowedOrigins: [origin], trustedProxies: proxies, propagateErrors: true });
  const trustedProxies = new Set(proxies.map(normalizeIp));
  const sessions = new Map();
  const changes = new Map();
  const proxyGrants = new Map();
  const limits = new Map();

  // Only return IDs actually written to the diagnostic stream. Bound public error logging independently of login limits.
  let budget = 120, lastRefill = performance.now();
  function trace(req, res, status, reason, explanation) {
    const path = req.url.split('?', 1)[0];
    if (!tracedPath.test(path)) return;
    const now = performance.now();
    budget = Math.min(120, budget + (now - lastRefill) / 200);
    lastRefill = now;
    if (budget < 1) return;
    budget--;
    const rayId = randomBytes(8).toString('hex');
    let warning = '';
    try {
      accounts.recordRay(rayId, path, status, explanation ? explanation + ' (' + reason + ')' : reason);
    } catch {
      // A database fault must not prevent the original error response or its console diagnostic.
      warning = ' [RayID 未保存到数据库]';
    }
    logError('[nAuth] RayID=' + rayId + ' path=' + path + ' status=' + status + ' reason=' + reason + warning);
    res.setHeader('X-Ray-ID', rayId);
    return rayId;
  }

  function clientIp(req) {
    const peer = normalizeIp(req.socket.remoteAddress ?? '');
    if (trustedProxies.has(peer)) {
      const forwarded = req.headers['x-forwarded-for']?.split(',').at(-1).trim();
      if (!forwarded || !isIP(forwarded) || forwarded.includes('%'))
        throw new Problem('反向代理未提供有效的访客 IP，请联系服主检查配置。', 403);
    }
    return getClientIp(req, proxies);
  }

  function check(s) {
    if (!s || sessions.get(s.id) !== s || Date.now() >= s.expires) throw expired();
  }

  function close(id) {
    const s = sessions.get(id);
    sessions.delete(id);
    if (s?.changing && changes.get(s.uuid) === s) changes.delete(s.uuid);
    s?.wait?.reject(expired());
  }

  function openChange(session) {
    const previous = changes.get(session.uuid);
    if (previous) close(previous.id);
    session.changing = true;
    changes.set(session.uuid, session);
    sessions.set(session.id, session);
  }

  function revokeProxy(uuid) {
    proxyGrants.delete(uuid);
    const change = changes.get(uuid);
    if (change?.proxy) close(change.id);
  }

  function fromGame(line) {
    const fields = line.split(' ');
    const [op, id] = fields;
    if (op === 'RAY') {
      const rayId = fields[2];
      if (fields.length !== 3 || !/^[\w-]{43}$/.test(id) || !/^[a-f0-9]{16}$/.test(rayId)) return;
      try {
        const row = accounts.findRay(rayId);
        if (!row) return send('RAY_ERROR ' + id + ' NOT_FOUND');
        send(['RAY_OK', id, row.created_at, row.path, row.status, Buffer.from(row.reason).toString('base64url')].join(' '));
      } catch {
        send('RAY_ERROR ' + id + ' FAILED');
      }
    } else if (op === 'RESET') {
      const encodedTarget = fields[2];
      if (fields.length !== 3 || !/^[\w-]{43}$/.test(id) || !/^[\w-]{1,180}$/.test(encodedTarget)) return;
      try {
        const target = Buffer.from(encodedTarget, 'base64url').toString('utf8');
        const account = accounts.resetPassword(target);
        revokeProxy(account.uuid);
        for (const session of sessions.values()) {
          if (session.uuid === account.uuid) close(session.id);
        }
        send(['RESET_OK', id, account.uuid, Buffer.from(account.player).toString('base64url'), account.code].join(' '));
      } catch (error) {
        send('RESET_ERROR ' + id + (error.status === 404 ? ' NOT_FOUND' : ' FAILED'));
      }
    } else if (op === 'OPEN' || op === 'CHANGE' || op === 'GRANT') {
      const [, , uuid, encoded, until, ip] = fields;
      if (!/^[\w-]{43}$/.test(id) || !/^[a-f0-9-]{36}$/.test(uuid) || !isIP(ip) || !Number.isSafeInteger(+until)) return;
      const player = Buffer.from(encoded, 'base64url').toString('utf8');
      const session = { id, uuid, player, expires: +until, ip: normalizeIp(ip), attempts: 0 };
      if (op === 'CHANGE') return openChange(session);
      revokeProxy(uuid);
      if (op === 'GRANT') {
        proxyGrants.set(uuid, { ...session, timeout: +until, expires: Date.now() + 86400000 });
      } else {
        const previous = changes.get(uuid);
        if (previous) close(previous.id);
        sessions.set(id, session);
      }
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
    for (const grant of proxyGrants.values()) if (grant.expires <= Date.now()) revokeProxy(grant.uuid);
    for (const [key, value] of limits) if (value.until <= Date.now()) limits.delete(key);
    try { accounts.pruneRays(); } catch { /* Retry on the next sweep. Lookups also enforce expiry. */ }
  }, 15000).unref();

  // No player needs to remain connected to the login backend to carry plugin messages.
  async function proxyPassword(req, res) {
    const bearer = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!bearer || req.headers.origin !== undefined) throw new Problem('无效的代理请求。', 403);
    const { uuid, operation } = await readJson(req, 512);
    const grant = proxyGrants.get(uuid);
    if (!grant || grant.expires <= Date.now() || !timingSafeEqual(Buffer.from(bearer), Buffer.from(grant.id))) {
      throttle('invalid-grant:' + clientIp(req), 30);
      throw new Problem('代理会话已失效。', 403);
    }
    if (operation === 'close') {
      revokeProxy(uuid);
      return res.writeHead(204).end();
    }
    if (operation !== 'open') throw new Problem('无效的代理请求。');
    throttle('link:' + uuid, 10);
    const id = nonce();
    openChange({ id, uuid, player: grant.player, ip: grant.ip, attempts: 0, proxy: true,
      expires: Math.min(grant.expires, Date.now() + grant.timeout) });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(id);
  }

  async function verifyCaptcha(s, ip, action, body) {
    throttle('login:' + s.uuid, 8);
    s.attempts++;
    const binding = s.binding;
    delete s.binding;
    if (!binding || binding.ip !== ip || binding.action !== action ||
        !await captcha.consumeToken({ ...binding, token: body.token }))
      throw new Problem('人机验证无效或已过期，请重新验证。', 403);
    check(s);
  }

  async function verifyLogin(s, ip, action, body, cookie) {
    await verifyCaptcha(s, ip, action, body);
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

  async function changePassword(s, ip, body) {
    await verifyCaptcha(s, ip, 'change_password', body);
    const proof = await accounts.verifyPassword(accounts.lookup(s), body.oldPassword);
    check(s);
    if (body.oldPassword === body.newPassword) throw new PasswordProblem('新密码不能与旧密码相同。');
    const replacement = await accounts.newPassword(body.newPassword);
    if (!s.proxy) await ask(s, 'CHECK_CHANGE', 'ALLOW_CHANGE');
    check(s);
    accounts.changePassword(s, proof, replacement);
    close(s.id);
    if (!s.proxy) send('CHANGED ' + s.uuid + ' ' + s.id);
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
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.headers.host?.toLowerCase() !== url.host) throw new Problem('请使用游戏内的登录地址。', 403);
    if (req.method === 'GET' && publicFiles.has(req.url)) {
      const file = publicFiles.get(req.url);
      res.writeHead(200, { 'Content-Type': file.type.startsWith('text/') ? file.type + '; charset=utf-8' : file.type });
      return res.end(file.data);
    }
    if (req.method === 'POST' && req.url === '/api/proxy-password') return proxyPassword(req, res);
    if (req.method === 'POST' && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site'))
      throw new Problem('请求来源无效。', 403);
    if (req.url.startsWith('/captcha/')) {
      // Version the script, its shadow DOM stylesheet and its worker together. Keep old asset URLs valid.
      req.url = req.url.replace(/^\/captcha\/assets\/(?:1e2827f|f1f69ae1|34564e32|64c06831)\//, '/captcha/assets/');
      if (!req.url.startsWith('/captcha/assets/') || req.method === 'POST')
        throttle('captcha:' + clientIp(req), 120);
      if (await captchaHttp(req, res)) return;
    }
    if (req.method !== 'POST' || !['/api/session', '/api/intent', '/api/login', '/api/password', '/api/change-password', '/api/client-error'].includes(req.url))
      throw new Problem('页面不存在。', 404);
    const ip = clientIp(req);
    throttle('ip:' + ip, 90);
    const body = await readJson(req, 4096);
    const s = sessions.get(body.ticket);
    check(s);
    const local = addr => addr === '127.0.0.1' || addr === '::1';
    if (matchIp && s.ip !== ip && !(local(ip) && local(s.ip)))
      throw new Problem('网页与游戏的网络地址不同，请使用同一网络，或联系服主检查代理设置。', 403);
    if (req.url === '/api/client-error') {
      throttle('diagnostic:' + s.uuid, 8);
      if (!browserErrors.has(body.code)) throw new Problem('无效的客户端错误类型。');
      return sendJson(res, 200, { rayId: trace(req, res, 200, body.code, browserErrors.get(body.code)) });
    }
    const name = (secure ? '__Host-' : '') + 'nauth_' + s.uuid;
    const cookies = req.headers.cookie?.split(';').map(v => v.trim()).filter(v => v.startsWith(name + '='));
    const cookie = cookies?.length === 1 ? cookies[0].slice(name.length + 1) : undefined;
    const account = accounts.lookup(s);
    if (!account && !allowRegistration) throw new Problem('服务器已暂停新账号注册，请联系管理员。', 403);
    if (account?.reset_digest && (s.changing || account.reset_expires <= Date.now()))
      throw new Problem('请联系管理员获取有效的重置码后重新进服。', 410);
    const action = s.changing ? 'change_password' : account?.reset_digest ? 'reset_password' : account ? 'login' : 'bind';
    if (s.changing && !account) throw new Problem('账号不存在，请联系服主。', 409);
    if (req.url === '/api/session') {
      const trusted = action === 'login' && accounts.trusted(s.uuid, cookie);
      return sendJson(res, 200, { player: s.player, action, captchaMode: captchaConfig.mode, remaining: s.expires - Date.now(),
        retryAfter: action === 'login' || s.changing ? accounts.passwordRetryAfter(s.uuid) : 0,
        remembered: Boolean(trusted), days });
    }
    if (req.url !== '/api/intent' && Boolean(s.changing) !== (req.url === '/api/change-password'))
      throw new Problem('此链接无法用于该操作。', 403);
    if (s.busy) throw new Problem('正在处理，请稍候。', 409);
    const continuing = req.url === '/api/password';
    if (!continuing && s.attempts >= 5)
      throw new Problem(s.changing ? '尝试次数过多，请稍后重新获取改密链接。' : '尝试次数过多，请重新连接游戏。', 429);
    s.busy = true;
    try {
      if (req.url === '/api/intent') {
        throttle('intent:' + s.uuid, 12);
        s.binding = { ip, action, sessionId: s.id, intentId: nonce() };
        const { intent } = await captcha.createIntent(s.binding);
        return sendJson(res, 200, { intent });
      }
      if (s.changing) {
        await changePassword(s, ip, body);
        res.setHeader('Set-Cookie', name + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : ''));
        return sendJson(res, 200, { ok: true });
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
    } catch (error) {
      if (error.retryAfter && s.attempts >= 5) {
        close(s.id);
        error.reopen = true;
        error.message += s.changing ? '请重新获取改密链接。' : '请重新连接游戏。';
      }
      throw error;
    } finally {
      s.busy = false;
    }
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      const captchaError = error instanceof CaptchaError;
      const problem = error instanceof Problem;
      const known = problem || captchaError;
      const status = known ? error.status : 500;
      // Problem messages are fixed nAuth copy. Never include request data, exception messages or stacks from dependencies.
      const code = captchaError ? error.code : problem ? undefined : 'INTERNAL_ERROR';
      const reason = known ? code ?? error.message : 'INTERNAL_ERROR ' +
        (typeof error?.code === 'string' && /^ERR_[A-Z0-9_]{1,44}$/.test(error.code) ? error.code : 'Error');
      const explanation = captchaError ? error.message : !known ? '验证服务内部异常。' : undefined;
      const rayId = error instanceof PasswordProblem ? undefined : trace(req, res, status, reason, explanation);
      const retryAfter = captchaError ? Math.ceil(error.details.retryAfterMs / 1000) : problem && error.retryAfter;
      if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
      sendJson(res, status, {
        error: known ? error.message : '验证服务暂时不可用。', code, rayId,
        ...(captchaError && error.details), ...(problem && { retryAfter, reopen: error.reopen })
      });
    });
  });
  server.on('close', () => clearInterval(sweep));
  return { server, fromGame, captcha };
}
