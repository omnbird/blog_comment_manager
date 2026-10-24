/* AI 服务商路由纯逻辑：旧配置保持 OpenRouter，智谱使用独立模型/密钥和官方参数。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, ZHIPU_MODEL } from '../extension/lib/config.js';
import { AI_PROVIDERS, activeAiProvider, aiHasKey, aiModel, aiRequestBody } from '../extension/lib/ai-provider.js';

test('默认保留 OpenRouter；切到智谱时未填写智谱 Key 则不可使用 AI', () => {
  const s = { ...DEFAULT_SETTINGS, openrouterKey: 'old-key' };
  assert.equal(activeAiProvider(s), 'openrouter');
  assert.equal(aiHasKey(s), true);
  assert.equal(aiHasKey({ ...s, aiProvider: 'zhipu' }), false);
  assert.equal(aiHasKey({ ...s, aiProvider: 'zhipu', zhipuKey: 'new-key' }), true);
  assert.equal(activeAiProvider({ ...s, aiProvider: 'unknown' }), 'openrouter');
});

test('两个服务商独立取四个角色的模型，智谱默认官方 glm-5.3-flash', () => {
  const s = { ...DEFAULT_SETTINGS, models: { ...DEFAULT_SETTINGS.models, classify: 'openrouter/model' },
    zhipuModels: { ...DEFAULT_SETTINGS.zhipuModels, classify: 'glm/custom' } };
  assert.equal(aiModel(s, 'classify'), 'openrouter/model');
  assert.equal(aiModel({ ...s, aiProvider: 'zhipu' }, 'classify'), 'glm/custom');
  assert.equal(aiModel({ ...s, aiProvider: 'zhipu' }, 'discover'), ZHIPU_MODEL);
  assert.equal(AI_PROVIDERS.zhipu.chatUrl, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
});

test('请求体区分 OpenRouter reasoning 与智谱 reasoning_effort，JSON 可选', () => {
  const args = ['m', [{ role: 'user', content: 'hello' }], { maxTokens: 256, temperature: 0, json: true, effort: 'low' }];
  const open = aiRequestBody('openrouter', ...args);
  const zhipu = aiRequestBody('zhipu', ...args);
  assert.deepEqual(open.reasoning, { effort: 'low' });
  assert.equal('reasoning_effort' in open, false);
  assert.equal(zhipu.reasoning_effort, 'low');
  assert.equal('reasoning' in zhipu, false);
  assert.deepEqual(zhipu.response_format, { type: 'json_object' });
  assert.equal('response_format' in aiRequestBody('zhipu', ...args.slice(0, 2), { ...args[2], json: false }), false);
});
