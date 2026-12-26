import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Accounts } from '../web/accounts.mjs';
import { createApp } from '../web/app.mjs';
import { captchaOptions } from '../web/captcha-options.mjs';
import { resolveCaptchaOptions } from '../web/ncaptcha/src/core.js';

const origin = 'https://login.example.test';
const credentials = { password: 'test-passphrase-439', remember: true };
const newTicket = () => randomBytes(32).toString('base64url');

async function setup(t, captchaConfig = { ...captchaOptions(), enabled: false, minTokenAgeMs: 0 }, allowRegistration = true) {
  const dir = mkdtempSync(join(tmpdir(), 'nauth-'));
  const path = join(dir, 'test.sqlite');
  const accounts = new Accounts(path);
  // Integration tests exercise the real intent/token store. Only tests omit the human challenge.
  const messages = [], logs = [];
  const { server, fromGame, captcha } = createApp({ accounts, captchaConfig, allowRegistration, origin,
    logError: line => logs.push(line), proxies: ['127.0.0.1'], send(line) {
    messages.push(line);
    const [op,, id] = line.split(' ');
    if (op === 'CHECK') fromGame('COMMIT ' + id);
    if (op === 'CHECK_CHANGE') fromGame('ALLOW_CHANGE ' + id);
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
  function open(id = uuid, player = 'Juniper', ttl = 180000, operation = 'OPEN') {
    const ticket = newTicket();
    fromGame([operation, ticket, id, Buffer.from(player).toString('base64url'), Date.now() + ttl, '127.0.0.1'].join(' '));
    return ticket;
  }
  async function post(url, body, cookie = '', extra = {}) {
    const req = request(base + url, {
      method: body ? 'POST' : 'GET',
      headers: { host: new URL(origin).host, 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1', origin, cookie, ...extra }
    });
    const response = once(req, 'response');
    req.end(JSON.stringify(body));
    const [res] = await response;
    let data = '';
    res.setEncoding('utf8');
    for await (const chunk of res) data += chunk;
    return { status: res.statusCode, body: body ? JSON.parse(data) : data, headers: res.headers, cookie: res.headers['set-cookie']?.[0] };
  }
  async function mint(ticket, action = 'bind') {
    const { body: { intent } } = await post('/api/intent', { ticket });
    assert.ok(intent);
    const { body: { token } } = await post('/captcha/v1/verify', { intent, action });
    assert.ok(token);
    return token;
  }
  return { uuid, path, accounts, fromGame, open, post, mint, messages, logs, base };
}

test('RayID 关联登录、验证码和浏览器报错，忽略外部编号、不泄露凭据', async t => {
  const { open, post, logs, messages, accounts } = await setup(t, captchaOptions());
  const ticket = open(), forged = 'deadbeefdeadbeef';
  const sensitive = { ticket, token: 'private-token', password: 'private-password', rayId: forged };
  const ok = await post('/api/session', { ticket });
  assert.equal(ok.body.rayId, undefined);
  assert.equal(ok.headers['x-ray-id'], undefined);
  assert.deepEqual(logs, []);
  const ids = new Set();
  async function expectTrace(path, data, status, reason) {
    const result = await post(path, data, 'private-cookie', { 'x-ray-id': forged });
    const id = result.body.rayId;
    assert.equal(result.status, status);
    assert.match(id, /^[a-f0-9]{16}$/);
    assert.equal(result.headers['x-ray-id'], id);
    assert.equal(ids.has(id), false);
    ids.add(id);
    assert.equal(logs.length, ids.size);
    assert.ok(logs.at(-1).includes('RayID=' + id + ' path=' + path.split('?')[0] + ' status=' + status));
    assert.match(logs.at(-1), reason);
    const saved = accounts.findRay(id);
    assert.equal(saved.path, path.split('?')[0]);
    assert.equal(saved.status, status);
    assert.match(saved.reason, reason);
    assert.doesNotMatch(JSON.stringify(saved), /private-|deadbeef|[\r\n]/);
    assert.ok(!JSON.stringify(saved).includes(ticket));
    return result.body;
  }
  await expectTrace('/api/session', { ticket: newTicket() }, 410, /链接已失效/);
  await expectTrace('/api/login', sensitive, 403, /人机验证无效/);
  const pow = await expectTrace('/captcha/v1/pow?action=private-query', { action: 'bind' }, 403, /INTENT_REQUIRED/);
  assert.equal(pow.code, 'INTENT_REQUIRED');
  await expectTrace('/api/client-error', { ticket, code: 'CLICK_REQUIRED' }, 200, /CLICK_REQUIRED/);
  await expectTrace('/api/client-error', { ticket, code: 'private-message\nforged' }, 400, /无效/);
  accounts.lookup = () => { throw new Error('private-exception'); };
  const internal = await expectTrace('/api/session', sensitive, 500, /INTERNAL_ERROR/);
  assert.doesNotMatch(JSON.stringify(internal), /private-/);
  assert.doesNotMatch(logs.join(''), /private-|deadbeef|[\r\n]/);
  assert.ok(!logs.join('').includes(ticket));
  assert.deepEqual(messages, []);
});

test('RayID 只能通过游戏进程查询，重启后保留，过期和不存在的编号返回未找到', async t => {
  const { accounts, path, post, fromGame, messages } = await setup(t, captchaOptions());
  const { body: { rayId } } = await post('/captcha/v1/pow', { action: 'bind' });
  const requestId = newTicket();
  const query = 'RAY ' + requestId + ' ' + rayId;
  assert.equal((await post('/api/rayid', { rayId })).status, 404);
  fromGame('RAY bad ' + rayId);
  fromGame(query + ' extra');
  fromGame('RAY ' + requestId + ' invalid');
  assert.deepEqual(messages, []);
  fromGame(query);
  const [op, id, time, route, status, reason] = messages.shift().split(' ');
  assert.equal(op, 'RAY_OK');
  assert.equal(id, requestId);
  assert.equal(route, '/captcha/v1/pow');
  assert.equal(status, '403');
  assert.match(Buffer.from(reason, 'base64url').toString(), /业务后端.*INTENT_REQUIRED/);
  const reopened = new Accounts(path);
  try {
    assert.equal(reopened.findRay(rayId).created_at, Number(time));
    reopened.db.prepare('UPDATE ray_errors SET created_at=? WHERE ray_id=?').run(Date.now() - 7 * 86400000, rayId);
  } finally { reopened.close(); }
  fromGame(query);
  assert.equal(messages.shift(), 'RAY_ERROR ' + requestId + ' NOT_FOUND');
  accounts.pruneRays();
  assert.equal(accounts.db.prepare('SELECT count(*) AS n FROM ray_errors').get().n, 0);
  fromGame(query);
  assert.equal(messages.shift(), 'RAY_ERROR ' + requestId + ' NOT_FOUND');
  accounts.findRay = () => { throw new Error('private-exception'); };
  fromGame(query);
  assert.equal(messages.shift(), 'RAY_ERROR ' + requestId + ' FAILED');
});

test('RayID 仅保留最近一万条，保存失败仍返回原有错误并记录日志', async t => {
  const { accounts, post, logs } = await setup(t);
  accounts.db.exec('BEGIN');
  try {
    for (let i = 0; i <= 10000; i++)
      accounts.recordRay(i.toString(16).padStart(16, '0'), '/api/session', 410, '链接已失效');
  } finally { accounts.db.exec('COMMIT'); }
  assert.equal(accounts.db.prepare('SELECT count(*) AS n FROM ray_errors').get().n, 10000);
  assert.equal(accounts.findRay('0000000000000000'), undefined);
  assert.equal(accounts.findRay('0000000000002710').status, 410);
  accounts.recordRay = () => { throw new Error('private-exception'); };
  const result = await post('/api/session', { ticket: newTicket() });
  assert.equal(result.status, 410);
  assert.ok(logs[0].includes(result.body.rayId));
  assert.match(logs[0], /未保存到数据库/);
  assert.doesNotMatch(logs[0], /private-exception/);
});

test('暂停注册时仅允许已有账号登录或找回密码', async t => {
  const { accounts, uuid, open, post, mint, messages } = await setup(t, undefined, false);
  const ticket = open();
  for (const path of ['/api/session', '/api/intent', '/api/login']) {
    const reply = await post(path, { ticket, ...credentials, allowRegistration: true });
    assert.equal(reply.status, 403);
    assert.match(reply.body.error, /暂停新账号注册/);
  }
  assert.deepEqual(messages, []);
  const identity = { uuid, player: 'Juniper' };
  accounts.commit(identity, await accounts.newPassword(credentials.password), null, false, 1);
  const next = open();
  assert.equal((await post('/api/login', { ticket: next, ...credentials, token: await mint(next, 'login') })).status, 200);
  accounts.resetPassword(uuid);
  assert.equal((await post('/api/session', { ticket: open() })).body.action, 'reset_password');
});

test('绑定、SQLite 持久化、设备轮换和撤销、换设备登录', async t => {
  const { uuid, accounts, open, mint, post, fromGame, path } = await setup(t);
  let ticket = open();
  const first = await post('/api/login', { ticket, ...credentials, token: await mint(ticket) });
  assert.equal(first.status, 200);
  assert.match(first.cookie, /^__Host-nauth_.*HttpOnly; SameSite=Strict; Secure/);
  const cookie = first.cookie.split(';')[0];
  assert.equal((await post('/api/session', { ticket })).status, 410);
  const secondDb = new Accounts(path);
  assert.equal(secondDb.lookup({ uuid, player: 'Juniper' }).player, 'Juniper');
  assert.ok(secondDb.trusted(uuid, cookie.split('=')[1]));
  secondDb.close();
  const row = accounts.db.prepare('SELECT * FROM accounts').get();
  assert.equal(row.password_hash.length, 64);
  assert.equal(row.salt.length, 16);
  ticket = open();
  assert.equal((await post('/api/session', { ticket })).body.remembered, false);
  assert.equal((await post('/api/session', { ticket }, cookie)).body.remembered, true);
  assert.equal((await post('/api/login', { ticket, useDevice: true }, cookie)).status, 403);
  const again = await post('/api/login', { ticket, useDevice: true, remember: true, token: await mint(ticket, 'login') }, cookie);
  assert.equal(again.status, 200);
  const rotated = again.cookie.split(';')[0];
  ticket = open();
  assert.equal((await post('/api/session', { ticket }, cookie)).body.remembered, false);
  assert.equal((await post('/api/session', { ticket }, rotated)).body.remembered, true);
  assert.equal((await post('/api/session', { ticket }, rotated + '; ' + cookie)).body.remembered, false);
  fromGame('FORGET ' + uuid);
  assert.equal((await post('/api/session', { ticket }, rotated)).body.remembered, false);
  assert.equal((await post('/api/login', { ticket, ...credentials, password: 'wrong-password', token: await mint(ticket, 'login') })).status, 401);
  assert.equal((await post('/api/login', { ticket, ...credentials, token: await mint(ticket, 'login') })).status, 200);
  assert.equal((await post('/api/session', { ticket: open(randomUUID(), 'JUNIPER') })).status, 409);
});

test('旧版自选用户名升级为游戏名，保留 UUID、密码和设备，改名后仍需原密码', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nauth-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE accounts (uuid TEXT PRIMARY KEY, player TEXT NOT NULL UNIQUE COLLATE NOCASE,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE, salt BLOB, password_hash BLOB, created_at INTEGER, last_login INTEGER);
    CREATE TABLE devices (digest TEXT PRIMARY KEY, uuid TEXT REFERENCES accounts(uuid) ON DELETE CASCADE, expires INTEGER);
    CREATE INDEX device_owner ON devices(uuid);
  `);
  const session = { uuid: randomUUID(), player: 'Juniper' };
  const other = { uuid: randomUUID(), player: 'Rowan' };
  const seed = new Accounts(':memory:');
  const proof = await seed.prepare(session, credentials);
  const cookie = seed.commit(session, proof, null, true, 1);
  const device = seed.db.prepare('SELECT * FROM devices').get();
  seed.close();
  old.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, 1, 1)')
    .run(session.uuid, session.player, other.player, proof.salt, proof.hash);
  old.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(device.digest, device.uuid, device.expires);
  old.close();
  const upgraded = new Accounts(path);
  try {
    assert.ok(upgraded.trusted(session.uuid, cookie));
    assert.equal(upgraded.trusted(other.uuid, cookie), false);
    assert.equal(upgraded.lookup(other), undefined);
    upgraded.commit(other, await upgraded.prepare(other, { password: 'different-pass' }), null, false, 1);
    const renamed = { ...session, player: 'Alder' };
    await assert.rejects(upgraded.prepare(renamed, { password: 'different-pass' }), /密码不正确/);
    upgraded.commit(renamed, await upgraded.prepare(renamed, credentials), null, false, 1);
    assert.equal(upgraded.lookup(renamed).player, 'Alder');
    assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    upgraded.close();
  }
});

async function legacyAccount(t, password = 'small') {
  const app = await setup(t);
  // Simulate an existing account without allowing registrations to create short passwords.
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 });
  app.accounts.db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, 1, 1)')
    .run(app.uuid, 'Juniper', salt, hash);
  async function login(ticket, value = password) {
    const token = await app.mint(ticket, 'login');
    return app.post('/api/login', { ticket, password: value, token, remember: true });
  }
  return { ...app, login };
}

test('输错密码和冷却不分配 RayID，跨链接、改密和重启共享冷却，免密设备和管理员重置仍可用', async t => {
  const { accounts, path, uuid, open, login, post, mint, logs } = await legacyAccount(t, 'old');
  const identity = { uuid, player: 'Juniper' };
  const device = accounts.commit(identity, await accounts.prepare(identity, { password: 'old' }), null, true, 1);
  const ticket = open();
  assert.equal((await post('/api/login', { ticket, password: 'bad' })).status, 403);
  assert.equal(accounts.db.prepare('SELECT count(*) n FROM password_failures').get().n, 0);
  const count = logs.length;
  for (let i = 0; i < 4; ++i) {
    const wrong = await login(ticket, 'bad');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.rayId, undefined);
    assert.equal(wrong.headers['x-ray-id'], undefined);
  }
  const change = open(uuid, 'Juniper', 180000, 'CHANGE');
  const blocked = await post('/api/change-password', {
    ticket: change, oldPassword: 'wrong', newPassword: 'new-password', token: await mint(change, 'change_password')
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.rayId, undefined);
  assert.equal(blocked.headers['x-ray-id'], undefined);
  assert.equal(Number(blocked.headers['retry-after']), blocked.body.retryAfter);
  assert.ok(blocked.body.retryAfter > 0 && blocked.body.retryAfter <= 15);
  const next = open();
  assert.ok((await post('/api/session', { ticket: next })).body.retryAfter > 0);
  const reopened = new Accounts(path);
  try {
    await assert.rejects(reopened.prepare(identity, { password: 'old' }), { status: 429 });
    assert.equal((await reopened.prepare(identity, { useDevice: true }, device)).device, device);
  } finally { reopened.close(); }
  accounts.db.exec('UPDATE password_failures SET failed_at = failed_at - 16000');
  const again = await login(next, 'bad');
  assert.equal(again.status, 429);
  assert.ok(again.body.retryAfter > 15 && again.body.retryAfter <= 30);
  assert.equal(logs.length, count);
  assert.equal(accounts.db.prepare('SELECT count(*) AS n FROM ray_errors').get().n, count);
  accounts.resetPassword(uuid);
  assert.equal(accounts.passwordRetryAfter(uuid), 0);
  assert.equal(accounts.trusted(uuid, device), false);
});

test('长期未失败时重新计数，成功登录清除记录，重置前的迟到结果不能锁定新密码', async t => {
  const { accounts, uuid } = await legacyAccount(t, 'old');
  const identity = { uuid, player: 'Juniper' };
  accounts.db.prepare('INSERT INTO password_failures VALUES (?, 10, ?)').run(uuid, Date.now() - 901000);
  await assert.rejects(accounts.prepare(identity, { password: 'bad' }), { status: 401 });
  const count = () => accounts.db.prepare('SELECT failures FROM password_failures WHERE uuid = ?').get(uuid)?.failures;
  assert.equal(count(), 1);
  accounts.commit(identity, await accounts.prepare(identity, { password: 'old' }), null, false, 30);
  assert.equal(count(), undefined);
  const stale = accounts.prepare(identity, { password: 'bad' });
  accounts.resetPassword(uuid);
  await assert.rejects(stale, { status: 401 });
  assert.equal(count(), undefined);
});

test('短密码仅限旧账号，错误密码不会触发提醒，第五次验证成功仍可跳过', async t => {
  const { open, login, post, mint, messages } = await legacyAccount(t, 'x');
  const fresh = open(randomUUID(), 'NewPlayer');
  assert.equal((await post('/api/login', { ticket: fresh, password: '123456789', token: await mint(fresh) })).status, 400);
  const ticket = open();
  for (const value of ['bad', 'wrong', '1234', '123456789']) {
    const wrong = await login(ticket, value);
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.reminder, undefined);
  }
  const result = await login(ticket);
  const { reminder } = result.body;
  assert.match(reminder, /^[\w-]{43}$/);
  assert.equal(result.cookie, undefined);
  assert.deepEqual(messages, []);
  const skip = { ticket, reminder, choice: 'skip' };
  const logged = await post('/api/password', skip);
  assert.equal(logged.body.ok, true);
  assert.equal(messages.filter(m => m.startsWith('PASS ')).length, 1);
  assert.equal((await post('/api/password', skip)).status, 410);
  const next = open();
  assert.equal((await post('/api/session', { ticket: next }, logged.cookie.split(';')[0])).body.remembered, true);
  const again = await login(next);
  assert.ok(again.body.reminder && again.body.reminder !== reminder);
});

test('改密只接受本次验证凭据，单轮人机验证后放行一次，旧密码和旧设备失效', async t => {
  const { open, login, post, accounts, uuid, messages } = await legacyAccount(t, '123456789');
  const first = open();
  const old = await post('/api/password', {
    ticket: first, reminder: (await login(first)).body.reminder, choice: 'skip'
  });
  const oldCookie = old.cookie.split(';')[0];
  const ticket = open();
  const stale = open();
  const other = (await login(stale)).body.reminder;
  const { reminder } = (await login(ticket)).body;
  const change = { ticket, reminder, choice: 'change', password: 'abcdefghij' };
  assert.equal((await post('/api/password', { ...change, reminder: other })).status, 403);
  assert.equal((await post('/api/password', { ...change, reminder: undefined })).status, 403);
  assert.equal((await post('/api/password', { ...change, password: '123456789' })).status, 400);
  assert.equal((await post('/api/password', { ...change, choice: undefined })).status, 400);
  assert.equal((await post('/api/session', { ticket })).body.reminder, undefined);
  assert.equal(messages.filter(m => m.startsWith('PASS ')).length, 1);
  const before = accounts.lookup({ uuid, player: 'Juniper' });
  const results = await Promise.all([post('/api/password', change), post('/api/password', change)]);
  const success = results.find(r => r.status === 200);
  assert.ok(success && results.some(r => r.status === 409 || r.status === 410));
  const after = accounts.lookup({ uuid, player: 'Juniper' });
  assert.notDeepEqual(before.salt, after.salt);
  assert.notDeepEqual(before.password_hash, after.password_hash);
  assert.equal(messages.filter(m => m.startsWith('PASS ')).length, 2);
  assert.equal((await post('/api/password', { ticket: stale, reminder: other, choice: 'skip' })).status, 401);
  const next = open();
  assert.equal((await post('/api/session', { ticket: next }, oldCookie)).body.remembered, false);
  assert.equal((await post('/api/session', { ticket: next }, success.cookie.split(';')[0])).body.remembered, true);
  assert.equal((await login(next)).status, 401);
  assert.deepEqual((await login(next, change.password)).body, { ok: true });
});

test('改密过程中游戏断线，旧密码保持有效且不放行', async t => {
  const { open, login, post, fromGame, accounts, messages } = await legacyAccount(t);
  const ticket = open();
  const { reminder } = (await login(ticket)).body;
  const derive = accounts.newPassword.bind(accounts);
  accounts.newPassword = password => {
    const pending = derive(password);
    fromGame('CLOSE ' + ticket);
    return pending;
  };
  const change = { ticket, reminder, choice: 'change', password: 'new-password-120' };
  assert.equal((await post('/api/password', change)).status, 410);
  assert.equal((await post('/api/password', { ticket, reminder, choice: 'skip' })).status, 410);
  assert.deepEqual(messages, []);
  assert.ok((await login(open())).body.reminder);
});

test('主动改密要求旧密码和专用人机验证，不接受免密凭据或登录票据', async t => {
  const { open, post, mint, messages, uuid, accounts } = await setup(t);
  const login = open();
  const registration = await post('/api/login', { ticket: login, ...credentials, token: await mint(login) });
  const cookie = registration.cookie.split(';')[0];
  const oldPassword = credentials.password;
  const newPassword = 'changed-passphrase';
  const path = '/api/change-password';
  const ordinary = open();
  assert.equal((await post(path, { ticket: ordinary, oldPassword, newPassword })).status, 403);
  messages.length = 0;
  const first = open(uuid, 'Juniper', 180000, 'CHANGE');
  const ticket = open(uuid, 'Juniper', 180000, 'CHANGE');
  assert.equal((await post('/api/session', { ticket: first })).status, 410);
  const session = await post('/api/session', { ticket }, cookie);
  assert.equal(session.body.action, 'change_password');
  assert.equal(session.body.remembered, false);
  assert.equal((await post('/api/login', { ticket }, cookie)).status, 403);
  assert.equal((await post('/api/password', { ticket, choice: 'skip' })).status, 403);
  const valid = { ticket, oldPassword, newPassword };
  assert.equal((await post(path, valid, cookie)).status, 403);
  const token = () => mint(ticket, 'change_password');
  assert.equal((await post(path, { ticket, newPassword, useDevice: true, token: await token() }, cookie)).status, 400);
  const wrong = await post(path, { ...valid, oldPassword: 'wrong', token: await token() }, cookie);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.rayId, undefined);
  assert.equal(wrong.headers['x-ray-id'], undefined);
  const unchanged = await post(path, { ...valid, newPassword: oldPassword, token: await token() });
  assert.equal(unchanged.status, 400);
  assert.equal(unchanged.body.rayId, undefined);
  assert.deepEqual(messages, []);
  assert.ok(accounts.trusted(uuid, cookie.split('=')[1]));
  const updated = await post(path, { ...valid, token: await token() }, cookie);
  assert.equal(updated.status, 200);
  assert.match(updated.cookie, /Max-Age=0/);
  assert.deepEqual(messages, ['CHECK_CHANGE ' + uuid + ' ' + ticket, 'CHANGED ' + uuid + ' ' + ticket]);
  assert.equal((await post(path, valid)).status, 410);
  assert.equal(accounts.trusted(uuid, cookie.split('=')[1]), false);
  assert.equal((await post('/api/login', { ticket: ordinary, password: oldPassword, token: await mint(ordinary, 'login') })).status, 401);
  assert.equal((await post('/api/login', { ticket: ordinary, password: newPassword, token: await mint(ordinary, 'login') })).status, 200);
});

test('跨服改密绑定当前代理连接，支持短旧密码并在断线后失效', async t => {
  const { fromGame, uuid, base, post, mint, messages, accounts } = await legacyAccount(t);
  const key = newTicket();
  const player = 'Juniper';
  const grant = () => fromGame(['GRANT', key, uuid, Buffer.from(player).toString('base64url'), 180000, '127.0.0.1'].join(' '));
  async function proxy(operation, secret = key) {
    const req = request(base + '/api/proxy-password', { method: 'POST', headers: {
      host: new URL(origin).host, 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1', authorization: 'Bearer ' + secret
    } });
    const response = once(req, 'response');
    req.end(JSON.stringify({ operation, uuid }));
    const [res] = await response;
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body };
  }
  assert.equal((await proxy('open')).status, 403);
  grant();
  assert.equal((await proxy('open', newTicket())).status, 403);
  const ticket = (await proxy('open')).body;
  assert.match(ticket, /^[\w-]{43}$/);
  assert.notEqual(ticket, key);
  const change = (newPassword, token) => post('/api/change-password', { ticket, oldPassword: 'small', newPassword, token });
  assert.equal((await change('short', await mint(ticket, 'change_password'))).status, 400);
  assert.equal((await change('new-passphrase', await mint(ticket, 'change_password'))).status, 200);
  assert.deepEqual(messages, []);
  await accounts.prepare({ uuid, player }, { password: 'new-passphrase' });
  const second = (await proxy('open')).body;
  assert.equal((await proxy('close')).status, 204);
  assert.equal((await post('/api/session', { ticket: second })).status, 410);
  assert.equal((await proxy('open')).status, 403);
  grant();
  const beforeReset = (await proxy('open')).body;
  assert.match(beforeReset, /^[\w-]{43}$/);
  fromGame('RESET ' + newTicket() + ' ' + Buffer.from(uuid).toString('base64url'));
  assert.equal((await post('/api/session', { ticket: beforeReset })).status, 410);
  assert.equal((await proxy('open')).status, 403);
});

test('主动改密尚未提交时断线，保留旧密码', async t => {
  const { fromGame, uuid, open, post, mint, messages, accounts } = await legacyAccount(t);
  const ticket = open(uuid, 'Juniper', 180000, 'CHANGE');
  const derive = accounts.newPassword.bind(accounts);
  accounts.newPassword = password => {
    fromGame('CLOSE ' + ticket);
    return derive(password);
  };
  const reply = await post('/api/change-password', {
    ticket, token: await mint(ticket, 'change_password'), oldPassword: 'small', newPassword: 'new-passphrase'
  });
  assert.equal(reply.status, 410);
  assert.deepEqual(messages, []);
  await accounts.prepare({ uuid, player: 'Juniper' }, { password: 'small' });
});

test('管理员重置保留 UUID，撤销旧凭据，重置码只能配合专用验证使用一次', async t => {
  const { open, post, mint, messages, uuid, accounts, fromGame, path } = await setup(t);
  const first = open();
  const registration = await post('/api/login', { ticket: first, ...credentials, token: await mint(first) });
  const cookie = registration.cookie.split(';')[0];
  const identity = { uuid, player: 'Juniper' };
  const oldProof = await accounts.prepare(identity, credentials);
  const original = accounts.lookup(identity);
  const oldLogin = open();
  const oldChange = open(uuid, 'Juniper', 180000, 'CHANGE');
  function reset(target) {
    const request = newTicket();
    fromGame('RESET ' + request + ' ' + Buffer.from(target).toString('base64url'));
    const [status, id, result, name, code] = messages.at(-1).split(' ');
    assert.equal(id, request);
    if (status === 'RESET_ERROR') return result;
    assert.equal(status, 'RESET_OK');
    assert.equal(result, uuid);
    assert.equal(Buffer.from(name, 'base64url').toString(), identity.player);
    assert.match(code, /^[\w-]{22}$/);
    return code;
  }
  assert.equal(reset('NoSuchPlayer'), 'NOT_FOUND');
  assert.ok(accounts.trusted(uuid, cookie.split('=')[1]));
  const replaced = reset('jUnIpEr');
  assert.equal((await post('/api/session', { ticket: oldLogin })).status, 410);
  assert.equal((await post('/api/session', { ticket: oldChange })).status, 410);
  assert.throws(() => accounts.commit(identity, oldProof, null, false, 30), /登录凭据/);
  assert.equal(accounts.trusted(uuid, cookie.split('=')[1]), false);
  const resetCode = reset(uuid.toUpperCase());
  assert.notEqual(resetCode, replaced);
  const reopened = new Accounts(path);
  const stored = reopened.lookup(identity);
  reopened.close();
  assert.equal(stored.created_at, original.created_at);
  assert.notEqual(stored.reset_digest, resetCode);
  assert.ok(stored.reset_expires > Date.now());
  const ticket = open();
  const session = (await post('/api/session', { ticket }, cookie)).body;
  assert.equal(session.action, 'reset_password');
  assert.equal(session.remembered, false);
  assert.equal(session.resetCode, undefined);
  const next = { ticket, resetCode, newPassword: 'fresh-passphrase' };
  const token = () => mint(ticket, 'reset_password');
  assert.equal((await post('/api/login', next)).status, 403);
  assert.equal((await post('/api/login', { ticket, ...credentials, useDevice: true, token: await token() }, cookie)).status, 401);
  assert.equal((await post('/api/login', { ...next, resetCode: replaced, token: await token() })).status, 401);
  assert.equal((await post('/api/login', { ...next, newPassword: '123', token: await token() })).status, 400);
  assert.equal((await post('/api/login', { ...next, token: await token() })).status, 200);
  assert.equal((await post('/api/session', { ticket })).status, 410);
  assert.equal(accounts.lookup(identity).reset_digest, null);
  await assert.rejects(accounts.prepare(identity, credentials), /密码不正确/);
  await accounts.prepare(identity, { password: next.newPassword });
  assert.equal((await post('/api/session', { ticket: open() })).body.action, 'login');
});

test('重置码在写入前失效时拒绝提交，过期后不开放重新注册', async t => {
  const { open, post, uuid, accounts } = await legacyAccount(t);
  const session = { uuid, player: 'Juniper' };
  const { code } = accounts.resetPassword(uuid);
  const proof = await accounts.prepare(session, { resetCode: code, newPassword: 'another-password' });
  accounts.resetPassword(uuid);
  assert.throws(() => accounts.commit(session, proof, null, false, 30), /重置码已失效/);
  accounts.db.prepare('UPDATE password_resets SET expires = 1 WHERE uuid = ?').run(uuid);
  assert.equal((await post('/api/session', { ticket: open() })).status, 410);
  assert.equal((await post('/api/session', { ticket: open(randomUUID(), 'Juniper') })).status, 409);
  assert.ok(accounts.lookup(session).reset_digest);
});

test('旧配置默认单击验证，图片模式保留一轮和私有题库，非法模式不能关闭验证', () => {
  assert.equal(resolveCaptchaOptions(captchaOptions()).mode, 'click');
  assert.equal(captchaOptions('click', 'private').imagesDir, undefined);
  for (const mode of ['strict', 'normal', ' IMAGE ', 'puzzle']) {
    const config = resolveCaptchaOptions(captchaOptions(mode, 'private'));
    assert.equal(config.mode, mode === 'puzzle' ? 'puzzle' : 'strict');
    assert.equal(config.challengeRounds, 1);
    assert.equal(config.requireIntent, true);
    assert.equal(config.imagesDir, 'private');
    assert.equal(config.requirePrivateImages, true);
  }
  assert.throws(() => captchaOptions('off'), /captcha-mode/);
});

test('默认单击模式由服务端决定，校验操作绑定并拒绝缺少单击验证的登录', async t => {
  const { post, open, messages } = await setup(t, captchaOptions());
  const ticket = open();
  assert.equal((await post('/api/session', { ticket, captchaMode: 'strict' })).body.captchaMode, 'click');
  const { body: { intent } } = await post('/api/intent', { ticket });
  const pow = await post('/captcha/v1/pow', { action: 'bind', intent, mode: 'strict' });
  assert.equal(pow.status, 200);
  assert.equal(pow.body.mode, 'click');
  assert.ok(pow.body.minSolveMs > 0 && pow.body.bits >= 20);
  assert.equal((await post('/captcha/v1/pow', { action: 'login', intent })).status, 403);
  assert.equal((await post('/api/login', { ticket, token: '0'.repeat(64), ...credentials })).status, 403);
  assert.deepEqual(messages, []);
});

test('登录表单使用提交按钮，组件脚本、样式和 Worker 均可从同一版本目录加载', async t => {
  const { post } = await setup(t);
  const html = (await post('/')).body;
  assert.match(html, /rel="icon".*favicon\.svg/);
  assert.match(html, /验证码来自\s*<img src="\/ncaptcha\.svg"[^>]*alt="nCaptcha"/);
  assert.match((await post('/ncaptcha.svg')).body, /<svg /);
  assert.match(html, /<button id="submit" type="submit">/);
  assert.doesNotMatch(html, /id="verification"/);
  const [, folder] = html.match(/src="(\/captcha\/assets\/[a-f0-9]+\/)captcha\.js"/);
  assert.match((await post('/favicon.svg')).body, /<svg /);
  assert.ok((await post('/favicon.ico')).body.startsWith('\x00\x00\x01\x00\x02\x00'));
  assert.equal((await post('/apple-touch-icon.png')).body.slice(1, 4), 'PNG');
  for (const path of ['/style.css', '/app.js', '/valley.svg', '/captcha/assets/captcha.js?v=417ea44',
    '/captcha/assets/1e2827f/captcha.js', '/captcha/assets/f1f69ae1/captcha.js', '/captcha/assets/34564e32/captcha.js',
    folder + 'captcha.js', folder + 'captcha.css', folder + 'pow-worker.js']) {
    assert.equal((await post(path)).status, 200);
  }
  const compressed = await post(folder + 'captcha.js', undefined, '', { 'accept-encoding': 'gzip' });
  assert.equal(compressed.headers['content-encoding'], 'gzip');
  assert.match(compressed.headers.vary, /Accept-Encoding/);
  const plain = await post(folder + 'captcha.js', undefined, '', { 'accept-encoding': 'gzip;q=0' });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
});

for (const mode of ['strict', 'puzzle']) test(mode + ' 发题并拒绝伪造令牌', async t => {
  const { post, open, messages } = await setup(t, captchaOptions(mode));
  const ticket = open();
  assert.equal((await post('/api/session', { ticket })).body.captchaMode, mode);
  const { body: { intent } } = await post('/api/intent', { ticket });
  const pow = await post('/captcha/v1/pow', { action: 'bind', intent });
  assert.equal(pow.status, 200);
  assert.equal(pow.body.mode, undefined);
  assert.ok(pow.body.bits >= 20);
  assert.equal((await post('/captcha/v1/pow', { action: 'login', intent })).status, 403);
  assert.equal((await post('/api/login', { ticket, token: '0'.repeat(64), ...credentials })).status, 403);
  assert.deepEqual(messages, []);
});

test('跨会话、过期、跨来源、跨 IP、离线链接均拒绝', async t => {
  const { post, open, mint, fromGame } = await setup(t);
  const ticket = open();
  assert.equal((await post('/api/session', { ticket }, '', { origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post('/api/session', { ticket }, '', { 'sec-fetch-site': 'cross-site' })).status, 403);
  for (const value of ['', 'bad', '127.0.0.1, bad', '::1%3']) {
    const headers = { 'x-forwarded-for': value };
    assert.equal((await post('/api/session', { ticket }, '', headers)).status, 403);
    assert.equal((await post('/captcha/v1/pow', { action: 'bind' }, '', headers)).status, 403);
  }
  const local = await post('/api/session', { ticket }, '', { 'x-forwarded-for': '192.0.2.1, ::ffff:127.0.0.1' });
  assert.equal(local.status, 200);
  assert.equal(local.headers['cache-control'], 'no-store');
  assert.equal(local.headers['x-frame-options'], 'DENY');
  assert.equal(local.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal((await post('/api/session', { ticket }, '', { 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.equal((await post('/api/session', { ticket: open(undefined, undefined, -100) })).status, 410);
  const other = open(randomUUID(), 'Pine');
  await post('/api/intent', { ticket: other });
  const token = await mint(ticket);
  assert.equal((await post('/api/login', { ticket: other, token, ...credentials })).status, 403);
  fromGame('CLOSE ' + ticket);
  assert.equal((await post('/api/login', { ticket, token, ...credentials })).status, 410);
});

test('并发重复提交只放行一次，网页无法替换玩家身份', async t => {
  const { post, open, mint, messages, accounts, uuid } = await setup(t);
  const ticket = open();
  const token = await mint(ticket);
  const replies = await Promise.all([1, 2].map(() => post('/api/login', { ticket, token, ...credentials })));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.equal(messages.filter(m => m.startsWith('PASS ')).length, 1);
  const id = randomUUID();
  const other = open(id, 'Rowan');
  const fake = { username: 'Juniper', player: 'Juniper', uuid };
  assert.equal((await post('/api/login', { ticket: other, token: await mint(other), ...credentials, ...fake })).status, 200);
  assert.equal(accounts.lookup({ uuid: id, player: 'Rowan' }).player, 'Rowan');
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
