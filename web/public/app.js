'use strict';
const $ = selector => document.querySelector(selector);
const ticket = location.hash.slice(1);
history.replaceState(null, '', '/');
// Opening another game link in the same tab may change only its fragment.
window.addEventListener('hashchange', () => {
  if (/^#[\w-]{43}$/.test(location.hash)) location.reload();
});
const form = $('#credentials');
const passwordReminder = $('#passwordReminder');
const captchaBox = $('#captcha');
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
    error.rayId = result.rayId;
    error.status = response.status;
    error.retryAfter = result.retryAfter;
    error.reopen = result.reopen;
    throw error;
  }
  return result;
}

const trace = $('#trace'), reference = $('#trace code'), copy = $('#trace button');
let traceVersion = 0;
function clearTrace() {
  traceVersion++;
  trace.hidden = true;
  reference.textContent = '';
  copy.textContent = '复制';
}
async function showTrace(error) {
  clearTrace();
  const version = traceVersion;
  let rayId = error.rayId;
  // A local failure has no server response. Report only a category, never input values or browser messages.
  if (!rayId && !error.status && /^[\w-]{43}$/.test(ticket)) {
    try {
      const code = typeof error.code === 'string' ? error.code : 'NETWORK_ERROR';
      ({ rayId } = await api('client-error', { code }, AbortSignal.timeout(3000)));
    } catch { return; }
  }
  if (version !== traceVersion || !/^[a-f0-9]{16}$/.test(rayId)) return;
  reference.textContent = rayId;
  trace.hidden = false;
}
copy.onclick = async () => {
  const version = traceVersion;
  try {
    await navigator.clipboard.writeText(reference.textContent);
    if (version === traceVersion) copy.textContent = '已复制';
  } catch {
    if (version !== traceVersion) return;
    window.getSelection()?.selectAllChildren(reference);
    copy.textContent = '请手动复制';
  }
};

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

function finish(title, message, success = false, error) {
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
  if (error) void showTrace(error);
  else clearTrace();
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
  const next = $('#submit');
  const fields = form.querySelector('fieldset');
  let useDevice = action === 'login' && remembered;
  let retryAt = Date.now() + retryAfter * 1000;
  function updateCooldown() {
    const seconds = Math.ceil((retryAt - Date.now()) / 1000);
    if (!useDevice && seconds > 0) {
      next.disabled = true;
      $('#error').textContent = '密码错误次数过多，请在 ' + seconds + ' 秒后重试。';
    } else if (next.disabled) {
      next.disabled = false;
      $('#error').textContent = '';
      clearTrace();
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
  $('.remember span').textContent = '在这台设备上记住我 ' + days + ' 天';
  const label = bind ? '注册并登录' : changing ? '保存新密码' : resetting ? '重置并登录' : '登录';
  next.firstChild.textContent = label;
  if (useDevice) {
    $('#credentials h1').textContent = '欢迎回来';
    $('#message').hidden = true;
    $('#device b').textContent = player;
    $('#device').hidden = false;
    fields.disabled = fields.hidden = true;
    next.firstChild.textContent = '确认登录';
  }
  let submitting = false;
  let reminder;

  function switchToPassword() {
    useDevice = false;
    $('#credentials h1').textContent = '密码登录';
    $('#message').hidden = false;
    $('#device').hidden = true;
    fields.disabled = fields.hidden = false;
    next.firstChild.textContent = label;
    updateCooldown();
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
    clearTrace();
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
      if ([401, 403, 410].includes(error.status)) return finish('请重新登录', error.message, false, error);
      void showTrace(error);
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

  // Only the widget's success callback can start a login or password change.
  async function submitVerified(token) {
    if (done || submitting || current !== form || !token) return;
    if (!validCredentials()) {
      widget.reset();
      return;
    }
    submitting = true;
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
      const remember = $('#remember').checked;
      const result = await withLoader(resetting ? '正在重置密码并登录…' : bind ? '正在注册并登录…' : '正在登录…',
        'login', { ...credentials, token, remember });
      if (done) return;
      if (result.reminder) {
        reminder = result.reminder;
        widget.destroy();
        widget = null;
        $('#password').value = '';
        return showReminder();
      }
      finish(resetting ? '密码已重置' : bind ? '注册成功' : '验证成功', player + ' 已获准进入服务器。可以关闭此页，回到游戏了。', true);
    } catch (error) {
      if (done) return;
      if (error.reopen) return finish('请稍后重试', error.message, false, error);
      if (error.status === 410) return finish('链接已失效', changing ? retryChange : error.message, false, error);
      clock.hidden = false;
      widget.reset();
      if (error.retryAfter) retryAt = Date.now() + error.retryAfter * 1000;
      if (error.status === 401 || error.retryAfter) {
        if (useDevice) switchToPassword();
        $('#password').value = '';
      }
      $('#error').textContent = error.status ? error.message : '连接失败，请检查网络后重试。';
      void showTrace(error);
      updateCooldown();
      slide(form);
      (useDevice ? next : $('#password')).focus({ preventScroll: true });
    } finally {
      submitting = false;
    }
  }

  function validCredentials() {
    if (done || submitting || current !== form || next.disabled) return false;
    clearTrace();
    $('#error').textContent = '';
    if (!form.reportValidity()) return false;
    if (changing && $('#replacement').value === $('#password').value) {
      $('#error').textContent = '新密码不能与旧密码相同。';
      $('#replacement').focus();
      return false;
    }
    if (resetting && $('#replacement').value === $('#password').value.trim()) {
      $('#error').textContent = '请勿将重置码用作新密码。';
      $('#replacement').focus();
      return false;
    }
    if ((bind || changing || resetting) && $('#confirm').value !== $(bind ? '#password' : '#replacement').value) {
      $('#error').textContent = '两次输入的密码不一致。';
      $('#confirm').focus();
      return false;
    }
    return true;
  }

  $('#switch').onclick = () => {
    if (done || submitting || current !== form || !useDevice) return;
    const before = form.getBoundingClientRect().height;
    clearTrace();
    widget.reset();
    $('#error').textContent = '';
    switchToPassword();
    resize(form.parentElement, before, form.getBoundingClientRect().height);
    $('#password').focus({ preventScroll: true });
  };
  // Run custom checks before nCaptcha sees the button event. Never fall back to a native form POST/GET.
  form.onsubmit = event => event.preventDefault();
  next.addEventListener('click', event => {
    if (!validCredentials()) event.preventDefault();
  });
  form.addEventListener('keydown', event => {
    if (!clickMode || event.key !== 'Enter' || event.isComposing || event.target.type !== 'password') return;
    // An implicit click from a password field lacks the button's keyboard activation record.
    event.preventDefault();
    if (validCredentials()) next.focus();
  });
  widget = Captcha.render(captchaBox, {
    form, action, trigger: next, prewarm: false,
    intent: async signal => (await api('intent', {}, signal)).intent,
    onSuccess: submitVerified,
    onError(error) {
      if (done || current !== form) return;
      if (error.status === 410) return finish('链接已失效', changing ? retryChange : error.message, false, error);
      void showTrace(error);
    }
  });
  slide(form);
  clock.hidden = false;
  timer = setInterval(updateClock, 1000);
  updateClock();
}

start().catch(error => finish('暂时无法验证', error.status ? error.message : '请检查网络，然后在游戏中输入 /nauth 重新打开链接。', false, error));
