import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Accounts } from '../web/accounts.mjs';
import { createApp } from '../web/app.mjs';
import { createCaptcha } from '../web/ncaptcha/src/index.js';
import { captchaOptions } from '../web/captcha-options.mjs';
import { resolveCaptchaOptions } from '../web/ncaptcha/src/core.js';

const origin = 'https://login.example.test';
const credentials = { username: 'Cedar_79', password: 'test-passphrase-439', remember: true };
const newTicket = () => randomBytes(32).toString('base64url');

async function setup(t, strict = false) {
  const dir = mkdtempSync(join(tmpdir(), 'nauth-'));
  const path = join(dir, 'test.sqlite');
  const accounts = new Accounts(path);
  // Integration tests exercise the real intent/token store. Only tests omit the human challenge.
  const captcha = createCaptcha({ ...captchaOptions, enabled: strict, minTokenAgeMs: 0 });
  const messages = [];
  const { server, fromGame } = createApp({ accounts, captcha, origin, proxies: ['127.0.0.1'], send(line) {
    messages.push(line);
    const [op,, id] = line.split(' ');
    if (op === 'CHECK') fromGame('COMMIT ' + id);
    if (op === 'PASS') fromGame('ACK ' + id);
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await captcha.close();
    accounts.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const uuid = randomUUID();
  function open(id = uuid, player = 'Juniper', ttl = 180000) {
    const ticket = newTicket();
    fromGame(['OPEN', ticket, id, Buffer.from(player).toString('base64url'), Date.now() + ttl, '127.0.0.1'].join(' '));
    return ticket;
  }
  async function post(url, body, cookie = '', extra = {}) {
    const req = request(base + url, {
      method: body ? 'POST' : 'GET',
      headers: { host: new URL(origin).host, 'content-type': 'application/json', origin, cookie, ...extra }
    });
    const response = once(req, 'response');
    req.end(JSON.stringify(body));
    const [res] = await response;
    let data = '';
    res.setEncoding('utf8');
    for await (const chunk of res) data += chunk;
    return { status: res.statusCode, body: body ? JSON.parse(data) : data, cookie: res.headers['set-cookie']?.[0] };
  }
  async function mint(ticket, action = 'bind') {
    const { body: { intent } } = await post('/api/intent', { ticket });
    assert.ok(intent);
    const { body: { token } } = await post('/captcha/v1/verify', { intent, action });
    assert.ok(token);
    return token;
  }
  return { uuid, path, accounts, fromGame, open, post, mint, messages, base };
}

test('绑定、SQLite 持久化、设备轮换和撤销、换设备登录', async t => {
  const { uuid, accounts, open, mint, post, fromGame, path } = await setup(t);
  let ticket = open();
  const first = await post('/api/login', { ticket, ...credentials, token: await mint(ticket) });
  assert.equal(first.status, 200);
  assert.match(first.cookie, /^__Host-nauth_.*HttpOnly; SameSite=Strict; Secure/);
  const cookie = first.cookie.split(';')[0];
  assert.equal((await post('/api/session', { ticket })).status, 410);
  const secondDb = new Accounts(path);
  assert.equal(secondDb.lookup({ uuid, player: 'Juniper' }).username, credentials.username);
  assert.ok(secondDb.trusted(uuid, cookie.split('=')[1]));
  secondDb.close();
  const row = accounts.db.prepare('SELECT * FROM accounts').get();
  assert.equal(row.password_hash.length, 64);
  assert.equal(row.salt.length, 16);
  ticket = open();
  assert.equal((await post('/api/session', { ticket })).body.username, null);
  assert.equal((await post('/api/session', { ticket }, cookie)).body.username, credentials.username);
  assert.equal((await post('/api/login', { ticket, useDevice: true }, cookie)).status, 403);
  const again = await post('/api/login', { ticket, useDevice: true, remember: true, token: await mint(ticket, 'login') }, cookie);
  assert.equal(again.status, 200);
  const rotated = again.cookie.split(';')[0];
  ticket = open();
  assert.equal((await post('/api/session', { ticket }, cookie)).body.username, null);
  assert.equal((await post('/api/session', { ticket }, rotated)).body.username, credentials.username);
  fromGame('FORGET ' + uuid);
  assert.equal((await post('/api/session', { ticket }, rotated)).body.username, null);
  assert.equal((await post('/api/login', { ticket, ...credentials, password: 'wrong-password', token: await mint(ticket, 'login') })).status, 401);
  assert.equal((await post('/api/login', { ticket, ...credentials, token: await mint(ticket, 'login') })).status, 200);
  assert.equal((await post('/api/session', { ticket: open(randomUUID(), 'JUNIPER') })).status, 409);
});

test('严格模式发题、静态资源和伪造令牌拒绝', async t => {
  assert.equal(resolveCaptchaOptions(captchaOptions).challengeRounds, 1);
  const { base, post, open, messages } = await setup(t, true);
  for (const path of ['/', '/style.css', '/app.js', '/valley.svg', '/captcha/assets/captcha.js', '/captcha/assets/pow-worker.js']) {
    assert.equal((await post(path)).status, 200);
  }
  const ticket = open();
  const { body: { intent } } = await post('/api/intent', { ticket });
  const pow = await post('/captcha/v1/pow', { action: 'bind', intent });
  assert.equal(pow.status, 200);
  assert.ok(pow.body.bits >= 20);
  assert.equal((await post('/captcha/v1/pow', { action: 'login', intent })).status, 403);
  assert.equal((await post('/api/login', { ticket, token: '0'.repeat(64), ...credentials })).status, 403);
  assert.deepEqual(messages, []);
});

test('跨会话、过期、跨来源、跨 IP、离线链接均拒绝', async t => {
  const { post, open, mint, fromGame } = await setup(t);
  const ticket = open();
  assert.equal((await post('/api/session', { ticket }, '', { origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post('/api/session', { ticket }, '', { 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.equal((await post('/api/session', { ticket: open(undefined, undefined, -100) })).status, 410);
  const other = open(randomUUID(), 'Pine');
  await post('/api/intent', { ticket: other });
  const token = await mint(ticket);
  assert.equal((await post('/api/login', { ticket: other, token, ...credentials })).status, 403);
  fromGame('CLOSE ' + ticket);
  assert.equal((await post('/api/login', { ticket, token, ...credentials })).status, 410);
});

test('并发重复提交只放行一次，账号不可重复绑定', async t => {
  const { post, open, mint, messages } = await setup(t);
  const ticket = open();
  const token = await mint(ticket);
  const replies = await Promise.all([1, 2].map(() => post('/api/login', { ticket, token, ...credentials })));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.equal(messages.filter(m => m.startsWith('PASS ')).length, 1);
  const other = open(randomUUID(), 'Rowan');
  assert.equal((await post('/api/login', { ticket: other, token: await mint(other), ...credentials })).status, 409);
});

test('密码计算期间退出游戏不会绑定或放行', async t => {
  const { accounts, post, mint, open, fromGame, messages } = await setup(t);
  const ticket = open();
  const prepare = accounts.prepare.bind(accounts);
  accounts.prepare = async (...args) => {
    const result = prepare(...args);
    fromGame('CLOSE ' + ticket);
    return result;
  };
  const reply = await post('/api/login', { ticket, token: await mint(ticket), ...credentials });
  assert.equal(reply.status, 410);
  assert.equal(accounts.db.prepare('SELECT count(*) AS n FROM accounts').get().n, 0);
  assert.deepEqual(messages, []);
});
