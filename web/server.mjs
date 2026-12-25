import { createInterface } from 'node:readline';
import { createCaptcha } from './ncaptcha/src/index.js';
import { captchaOptions } from './captcha-options.mjs';
import { Accounts } from './accounts.mjs';
import { createApp } from './app.mjs';

const [origin, host, port, days, proxies, imagesDir, match] = process.argv.slice(2);
if (!Number.isInteger(+port) || +port < 1 || +port > 65535 || !host) throw new Error('请检查监听地址与端口');
if (!origin.startsWith('https://') && !['127.0.0.1', '::1'].includes(host)) throw new Error('本机调试请监听回环地址');
const captcha = createCaptcha({
  ...captchaOptions,
  ...(imagesDir ? { imagesDir, requirePrivateImages: true } : {})
});
const accounts = new Accounts('nauth.sqlite');
const send = line => process.stdout.write(line + '\n');
const { server, fromGame } = createApp({
  accounts, captcha, origin, days: +days, proxies: proxies.split(',').filter(Boolean), matchIp: match !== 'false', send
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
