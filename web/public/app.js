'use strict';
const $ = selector => document.querySelector(selector);
const ticket = location.hash.slice(1);
history.replaceState(null, '', '/');
const form = $('#credentials');
const passwordReminder = $('#passwordReminder');
const verification = $('#verification');
const captchaBox = $('#captcha');
const back = $('#switch');
const clock = $('time');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const ease = 'cubic-bezier(.22,.76,.24,1)';
let timer, widget, done = false;
const loadingPage = $('#loading');
let current = loadingPage;
let endTransition;

// The deck's natural height takes over when the transition ends. Leave the
// live form and captcha intact, including focus, password manager and dialog state.
function resize(box, before, after) {
  if (motion.matches || !box.animate || Math.abs(before - after) < 0.5) return;
  box.getAnimations().forEach(animation => animation.cancel());
  box.animate([{ height: before + 'px' }, { height: after + 'px' }], { duration: 290, easing: ease });
}

function slide(next) {
  if (next === current) return;
  // A quick back/next click may reuse the outgoing panel before its animation ends.
  endTransition?.();
  const old = current;
  current = next;
  const deck = next.parentElement;
  const before = deck.getBoundingClientRect().height;
  old.inert = true;
  old.classList.add('leaving');
  next.hidden = next.inert = false;
  const cleanup = () => {
    if (endTransition !== cleanup) return;
    old.hidden = true;
    old.classList.remove('leaving');
    endTransition = null;
  };
  endTransition = cleanup;
  if (motion.matches || !next.animate) return cleanup();
  old.getAnimations().forEach(animation => animation.cancel());
  next.getAnimations().forEach(animation => animation.cancel());
  resize(deck, before, next.getBoundingClientRect().height);
  const out = old.animate([
    { transform: 'translateX(0)', opacity: 1 },
    { transform: 'translateX(-65%)', opacity: 0 }
  ], { duration: 190, easing: 'cubic-bezier(.4,0,.6,1)' });
  out.finished.then(cleanup, cleanup);
  next.animate([
    { transform: 'translateX(80%)', opacity: 0 },
    { transform: 'translateX(0)', opacity: 1 }
  ], { duration: 260, delay: 55, fill: 'backwards', easing: ease });
}

const heights = new WeakMap();
const observer = new ResizeObserver(entries => {
  for (const { target } of entries) {
    const box = target.parentElement;
    const height = target.getBoundingClientRect().height;
    const previous = heights.get(target);
    if (previous !== undefined && current.contains(target) && !done) {
      const before = box.getAnimations().length ? box.getBoundingClientRect().height : previous;
      resize(box, before, height);
    }
    if (current.contains(target)) heights.set(target, height);
    else heights.delete(target);
  }
});
document.querySelectorAll('.feedback > *').forEach(element => observer.observe(element));

async function api(path, data = {}, signal) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket, ...data }), signal: signal ?? AbortSignal.timeout(15000)
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || '请求失败，请稍后重试。');
    error.status = response.status;
    error.retryAfter = result.retryAfter;
    error.reopen = result.reopen;
    throw error;
  }
  return result;
}

// Run the request in parallel with the pixel wave. Only the visual transition
// waits for a minimum duration, never the server's authorization.
async function withLoader(message, path, data) {
  const started = performance.now();
  $('#loadingMessage').textContent = message;
  clock.hidden = true;
  slide(loadingPage);
  try {
    const result = await api(path, data);
    if (result.ok) clearInterval(timer);
    return result;
  } finally {
    const left = (path === 'session' ? 440 : 640) - (performance.now() - started);
    if (!done && left > 0 && !motion.matches) await new Promise(resolve => setTimeout(resolve, left));
  }
}

function drawCheckmark() {
  const icon = $('#result svg');
  const rows = [
    '.........##',
    '........###',
    '.......###.',
    '.#....###..',
    '###..###...',
    '.######....',
    '..####.....',
    '...##......'
  ];
  // Sweep left to right, staggering the individual tiles within each column.
  for (let x = 0; x < rows[0].length; x++) {
    for (let y = 0; y < rows.length; y++) {
      if (rows[y][x] !== '#') continue;
      const pixel = document.createElementNS(icon.namespaceURI, 'rect');
      pixel.setAttribute('x', x);
      pixel.setAttribute('y', y);
      pixel.setAttribute('width', 1);
      pixel.setAttribute('height', 1);
      pixel.style.animationDelay = (190 + icon.childElementCount * 20) + 'ms';
      icon.append(pixel);
    }
  }
}

function finish(title, message, success = false) {
  if (done) return;
  done = true;
  clearInterval(timer);
  observer.disconnect();
  clock.hidden = true;
  const result = $('#result');
  if (success) drawCheckmark();
  result.classList.toggle('success', success);
  $('#result h1').textContent = title;
  $('#result p').textContent = message;
  slide(result);
  widget?.destroy();
  form.reset();
  passwordReminder.reset();
  result.focus({ preventScroll: true });
}

