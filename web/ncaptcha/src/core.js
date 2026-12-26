import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { obscurePuzzle, rotatePuzzleToPng } from './image-codec.js';
import { createSliderPuzzle } from './slider-puzzle.js';
import { validPosition } from './puzzle-layout.js';
import { validSignals } from './signals.js';
import { assessChallengeBehavior } from './assessment.js';
import { assessRequestContext } from './request-assessment.js';
import { assessClickBehavior, clickAgentDigest, clickFingerprint, clickNetworkRisk } from './click.js';
import { normalizeIp } from './ip.js';
import { createMemoryStore } from './store.js';
import { CaptchaError, invalid } from './error.js';
import { createAgentLures, botDetected } from './agent-lures.js';
import { createIpReputationChecker, resolveReputationOptions } from './ip-reputation.js';
import { createIntents, sameContext } from './intents.js';
export { createMemoryStore, CaptchaError };

const defaults = Object.freeze({
  enabled: true, mode: 'strict', powBits: 20, tolerance: 10, puzzleTolerance: 4, minSolveMs: 1000,
  minTokenAgeMs: 300, tokenTtlMs: 300000, challengeTtlMs: 300000, powTtlMs: 120000,
  maxChallengesPerIp: 3, challengeRounds: 2, challengeTries: 1, rateLimit: 60, rateWindowMs: 600000,
  challengeRateLimit: 10, sessionChallengeRateLimit: 5, intentTtlMs: 600000, requireIntent: false,
  requirePrivateImages: false, minPrivateImages: 32,
});
const modes = ['strict', 'normal', 'click', 'puzzle'];
const pngUrl = image => `data:image/png;base64,${image.toString('base64')}`;
const solveTtl = (config, mode) => mode === 'click' ? config.powTtlMs : config.challengeTtlMs;
export function angleDiff(a, b) { return ((a - b) % 360 + 540) % 360 - 180; }
function zeroBits(bytes) {
  let n = 0;
  for (const byte of bytes) { if (!byte) n += 8; else { n += Math.clz32(byte) - 24; break; } }
  return n;
}
function hasAgentSignal(input) {
  if (input.agentSignal === undefined) return false;
  if (typeof input.agentSignal !== 'string' || input.agentSignal.length > 64) throw invalid('agentSignal 需为不超过 64 位的字符串');
  return input.agentSignal.length > 0;
}
export function validateContext({ ip, action = 'default' } = {}) {
  if (typeof ip !== 'string' || !isIP(ip)) throw invalid('ip 必须是有效的 IPv4 或 IPv6 地址');
  if (typeof action !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(action)) throw invalid('action 需为 1–64 位字母、数字或 _ . : -');
  return { ip: normalizeIp(ip), action };
}

