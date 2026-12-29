// stage2 输出预算回归：旧 12000/16000 上限曾让补审在 finish_reason=length 上反复失败。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stage2MaxTokens, STAGE2_CREATE_MAX_TOKENS, STAGE2_PATCH_MIN_TOKENS, STAGE2_PATCH_MAX_TOKENS, STAGE2_TIMEOUT_MS, STAGE2_TOTAL_MS } from '../evolution/lib/stage2-budget.mjs';

test('stage2 预算：create 固定 24000，足够长内容', () => {
  assert.equal(STAGE2_CREATE_MAX_TOKENS, 24000);
  assert.equal(stage2MaxTokens('create', 0), 24000);
  assert.equal(stage2MaxTokens('create', 99999), 24000);
});

test('stage2 预算：patch 对 9530/12000/16000 三个旧档都给出更大余量', () => {
  assert.equal(stage2MaxTokens('patch', 3765), 19060); // 旧公式 => 9530
  assert.equal(stage2MaxTokens('patch', 5000), 24000); // 旧公式 => 12000
  assert.equal(stage2MaxTokens('patch', 10000), STAGE2_PATCH_MAX_TOKENS); // 旧公式封顶 16000
  assert.ok(stage2MaxTokens('patch', 3765) > 9530);
  assert.ok(stage2MaxTokens('patch', 5000) > 12000);
  assert.ok(stage2MaxTokens('patch', 10000) > 16000);
  assert.equal(stage2MaxTokens('patch', 0), STAGE2_PATCH_MIN_TOKENS);
  assert.equal(stage2MaxTokens('patch', -5), STAGE2_PATCH_MIN_TOKENS);
});

test('stage2 超时：单次 180s、总预算 480s，不再 120s/240s', () => {
  assert.equal(STAGE2_TIMEOUT_MS, 180000);
  assert.equal(STAGE2_TOTAL_MS, 480000);
});
