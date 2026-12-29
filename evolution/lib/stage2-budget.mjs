// stage2 输出预算：qwen-token-plan-cn / deepseek-v4.1-flash 的上下文较大，旧版 12000/16000
// 上限在长技能 patch 上反复 finish_reason=length 截断；2026-12-29 实测该端点接受
// max_tokens=32000，因此放宽并集中在这里，供 test/stage2-budget.mjs 回归。
export const STAGE2_CREATE_MAX_TOKENS = 24000;
export const STAGE2_PATCH_MIN_TOKENS = 8000;
export const STAGE2_PATCH_MAX_TOKENS = 32000;
export const STAGE2_TIMEOUT_MS = 180000;
export const STAGE2_TOTAL_MS = 480000;

// 中文/JSON 转义实测约 1 字符≈2 token；旧公式只给 2x+2000 仍在 9530/12000/16000 截断。
// 这里给 4x+4000 的余量；create 固定 24000。
export function stage2MaxTokens(mode, oldTextLength = 0) {
  if (mode === 'create') return STAGE2_CREATE_MAX_TOKENS;
  const n = Number(oldTextLength);
  const len = Number.isFinite(n) && n > 0 ? n : 0;
  return Math.min(STAGE2_PATCH_MAX_TOKENS, Math.max(STAGE2_PATCH_MIN_TOKENS, Math.ceil(len * 4 + 4000)));
}
