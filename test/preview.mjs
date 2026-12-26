// Local browser demo only. This file is outside the web bundle shipped in the JAR.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Accounts } from '../web/accounts.mjs';
import { createApp } from '../web/app.mjs';
import { createCaptcha } from '../web/ncaptcha/src/index.js';
import { captchaOptions } from '../web/captcha-options.mjs';

const host = '127.0.0.1';
const port = Number(process.env.NAUTH_PREVIEW_PORT || 8791);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port');
const origin = 'http://' + host + ':' + port;
const uuid = '12acbb21-a0ef-44a3-b448-4eee34a33182';
const name = Buffer.from('NAuthTester').toString('base64url');
const dir = new URL(port === 8791 ? '../.local/preview/' : `../.local/preview-${port}/`, import.meta.url);
mkdirSync(dir, { recursive: true });
const accounts = new Accounts(fileURLToPath(new URL('preview.sqlite', dir)));
const captcha = createCaptcha(captchaOptions);
let current;
const { server, fromGame } = createApp({
  origin, captcha, accounts,
  send(line) {
    const [op, player, id] = line.split(' ');
    if (player !== uuid || id !== current) return;
    if (op === 'CHECK') fromGame('COMMIT ' + id);
    if (op === 'CHECK_CHANGE') fromGame('ALLOW_CHANGE ' + id);
    if (op === 'PASS') fromGame('ACK ' + id);
  }
});

// Refreshing the page simulates disconnecting and joining again.
createServer((req, res) => {
  if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  if (req.method === 'GET' && (req.url === '/' || req.url === '/changepassword')) {
    if (current) fromGame('CLOSE ' + current);
    current = randomBytes(32).toString('base64url');
    const operation = req.url === '/changepassword' ? 'CHANGE' : 'OPEN';
    fromGame([operation, current, uuid, name, Date.now() + 180000, host].join(' '));
    res.writeHead(302, { Location: '/login#' + current, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.url === '/login') req.url = '/';
  server.emit('request', req, res);
}).listen(port, host, () => console.log('nAuth preview ' + origin));
