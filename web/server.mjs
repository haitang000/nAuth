import { createInterface } from 'node:readline';
import { captchaOptions } from './captcha-options.mjs';
import { Accounts } from './accounts.mjs';
import { createApp } from './app.mjs';

const [origin, host, port, days, proxies, imagesDir, match, mode, registration = 'true'] = process.argv.slice(2);
if (!Number.isInteger(+port) || +port < 1 || +port > 65535 || !host) throw new Error('请检查监听地址与端口');
if (!origin.startsWith('https://') && !['127.0.0.1', '::1'].includes(host)) throw new Error('本机调试请监听回环地址');
const captchaConfig = captchaOptions(mode, imagesDir);
// New account databases and SQLite sidecars are private to the server user on Unix.
if (process.platform !== 'win32') process.umask(0o077);
const accounts = new Accounts('nauth.sqlite');
const send = line => process.stdout.write(line + '\n');
const { server, fromGame, captcha } = createApp({
  accounts, captchaConfig, origin, days: +days, proxies: proxies.split(',').filter(Boolean),
  matchIp: match !== 'false', allowRegistration: registration === 'true', send
});
const pipe = createInterface({ input: process.stdin });
pipe.on('line', fromGame);
pipe.once('close', () => {
  server.close();
  server.closeAllConnections();
  accounts.close();
  process.exit(0);
});
server.listen(+port, host, () => send('READY'));
