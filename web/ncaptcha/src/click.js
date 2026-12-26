import crypto from 'node:crypto';
import { assessChallengeTrajectory, validSignals } from './signals.js';
import { assessRequestContext, pickRequestHeaders } from './request-assessment.js';

// 保留取 PoW 和提交时较高的网络风险。单次名单命中或少量失败不单独拒绝。
export function clickNetworkRisk(ip, failures) {
  const network = ip.botStatus || ip.risk === 'high' ? 50 : ip.listed || ip.risk === 'medium' ? 20 : 0;
  return network + (failures >= 8 ? 30 : failures >= 3 ? 15 : 0);
}

// 每轮分别计算，避免持久化完整 UA 或在不同轮次间生成稳定标识。
export function clickAgentDigest(prefix, headers) {
  const ua = pickRequestHeaders(headers)?.['user-agent'] ?? '';
  return crypto.createHash('sha256').update(prefix).update(ua).digest('hex');
}

function checkPointer(click, points, hints, reasons) {
  const { target, pointer, elapsedMs } = click;
  if (!target || ![target.x, target.y, target.width, target.height].every(Number.isFinite) ||
    target.width < 1 || target.width > hints.vw + 32 || target.height < 1 || target.height > hints.vh + 32 ||
    !points || points.length > 50 || points[0].t !== 0 || points.at(-1).t > elapsedMs + 1 ||
    points.at(-2).t > 1500 || click.key !== undefined || click.holdMs !== undefined) {
    reasons.push('CLICK_SEQUENCE_INVALID'); return;
  }
  const down = points.at(-2), up = points.at(-1), holdMs = up.t - down.t;
  const slop = pointer === 'mouse' ? 5 : 20;
  for (const { x, y } of [down, up]) {
    if (x < -slop || y < -slop || x > hints.vw + slop || y > hints.vh + slop ||
      x < target.x - slop || x > target.x + target.width + slop ||
      y < target.y - slop || y > target.y + target.height + slop) {
      reasons.push('CLICK_OUTSIDE'); break;
    }
  }
  if (Math.hypot(up.x - down.x, up.y - down.y) > (pointer === 'mouse' ? 16 : 32)) reasons.push('CLICK_DRAG');
  if (holdMs < 15 || holdMs > 10000) reasons.push('CLICK_DURATION');
  // 静止鼠标、直接点按和短距离移动都很常见。只有足够的移动样本才检查机械节律。
  if (points.length > 2) {
    if (pointer !== 'mouse') reasons.push('CLICK_SEQUENCE_INVALID');
    const approach = points.slice(0, -1);
    const motion = assessChallengeTrajectory(approach);
    // 长距离逐步平移相同像素，即使各步间隔有抖动也能识别。忽略静止段。
    const steps = approach.slice(1).map((p, i) => [p.x - approach[i].x, p.y - approach[i].y]).filter(([x, y]) => x || y);
    const uniformSteps = steps.length >= 8 && motion.metrics.pathLength >= 80 &&
      steps.every(([x, y]) => x === steps[0][0] && y === steps[0][1]);
    if (motion.reasons.some(reason => ['TRAJECTORY_MECHANICAL', 'TRAJECTORY_CONSTANT_SPEED'].includes(reason)) ||
      uniformSteps || motion.metrics.repeatedPattern) reasons.push('CLICK_MECHANICAL');
  }
}

// 两次请求分别检查，避免被另一次分数更高但无关的报告覆盖。公开接口不返回具体原因。
export function assessClickBehavior(input, { requestHeaders, frequency, nowMs, previous, networkRisk = 0 } = {}) {
  const { click, trajectory = null, hints, formBehavior } = input ?? {};
  const reasons = [];
  if (!click || typeof click !== 'object' || Array.isArray(click) || !hints || !validSignals(trajectory, formBehavior, hints) ||
    !['mouse', 'touch', 'pen', 'keyboard'].includes(click.pointer) || hints.pointer !== click.pointer ||
    !Number.isFinite(click.elapsedMs) || click.elapsedMs < 0 || click.elapsedMs > 86400000) {
    return { passed: false, reasons: ['CLICK_INVALID'] };
  }
  if (click.trusted !== true || click.visible !== true || click.webdriver !== false) reasons.push('CLICK_UNTRUSTED');
  if (click.pointer === 'keyboard') {
    if (trajectory || click.target !== undefined || !['Enter', ' '].includes(click.key) || click.elapsedMs <= 0 ||
      !Number.isFinite(click.holdMs) || click.holdMs < 0 || click.holdMs > Math.min(10000, click.elapsedMs) ||
      (click.key === 'Enter' && click.holdMs > 1000)) reasons.push('CLICK_KEY_INVALID');
  } else checkPointer(click, trajectory, hints, reasons);

  const request = assessRequestContext(hints, { requestHeaders, frequency, nowMs });
  const reports = previous ? [previous, request] : [request];
  if (reports.some(({ dimensions }) => {
    const headers = dimensions.headers.metrics, browser = dimensions.browser.metrics;
    return !headers.userAgentPresent || headers.automatedAgent || !headers.fetchMetadataConsistent ||
      !(headers.acceptLanguagePresent || headers.fetchMetadataPresent) || !browser.viewportWidth || !browser.viewportHeight;
  })) reasons.push('CLICK_CONTEXT');
  const risk = Math.max(...reports.map(report => report.risk.score)) + networkRisk;
  if (risk >= 50 || reports.some(report => report.dimensions.frequency.metrics.burst)) reasons.push('CLICK_RISK');
  return { passed: !reasons.length, reasons, request };
}

// 对长轨迹按相对位移和时间去重。短点按、键盘操作加入本轮耗时，避免误伤相同落点。
export function clickFingerprint(ip, { click, trajectory }) {
  const samples = trajectory?.map(({ x, y, t }) => [x - trajectory[0].x, y - trajectory[0].y, Math.round(t * 10)]);
  const evidence = samples?.length >= 7 ? samples : [
    Math.round(click.elapsedMs * 10), click.key, click.holdMs, trajectory?.[0].x, trajectory?.[0].y, samples,
  ];
  return crypto.createHash('sha256').update(JSON.stringify([ip, click.pointer, evidence])).digest('hex');
}