export function resolveCaptchaOptions(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('配置必须为对象');
  const config = { ...defaults, ...options };
  const ranges = {
    powBits: [0, 28], tolerance: [1, 30], puzzleTolerance: [1, 10], minSolveMs: [0, 600000], minTokenAgeMs: [0, 600000],
    tokenTtlMs: [1, 86400000], challengeTtlMs: [1, 86400000], powTtlMs: [1, 86400000],
    maxChallengesPerIp: [1, 100], challengeRounds: [1, 5], challengeTries: [1, 10], rateLimit: [1, 100000], rateWindowMs: [1, 86400000],
    challengeRateLimit: [1, 100000], sessionChallengeRateLimit: [1, 100000], intentTtlMs: [1, 86400000], minPrivateImages: [1, 100000],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new TypeError(`${key} 必须是 ${min}–${max} 的整数`);
  if (typeof config.enabled !== 'boolean' || !modes.includes(config.mode)) throw new TypeError('enabled 或 mode 配置不正确');
  if (typeof config.requireIntent !== 'boolean' || typeof config.requirePrivateImages !== 'boolean') throw new TypeError('requireIntent/requirePrivateImages 必须为布尔值');
  if (config.minTokenAgeMs >= config.tokenTtlMs || config.minSolveMs >= solveTtl(config, config.mode)) throw new TypeError('最短等待必须小于对应有效期');
  config.ipReputation = resolveReputationOptions(config);
  return config;
}

export function createCaptchaCore(options = {}, loadPictures) {
  const config = resolveCaptchaOptions(options);
  const now = options.now ?? Date.now;
  if (typeof now !== 'function') throw new TypeError('now 必须为函数');
  const namespace = options.namespace ?? crypto.randomBytes(12).toString('hex');
  if (typeof namespace !== 'string' || !namespace || namespace.length > 128) throw new TypeError('namespace 配置不正确');
  const store = options.store ?? createMemoryStore({ now });
  for (const method of ['get', 'set', 'delete', 'update']) if (typeof store[method] !== 'function') throw new TypeError(`存储缺少 ${method} 方法`);
  let pictures, method;
  function setMode(value) {
    ensureOpen();
    if (!modes.includes(value)) throw invalid('mode 只能是 normal、strict、puzzle 或 click');
    const next = value === 'strict' || value === 'normal' ? 'image' : value;
    if (config.minSolveMs >= solveTtl(config, value)) throw invalid('最短等待必须小于对应有效期');
    if (config.enabled && next !== 'click' && !pictures) {
      const pool = loadPictures(config);
      if (!pool.length) throw new Error('未找到可解码的 PNG 题图，请检查 imagesDir');
      pictures = pool;
    }
    method = next;
  }
  let closed = false;
  const ensureOpen = () => { if (closed) throw new CaptchaError('CLOSED', '验证码实例已关闭', 503); };
  try { setMode(config.mode); }
  catch (error) { if (!options.store) void store.close(); throw error; }
  const key = (kind, id) => `${namespace}:${kind}:${id}`;
  const checkIp = createIpReputationChecker(config.ipReputation, { store, key, now });
  const intents = createIntents({ store, key, now, ttlMs: config.intentTtlMs, required: config.requireIntent });
  function baseContext(input) { ensureOpen(); if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid(); return validateContext(input); }
  async function context(input, allowIssued = false) {
    const ctx = baseContext(input), frequency = await throttle(ctx.ip);
    return { ctx: await intents.resolve(input, ctx, { allowIssued }), frequency };
  }
  const same = sameContext;
  const remaining = (ctx, ttlMs) => {
    const value = Math.min(ttlMs, (ctx.intentExpiresAt ?? Infinity) - now());
    if (value <= 0) throw new CaptchaError('INTENT_INVALID', '业务验证凭据已过期，请重新开始', 403);
    return value;
  };
  const agentLures = createAgentLures({ ...config, store, key, now, onDetect: async record => {
    await store.delete(key('pow', record.ticket));
    if (record.challengeId) {
      const removed = await store.update(key('challenge', record.challengeId), challenge =>
        challenge?.agentTicket === record.ticket
          ? { value: { ...challenge, agentDetected: record.source }, ttlMs: challenge.expiresAt - now(), result: true }
          : { value: challenge, ttlMs: challenge ? challenge.expiresAt - now() : 1, result: false });
      if (removed) await release(record.ip, record.challengeId);
    }
    await reputation(record.ip, true);
  } });
  async function reputation(ip, failed = false) {
    return store.update(key('reputation', ip), previous => {
      const list = (previous ?? []).filter(t => now() - t < 600000);
      if (failed) list.push(now());
      return { value: list.length ? list.slice(-40) : undefined, ttlMs: 600000, result: list.length };
    });
  }
  async function throttle(ip) {
    const time = now(), burstWindowMs = Math.min(10000, config.rateWindowMs);
    const { retryAfterMs, frequency } = await store.update(key('rate', ip), previous => {
      const list = (previous ?? []).filter(t => time - t < config.rateWindowMs);
      const wait = list.length >= config.rateLimit ? Math.max(1, list[0] + config.rateWindowMs - time) : 0;
      if (!wait) list.push(time);
      return { value: list, ttlMs: config.rateWindowMs, result: { retryAfterMs: wait, frequency: {
        count: list.length, burstCount: list.filter(t => time - t < burstWindowMs).length,
        windowMs: config.rateWindowMs, burstWindowMs, limit: config.rateLimit,
      } } };
    });
    if (retryAfterMs) throw new CaptchaError('RATE_LIMITED', '验证请求过于频繁，请稍后再试', 429, { retryAfterMs });
    return frequency;
  }
  // 保留本轮最高风险报告；重置浏览器自报字段不能抹去此前观察到的风险。
  const higherRisk = (previous, current) => previous && previous.risk.score > current.risk.score ? previous : current;
  async function mint(ctx, agentTicket, requestAssessment, solvedRounds = 0, verifiedBy = 'image') {
    if (config.enabled) await enforceIp(ctx);
    const ttlMs = remaining(ctx, config.tokenTtlMs);
    if (ttlMs <= config.minTokenAgeMs) throw new CaptchaError('INTENT_INVALID', '业务验证凭据已过期，请重新开始', 403);
    await intents.markIssued(ctx);
    const agent = await agentLures.advance(ctx, agentTicket, ttlMs);
    const token = crypto.randomBytes(32).toString('hex');
    await store.set(key('token', token), { ...ctx, agentTicket, method: config.enabled ? verifiedBy : 'disabled', solvedRounds, ...(requestAssessment ? { requestAssessment } : {}), issuedAt: now(), expiresAt: now() + ttlMs }, ttlMs);
    return { token, expiresInMs: ttlMs, usableAfterMs: config.minTokenAgeMs, ...(agent ? { agent } : {}) };
  }
  async function release(ip, id) {
    await store.update(key('slots', ip), previous => {
      const list = (previous ?? []).filter(slot => slot.id !== id && slot.expiresAt > now());
      return { value: list.length ? list : undefined, ttlMs: config.challengeTtlMs };
    });
  }
  async function enforceIp(ctx) {
    const result = await checkIp(ctx.ip);
    if (result.status === 'ok' && result.provider === 'ipqs' && config.ipReputation.blockScore !== null && result.fraudScore >= config.ipReputation.blockScore) {
      throw new CaptchaError('IP_REPUTATION_BLOCKED', '当前网络风险较高，请更换网络后重试', 403);
    }
    return result;
  }
  async function spendChallengeBudget(ctx) {
    // 每次开始一组新题扣一次预算；取消、失败、过期和更换 action 均不会退还。
    for (const [scope, identity, limit] of [['ip', ctx.ip, config.challengeRateLimit], ...(ctx.sessionHash ? [['session', ctx.sessionHash, config.sessionChallengeRateLimit]] : [])]) {
      const wait = await store.update(key('challenge-rate-' + scope, identity), previous => {
        const times = (previous ?? []).filter(time => now() - time < config.rateWindowMs);
        const retryAfterMs = times.length >= limit ? Math.max(1, times[0] + config.rateWindowMs - now()) : 0;
        if (!retryAfterMs) times.push(now());
        return { value: times, ttlMs: config.rateWindowMs, result: retryAfterMs };
      });
      if (wait) throw new CaptchaError('CHALLENGE_RATE_LIMITED', '验证次数过多，请稍后再试', 429, { retryAfterMs: wait });
    }
  }
  async function verifyClick(ctx, input, proof, frequency) {
    const elapsedMs = now() - proof.issuedAt;
    await spendChallengeBudget(ctx);
    const ipRisk = await enforceIp(ctx);
    const networkRisk = Math.max(proof.networkRisk, clickNetworkRisk(ipRisk, await reputation(ctx.ip)));
    const report = assessClickBehavior(input, { requestHeaders: input.requestHeaders, frequency, nowMs: now(),
      previous: proof.requestAssessment, networkRisk });
    if (report.passed && elapsedMs >= config.minSolveMs && proof.agentDigest === clickAgentDigest(proof.agentTicket, input.requestHeaders)) {
      const fresh = await store.update(key('click', clickFingerprint(ctx.ip, input)), expiresAt => {
        const time = now(), seen = expiresAt > time;
        const expiry = seen ? expiresAt : time + config.rateWindowMs;
        return { value: expiry, ttlMs: expiry - time, result: !seen };
      });
      if (fresh) return mint(ctx, proof.agentTicket, higherRisk(proof.requestAssessment, report.request), 0, 'click');
    }
    await reputation(ctx.ip, true);
    throw new CaptchaError('BEHAVIOR_REJECTED', '未能确认本次点击，请重试', 403);
  }
  async function challenge(ctx, agentTicket, requestAssessment, challengeMethod, solved) {
    const id = crypto.randomBytes(16).toString('hex');
    const round = solved ? (solved.round ?? 1) + 1 : 1;
    const expiresAt = Math.min(now() + config.challengeTtlMs, ctx.intentExpiresAt ?? Infinity, solved?.expiresAt ?? Infinity);
    if (expiresAt - now() <= config.minSolveMs) {
      if (solved) throw new CaptchaError('CHALLENGE_EXPIRED', '图片挑战已过期，请重新验证');
      throw new CaptchaError('INTENT_INVALID', '业务验证凭据即将过期，请重新开始', 403);
    }
    if (!solved) await spendChallengeBudget(ctx);
    const reserved = await store.update(key('slots', ctx.ip), previous => {
      const list = (previous ?? []).filter(slot => slot.expiresAt > now());
      const allowed = list.length < config.maxChallengesPerIp;
      if (allowed) list.push({ id, expiresAt });
      return { value: list, ttlMs: config.challengeTtlMs, result: allowed };
    });
    if (!reserved) throw new CaptchaError('CHALLENGE_LIMIT', '未解挑战数量已达上限，请取消旧挑战或稍后重试', 429);
    try {
      const earlier = solved?.pictureIndex;
      const skipEarlier = pictures.length > 1 && Number.isInteger(earlier) && earlier >= 0 && earlier < pictures.length;
      let pictureIndex = crypto.randomInt(pictures.length - Number(skipEarlier));
      if (skipEarlier && pictureIndex >= earlier) pictureIndex++;
      const picture = obscurePuzzle(pictures[pictureIndex]);
      const puzzle = challengeMethod === 'puzzle' ? createSliderPuzzle(picture) : null;
      const answer = puzzle?.answer ?? crypto.randomInt(360);
      const image = puzzle?.image ?? rotatePuzzleToPng(picture, answer);
      const createdAt = now(), ttlMs = expiresAt - createdAt;
      if (ttlMs <= config.minSolveMs) throw new CaptchaError('CHALLENGE_EXPIRED', '图片挑战已过期，请重新验证');
      await store.set(key('challenge', id), { ...ctx, agentTicket, requestAssessment, method: challengeMethod, round, pictureIndex, answer, createdAt, expiresAt, tries: config.challengeTries }, ttlMs);
      const agent = await agentLures.advance(ctx, agentTicket, ttlMs, id);
      const expiresInMs = expiresAt - now();
      if (expiresInMs <= 0) throw new CaptchaError('CHALLENGE_EXPIRED', '图片挑战已过期，请重新验证');
      return { challenge: { id, image: pngUrl(image), expiresInMs, round, rounds: config.challengeRounds,
        ...(puzzle ? { mode: 'puzzle', piece: pngUrl(puzzle.piece), pieceY: puzzle.pieceY } : {}), ...(agent ? { agent } : {}) } };
    } catch (err) { await store.delete(key('challenge', id)); await release(ctx.ip, id); throw err; }
  }
  return {
    async createIntent(input) {
      const ctx = baseContext(input);
      await throttle(ctx.ip);
      return intents.issue(input, ctx);
    },
    async checkIpReputation(input) {
      const ctx = baseContext(input); await throttle(ctx.ip);
      return checkIp(ctx.ip);
    },
    async createPow(input) {
      const { ctx, frequency } = await context(input);
      if (!config.enabled) return { prefix: '', bits: 0, expiresInMs: config.powTtlMs };
      if (!validSignals(null, null, input.hints)) throw invalid('浏览器提示格式不正确');
      const requestAssessment = assessRequestContext(input.hints, { requestHeaders: input.requestHeaders, frequency, nowMs: now() });
      const ipRisk = await enforceIp(ctx);
      const failures = await reputation(ctx.ip);
      const riskBits = ipRisk.listed === true ? 2 : ipRisk.risk === 'high' ? 4 : ipRisk.risk === 'medium' ? 2 : 0;
      const bits = Math.min(28, config.powBits + riskBits + requestAssessment.risk.powBits + (failures >= 20 ? 4 : failures >= 8 ? 3 : failures >= 3 ? 2 : 0));
      const prefix = crypto.randomBytes(16).toString('hex');
      const ttlMs = remaining(ctx, config.powTtlMs);
      if (method === 'click' && ttlMs <= config.minSolveMs) throw new CaptchaError('INTENT_INVALID', '业务验证凭据即将过期，请重新开始', 403);
      const agent = await agentLures.issue(ctx, prefix);
      const issuedAt = now(), click = method === 'click';
      await store.set(key('pow', prefix), { ...ctx, bits, requestAssessment, agentTicket: prefix, method,
        ...(click ? { issuedAt, networkRisk: clickNetworkRisk(ipRisk, failures), agentDigest: clickAgentDigest(prefix, input.requestHeaders) } : {}),
        expiresAt: issuedAt + ttlMs }, ttlMs);
      return { prefix, bits, expiresInMs: ttlMs, agent, ...(click ? { mode: 'click', minSolveMs: config.minSolveMs } : {}) };
    },
    async reportAgent(input) {
      const { ctx } = await context(input, true);
      const record = await agentLures.mark(ctx, input.ticket, input.source, { token: input.token });
      throw botDetected(record.source);
    },
    async verifyBehavior(input) {
      const { ctx, frequency } = await context(input);
      const agentDetected = hasAgentSignal(input);
      if (!config.enabled && !agentDetected) return mint(ctx);
      if (!config.enabled) { await reputation(ctx.ip, true); throw botDetected(); }
      const { pow, trajectory = null, formBehavior = null, hints = null } = input;
      if (!pow || typeof pow.prefix !== 'string' || !/^[a-f0-9]{32}$/.test(pow.prefix) || typeof pow.nonce !== 'string' || !/^\d{1,32}$/.test(pow.nonce)) throw invalid('PoW 数据格式不正确');
      // 先校验绑定：IP、用途或会话不符只拒绝本次请求，不销毁原上下文的 PoW。
      const accepted = await store.update(key('pow', pow.prefix), record => {
        if (!record) return { result: null };
        if (!same(record, ctx) || (record.method ?? 'image') !== method) return { value: record, ttlMs: record.expiresAt - now(), result: null };
        if (zeroBits(crypto.createHash('sha256').update(pow.prefix + pow.nonce).digest()) < record.bits) return { result: null };
        return { result: record };
      });
      if (!accepted) {
        const source = await agentLures.source(ctx, pow.prefix);
        if (source) throw botDetected(source);
        await reputation(ctx.ip, true); throw new CaptchaError('POW_INVALID', '计算凭证无效或已过期，请重新验证');
      }
      // 先消费已绑定的 PoW；去掉蜜罐字段也不能重放本轮凭证。
      if (agentDetected) { await reputation(ctx.ip, true); throw botDetected(); }
      if (accepted.method === 'click') return verifyClick(ctx, input, accepted, frequency);
      if (!validSignals(trajectory, formBehavior, hints)) { await reputation(ctx.ip, true); throw invalid(); }
      await enforceIp(ctx);
      // normal 仍是 strict 的兼容别名，请求体不能选择免图片验证。
      const requestAssessment = assessRequestContext(hints, { requestHeaders: input.requestHeaders, frequency, nowMs: now() });
      return challenge(ctx, accepted.agentTicket, higherRisk(accepted.requestAssessment, requestAssessment), accepted.method ?? 'image');
    },
    async solveChallenge(input) {
      const { ctx, frequency } = await context(input);
      if (method === 'click') throw invalid('当前模式不支持图片挑战');
      const challengeMethod = method, puzzle = challengeMethod === 'puzzle';
      const agentDetected = hasAgentSignal(input);
      const { id, angle, position, pointer = 'mouse', trajectory = null, hints = null, keyboard = null } = input;
      const validAnswer = puzzle ? angle === undefined && validPosition(position)
        : position === undefined && Number.isFinite(angle) && Math.abs(angle) <= 360000;
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || !validAnswer || !['mouse', 'touch', 'pen', 'keyboard'].includes(pointer)) throw invalid();
      if (!agentDetected && !validSignals(trajectory, null, hints)) { await reputation(ctx.ip, true); throw invalid(); }
      const result = await store.update(key('challenge', id), record => {
        if (!record || record.expiresAt <= now()) return { result: { code: 'CHALLENGE_EXPIRED' } };
        // 绑定不符只拒绝本次请求：保留挑战、剩余次数与 IP 名额，避免他人借此销毁有效挑战。
        if (!same(record, ctx) || (record.method ?? 'image') !== challengeMethod) return { value: record, ttlMs: record.expiresAt - now(), result: { code: 'BINDING_MISMATCH' } };
        if (record.agentDetected) return { value: record, ttlMs: record.expiresAt - now(), result: { code: 'BOT_DETECTED', source: record.agentDetected } };
        if (agentDetected) return { result: { code: 'BOT_DETECTED', releaseIp: record.ip } };
        if (now() - record.createdAt < config.minSolveMs) return { value: record, ttlMs: record.expiresAt - now(), result: { code: 'TOO_FAST', retryAfterMs: config.minSolveMs - (now() - record.createdAt) } };
        const elapsedMs = now() - record.createdAt;
        const assessment = assessChallengeBehavior({ angle, position, pointer, trajectory, hints, keyboard }, { elapsedMs, requestHeaders: input.requestHeaders, frequency, nowMs: now() });
        const behaviorPasses = assessment.passed;
        record.requestAssessment = higherRisk(record.requestAssessment, { risk: assessment.risk,
          dimensions: Object.fromEntries(['browser', 'timezone', 'headers', 'frequency', 'language'].map(name => [name, assessment.dimensions[name]])) });
        const matches = puzzle ? Math.abs(position - record.answer) <= config.puzzleTolerance
          : Math.abs(angleDiff(angle, -record.answer)) <= config.tolerance;
        if (behaviorPasses && matches) return { result: { solved: record, releaseIp: record.ip } };
        record.tries--;
        const incorrect = puzzle ? 'POSITION_INCORRECT' : 'ANGLE_INCORRECT';
        const code = !record.tries ? 'CHALLENGE_EXHAUSTED' : behaviorPasses ? incorrect : 'BEHAVIOR_REJECTED';
        return { value: record.tries ? record : undefined, ttlMs: record.expiresAt - now(), result: { code, triesRemaining: record.tries, releaseIp: record.tries ? undefined : record.ip } };
      });
      if (result.releaseIp) await release(result.releaseIp, id);
      if (!result.solved) {
        // 正常松手可能早于最低等待时间；保留限流，但不把等待重试记作验证失败。
        if (result.code !== 'TOO_FAST' && !result.source) await reputation(ctx.ip, true);
        if (result.code === 'BOT_DETECTED') throw botDetected(result.source);
        const message = { POSITION_INCORRECT: '拼图未对齐，请重试', ANGLE_INCORRECT: '方向还未回正，请微调后重试', BEHAVIOR_REJECTED: '操作轨迹异常，请重新拖动完成验证', TOO_FAST: '请稍等再提交' }[result.code] ?? '挑战无效或已过期，请重新验证';
        throw new CaptchaError(result.code, message, 400, { triesRemaining: result.triesRemaining, retryAfterMs: result.retryAfterMs });
      }
      const solved = result.solved, solvedRounds = solved.round ?? 1;
      const verifiedBy = solved.method ?? 'image';
      if (solvedRounds < config.challengeRounds) return challenge(ctx, solved.agentTicket, solved.requestAssessment, verifiedBy, solved);
      return mint(ctx, solved.agentTicket, solved.requestAssessment, solvedRounds, verifiedBy);
    },
    async cancelChallenge(input) {
      const { ctx } = await context(input);
      if (typeof input.id !== 'string' || !/^[a-f0-9]{32}$/.test(input.id)) throw invalid();
      const removed = await store.update(key('challenge', input.id), record => same(record ?? {}, ctx)
        ? { result: true } : { value: record, ttlMs: record ? record.expiresAt - now() : 1, result: false });
      if (removed) await release(ctx.ip, input.id);
      return removed;
    },
    async consumeToken(input) {
      const ctx = intents.expected(input, baseContext(input));
      if (typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token)) return false;
      if (await agentLures.consumeCanary(ctx, input.token)) return false;
      const result = await store.update(key('token', input.token), record => {
        if (!record) return { result: false };
        // A mismatched IP/action must not invalidate a token bound to another context.
        if (!same(record, ctx)) return { value: record, ttlMs: record.expiresAt - now(), result: false };
        if (config.enabled && ((record.method ?? 'image') !== method ||
          (method !== 'click' && (record.solvedRounds ?? 1) < config.challengeRounds))) return { result: false };
        if (now() - record.issuedAt < config.minTokenAgeMs) return { value: record, ttlMs: record.expiresAt - now(), result: false };
        return { result: record };
      });
      return !!result && await agentLures.allowed(ctx, result.agentTicket) && await intents.consume(result, ctx);
    },
    setMode,
    async close() { if (closed) return; closed = true; if (!options.store) await store.close(); },
  };
}
