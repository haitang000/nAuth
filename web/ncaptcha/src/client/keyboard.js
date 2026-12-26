import { maxPosition } from '../puzzle-layout.js';

const keys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Enter']);

export function isSliderKey(key) { return keys.has(key); }

// 客户端与服务端使用同一组键盘步长，避免浏览器原生 PageUp/Down 行为差异。
export function keyboardValue(value, key, control, puzzle) {
  const max = puzzle ? maxPosition : 359;
  if (key === 'Home') return 0;
  if (key === 'End') return max;
  const rotateStage = !puzzle && control === 'stage';
  const step = rotateStage ? 15 : 1;
  const delta = ['ArrowLeft', 'ArrowDown'].includes(key) ? -step : ['ArrowRight', 'ArrowUp'].includes(key) ? step : key === 'PageUp' ? 10 * step : key === 'PageDown' ? -10 * step : 0;
  const next = value + delta;
  return rotateStage ? ((next % 360) + 360) % 360 : Math.max(0, Math.min(max, next));
}