async function start() {
  if (!/^[\w-]{43}$/.test(ticket)) {
    finish('请从游戏中打开', '进入服务器后，点击聊天栏里的登录链接。输入 /nauth 可以重新显示链接。');
    return;
  }
  const started = Date.now();
  const { player, action, remaining, remembered, days, captchaMode, retryAfter = 0 } = await withLoader('正在连接游戏服务器…', 'session');
  const clickMode = captchaMode === 'click';
  const bind = action === 'bind';
  const changing = action === 'change_password';
  const resetting = action === 'reset_password';
  const retryChange = '请在游戏中重新输入 /nauth changepassword。';
  const end = started + remaining;
  const next = form.querySelector('button[type=submit]');
  let retryAt = Date.now() + retryAfter * 1000;
  function updateCooldown() {
    const seconds = Math.ceil((retryAt - Date.now()) / 1000);
    if (seconds > 0) {
      next.disabled = true;
      $('#error').textContent = '密码错误次数过多，请在 ' + seconds + ' 秒后重试。';
    } else if (next.disabled) {
      next.disabled = false;
      $('#error').textContent = '';
    }
  }
  const updateClock = () => {
    updateCooldown();
    const secs = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    clock.textContent = Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
    if (!secs) finish('验证已超时', changing ? retryChange : '请重新连接游戏服务器，获取新的登录链接。');
  };
  $('#credentials h1').textContent = bind ? '设置密码' : '密码登录';
  $('#message').textContent = bind ? '首次进入服务器，请为 ' + player + ' 设置密码。' : '请输入 ' + player + ' 的密码。';
  if (changing || resetting) {
    document.title = resetting ? '重置密码' : '修改密码';
    $('#credentials h1').textContent = document.title;
    $('#message').textContent = resetting
      ? '请输入管理员给你的重置码，为 ' + player + ' 设置新密码。'
      : '正在为 ' + player + ' 修改登录密码。';
    $('label[for=password]').textContent = resetting ? '一次性重置码' : '旧密码';
    $('#password').placeholder = resetting ? '输入或粘贴重置码' : '请输入当前密码';
    if (resetting) $('#password').autocomplete = 'one-time-code';
    $('#changeRow').hidden = false;
    $('#replacement').disabled = false;
    $('#replacement').required = true;
    $('label[for=confirm]').textContent = '确认新密码';
    $('#confirm').placeholder = '再输入一次新密码';
    $('#credentials .remember').hidden = changing;
    $('#changeNote').hidden = !changing;
    $('footer').textContent = resetting ? '请勿分享重置码或在游戏聊天栏中输入密码' : '请勿在游戏聊天栏中输入密码或分享改密链接';
  } else if (bind) {
    $('#password').autocomplete = 'new-password';
    $('#password').minLength = 10;
    $('#password').placeholder = '至少 10 位';
  }
  if (bind || changing || resetting) {
    $('#confirmRow').hidden = false;
    $('#confirm').required = true;
  }
  for (const hint of document.querySelectorAll('.remember span')) {
    hint.textContent = '在这台设备上记住我 ' + days + ' 天';
  }
  $('#verifyMessage').textContent = bind
    ? '通过后会自动注册并登录。'
    : '通过后会自动以 ' + player + ' 的身份进入游戏。';
  if (changing) $('#verifyMessage').textContent = '完成验证后将核对旧密码并保存新密码。';
  if (resetting) $('#verifyMessage').textContent = '完成验证后将核对重置码，保存新密码并登录。';
  if (clickMode) $('#verifyHeading').textContent = '点击立即验证';
  let useDevice = action === 'login' && remembered;
  let submitting = false;
  let reminder;

  function showCredentials(message = '') {
    if (useDevice) $('#remember').checked = $('#deviceRemember input').checked;
    useDevice = false;
    widget.reset();
    $('#error').textContent = message;
    updateCooldown();
    slide(form);
    $('#password').focus({ preventScroll: true });
  }

  function showVerification() {
    $('#device b').textContent = player;
    $('#deviceRemember').hidden = !useDevice;
    back.textContent = useDevice ? '使用密码登录' : '返回修改';
    $('#verifyError').textContent = '';
    slide(verification);
    $('#verifyHeading').focus({ preventScroll: true });
  }

  // Only the image challenge can start automatically. The click widget records its own activation.
  function startVerification() {
    showVerification();
    if (!clickMode) void widget.verify().catch(() => {}); // Errors are displayed by nCaptcha.
  }

  function showReminder(message = '') {
    $('#reminderPlayer').textContent = player;
    $('#passwordError').textContent = message;
    clock.hidden = false;
    slide(passwordReminder);
    $('#reminderHeading').focus({ preventScroll: true });
  }

  async function completeReminder(choice) {
    if (done || submitting || current !== passwordReminder || !reminder) return;
    const change = choice === 'change';
    const data = { reminder, choice };
    if (change) {
      data.password = $('#newPassword').value;
      if (data.password !== $('#confirmNew').value) {
        $('#passwordError').textContent = '两次输入的新密码不一致。';
        $('#confirmNew').focus();
        return;
      }
    }
    submitting = true;
    try {
      await withLoader(change ? '正在修改密码并登录…' : '正在登录…', 'password', data);
      reminder = null;
      finish(change ? '密码已修改' : '验证成功', player + ' 已获准进入服务器。可以关闭此页，回到游戏了。', true);
    } catch (error) {
      if (done) return;
      if ([401, 403, 410].includes(error.status)) return finish('请重新登录', error.message);
      showReminder(error.status ? error.message : '连接失败，请检查网络后重试。');
    } finally {
      submitting = false;
    }
  }

  passwordReminder.onsubmit = event => {
    event.preventDefault();
    void completeReminder('change');
  };
  $('#skipPassword').onclick = () => void completeReminder('skip');

  // Both operations require a fresh nCaptcha result bound to the current action.
  async function submitVerified(token) {
    if (done || submitting || current !== verification || !token) return;
    submitting = true;
    $('#verifyError').textContent = '';
    try {
      if (changing) {
        await withLoader('正在修改密码…', 'change-password', {
          oldPassword: $('#password').value, newPassword: $('#replacement').value, token
        });
        finish('密码已修改', '所有浏览器的免密登录已撤销。可以关闭此页，回到游戏了。', true);
        return;
      }
      const credentials = resetting
        ? { resetCode: $('#password').value.trim(), newPassword: $('#replacement').value }
        : useDevice ? { useDevice: true } : { password: $('#password').value };
      const remember = $(useDevice ? '#deviceRemember input' : '#remember').checked;
      const result = await withLoader(resetting ? '正在重置密码并登录…' : bind ? '正在注册并登录…' : '正在登录…',
        'login', { ...credentials, token, remember });
      if (done) return;
      if (result.reminder) {
        reminder = result.reminder;
        $('#password').value = '';
        return showReminder();
      }
      finish(resetting ? '密码已重置' : bind ? '注册成功' : '验证成功', player + ' 已获准进入服务器。可以关闭此页，回到游戏了。', true);
    } catch (error) {
      if (done) return;
      if (error.reopen) return finish('请稍后重试', error.message);
      if (error.status === 410) return finish('链接已失效', changing ? retryChange : error.message);
      clock.hidden = false;
      if (error.retryAfter || [400, 401, 409].includes(error.status)) {
        if (error.retryAfter) retryAt = Date.now() + error.retryAfter * 1000;
        if (error.status === 401 || error.retryAfter) $('#password').value = '';
        showCredentials(error.message);
      } else {
        widget.reset();
        showVerification();
        $('#verifyError').textContent = error.status ? error.message : '连接失败，请检查网络后重新验证。';
      }
    } finally {
      submitting = false;
    }
  }

  widget = Captcha.render(captchaBox, {
    form, action, prewarm: clickMode,
    intent: async signal => (await api('intent', {}, signal)).intent,
    onSuccess: submitVerified,
    onError(error) {
      if (error.status === 410 && current === verification)
        finish('链接已失效', changing ? retryChange : error.message);
    },
    onStateChange(state) {
      if (state === 'loading') $('#verifyError').textContent = '';
    }
  });
  back.onclick = () => {
    if (!done && !submitting && current === verification) showCredentials();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (done || submitting || current !== form || next.disabled) return;
    $('#error').textContent = '';
    if (changing && $('#replacement').value === $('#password').value) {
      $('#error').textContent = '新密码不能与旧密码相同。';
      $('#replacement').focus();
      return;
    }
    if (resetting && $('#replacement').value === $('#password').value.trim()) {
      $('#error').textContent = '请勿将重置码用作新密码。';
      $('#replacement').focus();
      return;
    }
    if ((bind || changing || resetting) && $('#confirm').value !== $(bind ? '#password' : '#replacement').value) {
      $('#error').textContent = '两次输入的密码不一致。';
      $('#confirm').focus();
      return;
    }
    startVerification();
  };
  if (useDevice) startVerification();
  else slide(form);
  clock.hidden = false;
  timer = setInterval(updateClock, 1000);
  updateClock();
}

start().catch(error => finish('暂时无法验证', error.status ? error.message : '请检查网络，然后在游戏中输入 /nauth 重新打开链接。'));
