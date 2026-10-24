/**
 * AI 服务商配置：端点、模型和密钥归属统一在此选择，后续接入 DeepSeek 等只需增加适配器。
 * 不将密钥/请求正文放入快照或日志。
 */
import { DEFAULT_SETTINGS } from './config.js';

export const AI_PROVIDERS = Object.freeze({
  openrouter: { chatUrl: 'https://openrouter.ai/api/v1/chat/completions', testUrl: 'https://openrouter.ai/api/v1/key', keyField: 'openrouterKey', modelsField: 'models' },
  zhipu: { chatUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', keyField: 'zhipuKey', modelsField: 'zhipuModels' },
});

export function activeAiProvider(settings = DEFAULT_SETTINGS) {
  return AI_PROVIDERS[settings.aiProvider] ? settings.aiProvider : 'openrouter';
}

export function aiHasKey(settings = DEFAULT_SETTINGS) {
  const p = AI_PROVIDERS[activeAiProvider(settings)];
  return !!String(settings[p.keyField] || '').trim();
}

export function aiModel(settings, role) {
  const provider = activeAiProvider(settings);
  const key = AI_PROVIDERS[provider].modelsField;
  const defaults = DEFAULT_SETTINGS[key];
  const models = settings[key] || {};
  return models[role] || models.classify || defaults[role] || defaults.classify;
}

export function aiRequestBody(provider, model, messages, { maxTokens, temperature, json, effort }) {
  const body = { model, messages, max_tokens: maxTokens, temperature };
  if (json) body.response_format = { type: 'json_object' };
  if (provider === 'zhipu') body.reasoning_effort = effort;
  else body.reasoning = { effort };
  return body;
}
