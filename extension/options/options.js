/**
 * 设置页：从 chrome.storage.local 读取，改动经后台 setSettings 保存。
 * 每个 AI 服务商保留各自 Key/模型，切换不覆盖另一边配置。
 */
import { DEFAULT_SETTINGS } from '../lib/config.js';
import { setLanguage, t, applyI18n } from '../lib/i18n.js';

const STORAGE_KEY = 'bcm_store';
const $ = (sel) => document.querySelector(sel);

let settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
let saveTimer = null;
let saving = Promise.resolve();

function readStore() {
  return chrome.storage.local.get(STORAGE_KEY).then((data) => data[STORAGE_KEY] || {});
}

/**
 * 保存统一走后台 setSettings 消息（后台内存态是唯一数据源）。
 * 若在本页直接写 chrome.storage，会被后台随后的整包 save 用旧 settings 覆盖，导致参数保存不住。
 */
function saveSettings() {
  clearTimeout(saveTimer);
  // 立即复制输入快照，避免已有 debounce 定时器被取消后丢失正在编辑的密钥。
  const patch = {
    aiProvider: settings.aiProvider,
    openrouterKey: settings.openrouterKey, zhipuKey: settings.zhipuKey,
    models: { ...settings.models }, zhipuModels: { ...settings.zhipuModels },
    identity: { ...settings.identity }, language: settings.language,
    summaryLang: settings.summaryLang, aiTimeoutMs: settings.aiTimeoutMs,
  };
  saveTimer = setTimeout(() => {
    // 同一时刻的完整配置串行送后台；旧保存不会反向覆盖新选择。
    const flash = $('#saved-flash');
    saving = saving.catch(() => {}).then(async () => {
      try {
        const result = await chrome.runtime.sendMessage({ type: 'setSettings', patch });
        if (!result?.ok) throw new Error(result?.error || '设置保存失败');
        flash.textContent = t('saved');
        flash.classList.remove('err');
        flash.classList.add('show');
        setTimeout(() => flash.classList.remove('show'), 1200);
      } catch (e) {
        flash.textContent = e.message;
        flash.classList.add('show', 'err');
        setTimeout(() => flash.classList.remove('show', 'err'), 2500);
      }
    });
  }, 500);
}

function bindField(sel, get, set) {
  const el = $(sel);
  el.value = get();
  el.addEventListener('input', () => { set(el.value); saveSettings(); });
  el.addEventListener('change', () => { set(el.value); saveSettings(); });
}

async function init() {
  const store = await readStore();
  settings = {
    ...JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    ...(store.settings || {}),
    models: { ...DEFAULT_SETTINGS.models, ...(store.settings?.models || {}) },
    zhipuModels: { ...DEFAULT_SETTINGS.zhipuModels, ...(store.settings?.zhipuModels || {}) },
    identity: { ...DEFAULT_SETTINGS.identity, ...(store.settings?.identity || {}) },
  };

  setLanguage(settings.language);
  $('#lang-select').value = settings.language;
  applyI18n();

  // 当前服务商独立显示 Key/四模型，切换前先保存当前输入，旧版配置不迁移、不清空。
  const roles = { discover: '#model-discover', classify: '#model-classify', formDetect: '#model-formdetect', commentGen: '#model-commentgen' };
  const modelsFor = (provider) => provider === 'zhipu' ? settings.zhipuModels : settings.models;
  const drawProvider = () => {
    if (!['openrouter', 'zhipu'].includes(settings.aiProvider)) settings.aiProvider = 'openrouter';
    const zhipu = settings.aiProvider === 'zhipu';
    $('#ai-provider').value = settings.aiProvider;
    $('#openrouter-key-row').hidden = zhipu;
    $('#zhipu-key-row').hidden = !zhipu;
    for (const [role, selector] of Object.entries(roles)) $(selector).value = modelsFor(settings.aiProvider)[role] || '';
    $('#test-result').textContent = '';
  };
  bindField('#api-key', () => settings.openrouterKey, (v) => (settings.openrouterKey = v.trim()));
  bindField('#zhipu-key', () => settings.zhipuKey, (v) => (settings.zhipuKey = v.trim()));
  $('#ai-provider').addEventListener('change', (e) => {
    settings.aiProvider = e.target.value;
    drawProvider();
    saveSettings();
  });
  for (const [role, selector] of Object.entries(roles)) {
    $(selector).addEventListener('input', (e) => { modelsFor(settings.aiProvider)[role] = e.target.value.trim(); saveSettings(); });
  }
  drawProvider();
  $('#btn-test').addEventListener('click', async () => {
    const provider = settings.aiProvider;
    const key = (provider === 'zhipu' ? settings.zhipuKey : settings.openrouterKey).trim();
    const out = $('#test-result');
    if (!key) { out.textContent = t('testFail'); out.className = 'hint err'; return; }
    out.textContent = '...';
    out.className = 'hint';
    try {
      const res = await chrome.runtime.sendMessage({ type: 'testKey', key, provider, model: modelsFor(provider).classify });
      if (settings.aiProvider !== provider) return; // 测试期间切换服务商，不显示上一家的结果
      if (res && res.ok) {
        const extra = res.limit != null ? ` (usage ${res.usage ?? '-'}/${res.limit})` : res.usage != null ? ` (used $${res.usage})` : '';
        out.textContent = t('testOk') + extra;
        out.className = 'hint ok';
      } else {
        out.textContent = `${t('testFail')} ${res?.error || ''}`;
        out.className = 'hint err';
      }
    } catch (e) {
      if (settings.aiProvider !== provider) return;
      out.textContent = `${t('testFail')} ${e.message}`;
      out.className = 'hint err';
    }
  });

  // 发布身份
  bindField('#id-name', () => settings.identity.name, (v) => (settings.identity.name = v));
  bindField('#id-email', () => settings.identity.email, (v) => (settings.identity.email = v));
  bindField('#id-website', () => settings.identity.website, (v) => (settings.identity.website = v.trim()));

  // 语言 / 摘要语言 / AI 超时
  $('#summary-lang').value = settings.summaryLang || 'zh';
  $('#summary-lang').addEventListener('change', (e) => { settings.summaryLang = e.target.value; saveSettings(); });

  // AI 请求超时：界面填秒，存储为毫秒
  const timeoutEl = $('#ai-timeout');
  timeoutEl.value = Math.round((settings.aiTimeoutMs || 20000) / 1000);
  timeoutEl.addEventListener('change', () => {
    settings.aiTimeoutMs = Math.round(Number(timeoutEl.value) || 20) * 1000;
    saveSettings();
  });

  $('#lang-select').addEventListener('change', (e) => {
    settings.language = e.target.value;
    setLanguage(settings.language);
    applyI18n();
    saveSettings(); // setSettings 已包含 language，无需重复发消息
  });
}

init();
