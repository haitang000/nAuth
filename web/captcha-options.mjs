export function captchaOptions(mode = 'click', imagesDir = '') {
  mode = mode.trim().toLowerCase();
  if (mode === 'normal' || mode === 'image') mode = 'strict';
  if (mode !== 'click' && mode !== 'strict')
    throw new Error('captcha-mode 应为 click（单击）或 strict（图片回正），也支持 normal 和 image。');
  return {
    mode,
    challengeRounds: 1,
    requireIntent: true,
    reputationProvider: 'off',
    ...(mode === 'strict' && imagesDir ? { imagesDir, requirePrivateImages: true } : {})
  };
}
