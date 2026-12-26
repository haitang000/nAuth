export function captchaOptions(mode = 'click', imagesDir = '') {
  mode = mode.trim().toLowerCase();
  if (mode === 'normal' || mode === 'image') mode = 'strict';
  if (!['click', 'strict', 'puzzle'].includes(mode))
    throw new Error('captcha-mode 应为 click（单击）、strict（图片回正）或 puzzle（滑块拼图），也支持 normal 和 image。');
  return {
    mode,
    challengeRounds: 1,
    requireIntent: true,
    reputationProvider: 'off',
    ...(mode !== 'click' && imagesDir ? { imagesDir, requirePrivateImages: true } : {})
  };
}
