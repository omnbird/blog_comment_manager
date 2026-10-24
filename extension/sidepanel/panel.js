/**
 * 侧边栏：五 Tab（首页/资源/发布/发现/记录）+ 页脚。
 * 「发布」Tab 是发布主操作台：顶部「当前任务」配置（可从模板选择/存为模板/删除模板），
 * 步骤按钮、字段展示与复制、定位同行网站、Submit/Skip、「换一个」——全部作用于浏览器
 * 当前激活的标签页；AI 步骤的运行结果来自 snapshot.publish（后台 publishRuntime 的投影），
 * 面板按 publish.resourceUrl 与当前激活标签页 URL 是否一致决定字段区与 Submit/Skip 是否生效。
 * 与 background 通过 sendMessage(RPC) + stateChanged 广播推送交互；「定位同行网站」例外——
 * 它是只读视觉辅助，由面板直接注入当前标签页主框架执行（不经后台，避免 SW 回收丢响应卡死按钮）。
 */
import { setLanguage, t, applyI18n } from '../lib/i18n.js';
import { toCSV, parseDelimited, mapResourceRows, fmtTime, samePageUrl } from '../lib/util.js';
import { idbGetAll } from '../lib/idb.js';
import { LIMITS } from '../lib/config.js';
import { homeNextAction, missingPublishSteps, publishAction } from '../lib/workflow.js';
import { sequenceResumeAction } from '../lib/sequence.js';
import { projectId } from '../lib/projects.js';

let snap = null;

// 资源库筛选状态
const filters = { type: 'all', status: null };
// 资源库列表：点击「资源库」Tab 时从 IndexedDB analysis 表加载（不经快照内存态）
let libraryRows = null;
let seedRows = [];
let lastSeedCount = -1;
let chosenSeed = ''; // 手动选中的候选域名：避免无关快照把输入框重置为上轮域名
// 资源库分组折叠状态（面板会话内存，按同行域名记忆）
const collapsedGroups = new Set();
// 当前激活标签页 URL（助手页的默认操作对象；仅 http/https 可注入）
let activeTabUrl = '';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function toast(text, level = '') {
  const el = $('#toast');
  el.textContent = text;
  el.className = level;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2200);
}

async function act(msg, okMsg) {
  try {
    const res = await send(msg);
    if (res && res.snapshot) applySnapshot(res.snapshot);
    if (res && res.ok === false && res.error) return toast(res.error, 'error');
    if (okMsg) toast(okMsg, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
}

function applySnapshot(s) {
  snap = s;
  if (s.settings?.language) {
    setLanguage(s.settings.language);
    $('#lang-select').value = s.settings.language;
    applyI18n();
  }
  render();
}

// ================= 渲染 =================

function render() {
  if (!snap) return;
  renderHome();
  renderCollect();
  renderLogs();
  renderLibrary();
  renderAssistant();
}

/* ---- 首页：只展示用户下一步，不复制后台状态机 ---- */
function renderHome() {
  const resources = snap.resources || [];
  $('#home-resources').textContent = resources.length;
  $('#home-published').textContent = resources.filter((r) => r.published).length;
  $('#home-seeds').textContent = snap.collect?.seeds || 0;
  $('#home-next').textContent = t('homeNext' + ({ import: 'Import', task: 'Task', key: 'Key', publish: 'Publish' }[homeNextAction(snap)]));
}

/* ---- 发现 ---- */
function renderSeedList() {
  $('#seed-list').innerHTML = seedRows.map((s) =>
    `<div><button class="btn btn-ghost btn-sm" data-seed="${esc(s.domain)}" title="${t('seedSelect')}">${esc(s.domain)}</button> <small>${esc(s.fromUrl || '')}</small></div>`).join('');
}

async function loadSeeds() {
  try {
    const res = await send({ type: 'getSeeds' });
    if (res?.ok) { seedRows = res.seeds || []; renderSeedList(); }
  } catch { /* 收集工作不受列表读取失败影响 */ }
}

function renderCollect() {
  const c = snap.collect;
  const running = c.status === 'running';
  const stopping = c.status === 'stopping';
  const transitioning = c.status === 'idle' && !!c.snowball?.enabled;
  const busy = running || stopping || transitioning;
  const mode = c.mode || 'collect';
  const collectRunning = busy && mode === 'collect';
  const analyzeRunning = busy && mode === 'analyze';
  const seedRunning = busy && mode === 'seeds';

  if (busy || !chosenSeed) $('#collect-domain').value = c.targetDomain || $('#collect-domain').value;
  if (busy && c.targetDomain === chosenSeed) chosenSeed = '';
  $('#collect-provider').value = c.provider || 'semrush';
  $('#collect-provider').disabled = busy;
  $('#collect-domain').disabled = busy;

  // 翻页间隔（秒）：仅在非聚焦时回填，避免打断输入
  const dMin = $('#page-delay-min');
  const dMax = $('#page-delay-max');
  const s = snap.settings || {};
  dMin.disabled = busy;
  dMax.disabled = busy;
  if (document.activeElement !== dMin) dMin.value = Math.round((s.pageDelayMinMs ?? 3000) / 1000);
  if (document.activeElement !== dMax) dMax.value = Math.round((s.pageDelayMaxMs ?? 9000) / 1000);

  // 页面 AS 下限筛选：仅在非聚焦时回填，收集运行中锁定
  const asEl = $('#min-ascore');
  asEl.disabled = busy;
  if (document.activeElement !== asEl) asEl.value = s.minAscore ?? 25;

  const btn = $('#btn-collect');
  btn.textContent = collectRunning ? t('stopCollect') : t('startCollect');
  btn.classList.toggle('btn-danger', collectRunning);
  btn.classList.toggle('btn-primary', !collectRunning);
  btn.disabled = stopping || analyzeRunning || seedRunning;

  const abtn = $('#btn-analyze');
  abtn.textContent = analyzeRunning ? t('stopAnalysis') : t('startAnalysis');
  abtn.disabled = stopping || collectRunning || seedRunning || (!c.queued && !analyzeRunning);
  $('#snowball-enabled').disabled = busy;
  $('#snowball-depth').disabled = busy;
  const scanBtn = $('#btn-scan-seeds');
  scanBtn.disabled = stopping || (busy && !seedRunning);
  scanBtn.textContent = t(seedRunning ? 'stopSeedScan' : 'scanSeeds');

  const phaseKey = transitioning ? 'snowballTransition' : (busy ? (c.phase || 'phaseAnalyzing') : '');
  $('#collect-phase').textContent = busy
    ? t(phaseKey)
    : (c.status === 'idle' && ['collectDone', 'analysisDone', 'seedScanDone', 'collectFailed'].includes(c.phase)
      ? t(c.phase) : t('statusIdle'));
  $('#collect-dot').classList.toggle('idle', !busy);

  $('#st-discovered').textContent = c.discovered;
  $('#st-analyzed').textContent = c.analyzed;
  $('#st-matched').textContent = c.matched;
  $('#st-queued').textContent = c.queued;

  const seedEl = $('#collect-seeds');
  if (c.seeds > 0) {
    seedEl.hidden = false;
    seedEl.textContent = `❄ ${c.seeds} ${t('seedHint')}`;
  } else {
    seedEl.hidden = true;
  }
  if (c.seeds !== lastSeedCount) {
    lastSeedCount = c.seeds;
    void loadSeeds();
  }
}

/* ---- 日志 ---- */
function renderLogs() {
  const list = $('#log-list');
  const logs = snap.logs || [];
  // 日志开关状态回填（默认开）
  $('#log-enabled').checked = (snap.settings?.logEnabled) !== false;
  $('#logs-empty').style.display = logs.length ? 'none' : '';
  list.innerHTML = logs.map((l) => {
    const url = l.url ? `<div class="url">${esc(l.url.length > 60 ? l.url.slice(0, 60) + '…' : l.url)}</div>` : '';
    return `
      <div class="log-item ${l.level}">
        <span class="t">${fmtTime(l.t)}</span>
        <span class="src">${t('src_' + l.src)}</span>
        <span class="msg">${esc(l.msg)}${url}</span>
      </div>`;
  }).join('');
}

/* ---- 资源库 ---- */
// 点击「资源库」Tab 时：读 IndexedDB analysis 表（命中结论 ready/captcha，验证码资源也算命中）
async function loadLibrary() {
  try {
    const res = await send({ type: 'getLibraryResources' });
    if (res && res.ok === false) return toast(res.error, 'error');
    if (res && res.resources) {
      libraryRows = res.resources;
      renderLibrary();
    }
  } catch (e) {
    toast(e.message, 'error');
  }
}

function filteredResources() {
  let rs = libraryRows || [];
  const disabled = new Set(rs.filter((r) => r.enabled === false).map((r) => r.url));
  if (filters.type !== 'all') rs = rs.filter((r) => r.type === filters.type);
  if (filters.status === 'disabled') rs = rs.filter((r) => disabled.has(r.url));
  else if (filters.status === 'published') rs = rs.filter((r) => r.published && !disabled.has(r.url));
  else if (filters.status) rs = rs.filter((r) => r.status === filters.status && !disabled.has(r.url));
  const query = $('#res-search').value.trim().toLowerCase();
  if (query) rs = rs.filter((r) => `${r.url} ${r.targetDomain || ''}`.toLowerCase().includes(query));
  return rs;
}

function renderLibrary() {
  document.querySelectorAll('#type-chips .chip').forEach((ch) => ch.classList.toggle('active', ch.dataset.type === filters.type));
  document.querySelectorAll('#status-chips .chip').forEach((ch) => ch.classList.toggle('active', ch.dataset.status === filters.status));

  const rs = filteredResources();
  $('#res-count').textContent = t('countLine', { n: rs.length });

  // 总开关：作用于全部资源（非当前筛选子集）；全启用=勾选，部分启用=半选
  const all = libraryRows || [];
  const allBox = $('#res-toggle-all');
  allBox.disabled = all.length === 0;
  allBox.checked = all.length > 0 && all.every((r) => r.enabled !== false);
  allBox.indeterminate = !allBox.checked && all.some((r) => r.enabled !== false);

  const list = $('#res-list');
  $('#res-empty').style.display = rs.length ? 'none' : '';
  // 最多渲染 200 条，避免面板卡顿
  const view = rs.slice(0, 200);
  // 按目标域名分组（组间按域名字典序排列）
  const groups = new Map();
  for (const r of view) {
    const key = r.targetDomain || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const sortedGroups = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  list.innerHTML = sortedGroups.map(([td, rows]) => {
    const folded = collapsedGroups.has(td);
    return `
      <div class="res-group-head">
        <button class="g-fold" data-gfold="${esc(td)}" title="${t(folded ? 'resExpand' : 'resCollapse')}">${folded ? '▸' : '▾'}</button>
        <span class="g-domain">${esc(td || '—')}</span>
        <span class="g-count">${rows.length}</span>
      </div>
      ${folded ? '' : rows.map((r) => {
        const fav = `<img class="fav" src="${chrome.runtime.getURL('/_favicon/?pageUrl=' + encodeURIComponent(r.url) + '&clientId=bcm')}" onerror="this.style.display='none'">`;
        const disabled = libraryRows.some((x) => x.url === r.url && x.enabled === false);
        return `
      <article class="res-item${disabled ? ' disabled' : ''}">
        <div class="res-head">
          ${fav}
          <span class="badge type">${t(r.type === 'profile' ? 'type_profile' : 'type_blog_comment')}</span>
          <span class="badge ${disabled ? 'st-disabled' : r.published ? 'st-published' : 'st-' + r.status}">${t(disabled ? 'resDisabled' : r.published ? 'st_published' : 'st_' + r.status)}</span>
          ${disabled && r.published ? `<span class="badge st-published">${t('st_published')}</span>` : ''}
        </div>
        <div class="res-url" title="${esc(r.url)}">${esc(r.url)}</div>
        <div class="res-actions">
          <button class="res-publish" data-ract="publish" data-url="${esc(r.url)}" ${disabled ? 'disabled' : ''} title="${t(disabled ? 'resDisabledAction' : 'resPublish')}">${t('resPublishShort')}</button>
          <button class="btn btn-outline btn-sm" data-ract="open" data-url="${esc(r.url)}" title="${t('resOpen')}">${t('resPreview')}</button>
          <button class="res-toggle ${disabled ? 'is-off' : ''}" data-ract="toggle" data-url="${esc(r.url)}" aria-pressed="${!disabled}" title="${t(disabled ? 'resEnableUrl' : 'resDisableUrl')}">${t(disabled ? 'resEnableUrl' : 'resDisableUrl')}</button>
          <button class="icon-btn danger" data-ract="delete" data-url="${esc(r.url)}" data-td="${esc(r.targetDomain)}" title="${t('resDelete')}">🗑</button>
        </div>
      </article>`;
      }).join('')}`;
  }).join('');
}

/* ---- 助手（发布主操作台：操作对象 = 当前激活标签页）---- */
let asstLastReview = false; // 上次是否处于待确认阶段：进入 awaiting_review 自动切到助手 Tab 时去重
let asstStepBusy = null;    // 正在等待回包的步骤名（本地防重入；后台另有 stepBusy 并发去重）
let asstWatchdog = 0;       // 步骤按钮看门狗计时器
let asstTemplates = [];     // 模板缓存（IndexedDB templates 表）
let activeProjectId = '';   // 项目 ID；空字符串表示新项目草稿（与模板无关）
let projectDraft = null;    // 尚未保存的当前编辑内容，切换项目先确认
let projectSaving = false;
let asstTaskCollapsed = true;  // 「当前任务」详情折叠状态（默认收起，模板选择行不受影响）
let asstTaskTouched = false;   // 用户手动折叠过则不再自动展开
let asstNoteKey = '';          // 已同步进备注输入框的「上次发布」标识（url+时间）：换了新发布记录时把输入框重置为该记录的备注/默认值
let asstLocateUrl = '';        // 已回填过同行域名的资源 url：切换绑定资源时把域名输入框重置为会话 refDomain
let batchRun = null;           // 仅在面板打开时存活：每条准备后必须等人工核对或跳过
let batchDecisionBusy = false; // 防止重复点击人工记账/跳过
let batchStarting = false;     // 拉队列期间防重复启动
let batchRecovering = false;   // 恢复/跳过期间禁止并发导航
let prepareBusy = false;       // 当前单条的一键准备，不包含 Submit
let prepareCancel = false;
let prepareProgress = '';      // 仅界面文案；重开侧栏用 publishRuntime 字段恢复步骤
let publishMode = 'single';    // 单条与连续准备互斥；连续状态只在侧栏文档存活
let invalidBusy = false;       // 停用资源写入中，防止快照重绘后按钮误恢复可点

/** 批量准备只在侧栏文档存活，不自动 Submit；关闭侧栏即停。 */
function renderBatch() {
  const b = batchRun;
  $('#batch-start').disabled = !!b || batchStarting || !!prepareBusy || !!projectDraft;
  $('#batch-controls').hidden = !b;
  $('#batch-stop').disabled = !b || batchDecisionBusy || batchRecovering;
  $('#batch-resume').hidden = !b?.error;
  $('#batch-resume').disabled = !b?.error || batchRecovering || batchDecisionBusy;
  $('#batch-skip').disabled = !b || batchDecisionBusy || batchRecovering || (!b.waiting && !b.error);
  const progress = $('#batch-progress');
  progress.hidden = !b;
  if (b) progress.textContent = t('batchProgress', {
    n: b.index + 1, total: b.queue.length,
    status: b.error ? t('batchPaused', { reason: b.error }) : t(b.waiting ? 'batchWaiting' : 'batchPreparing'),
  });
}

function stopBatch() {
  batchRun = null;
  renderAssistant();
}

function stopBatchToProjects() {
  if (batchDecisionBusy || batchRecovering) return; // 导航/记账仍在回包时不允许停止后误切项目
  stopBatch(); // 后续步骤不再调度；已发请求可能完成，当前网页保留
  $('#main').scrollTop = 0; // 项目列表在发布页顶部，避免停在长列表底部看不到入口
}

/** 工作方式切换只影响侧栏入口；运行中的连续准备不可切换，以免丢失人工审核状态。 */
function setPublishMode(mode) {
  if (batchRun || batchStarting || prepareBusy || !['single', 'sequence'].includes(mode)) return;
  publishMode = mode;
  if (activeProjectId) void send({ type: 'setProjectMode', id: activeProjectId, mode })
    .catch((e) => toast(e.message, 'error'));
  renderAssistant();
}

async function prepareBatchItem(b) {
  if (batchRun !== b) return;
  if (b.index >= b.queue.length) {
    const count = b.queue.length;
    stopBatch();
    toast(t('batchDone', { n: count }), 'success');
    return;
  }
  b.waiting = false;
  b.error = '';
  renderAssistant();
  const item = b.queue[b.index];
  try {
    const checkTab = async (requireUrl = false) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || tab.id !== b.tabId || (requireUrl && !samePageUrl(tab.url, item.url))
        || currentTaskFromFields().targetUrl !== b.targetUrl) {
        throw new Error(t('batchTabChanged'));
      }
      return tab;
    };
    const current = await checkTab();
    // 首条已由 startBatch 在专用新标签打开；之后才复用该标签导航到下一条。
    if (!samePageUrl(current.url, item.url)) {
      const nav = await withTimeout(send({ type: 'pub:navigate', url: item.url, refDomain: item.targetDomain, expectedTabId: b.tabId }), 15000);
      if (!nav?.ok) throw new Error(nav?.error || '打开资源失败');
    }
    const deadline = Date.now() + LIMITS.navTimeoutMs;
    while (Date.now() < deadline) {
      if (batchRun !== b) return;
      const tab = await checkTab();
      if (samePageUrl(tab.url, item.url) && tab.status === 'complete') break;
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    const tab = await checkTab(true);
    if (tab.status !== 'complete') throw new Error('页面加载超时');
    // 每一步完成后检查批量开关与当前标签页；任一步失败暂停，不自动跳过也不自动提交
    for (const step of ['summarize', 'genComment', 'detectForm', 'fill']) {
      if (batchRun !== b) return;
      await checkTab(true);
      const ms = (Number(snap?.settings?.aiTimeoutMs) || 20000) * 3 + 30000;
      const result = await withTimeout(send({ type: 'pub:step', step, expectedTabId: b.tabId }), ms);
      if (!result?.ok) throw new Error(result?.error || `步骤 ${step} 失败`);
    }
    if (batchRun !== b) return;
    await checkTab(true);
    const state = await send({ type: 'getSnapshot' });
    if (state?.snapshot) applySnapshot(state.snapshot);
    if (state?.snapshot?.publish?.stage !== 'awaiting_review'
      || !samePageUrl(state.snapshot.publish.resourceUrl, item.url)) {
      throw new Error('表单没有进入待确认状态');
    }
    b.waiting = true;
  } catch (e) {
    if (batchRun !== b) return;
    b.error = e.message || '未知错误';
  }
  renderAssistant();
}

async function startBatch() {
  if (batchRun || batchStarting || prepareBusy || publishMode !== 'sequence') return;
  batchStarting = true;
  renderAssistant();
  try {
    const task = currentTaskFromFields();
    if (projectDraft) throw new Error(t('projectSaveFirst'));
    if (!/^https?:\/\//i.test(task.targetUrl)) throw new Error('请先填写并保存「当前任务」的目标地址');
    if (!snap?.settings?.hasKey) throw new Error('请先在设置页配置当前 AI 服务商的 API Key');
    // 提交当前表单字段，避免失焦保存仍在路上；不允许空目标的批量操作
    const saved = await send({ type: 'setAssistantTask', ...task });
    if (!saved?.ok) throw new Error(saved?.error || '任务保存失败');
    const res = await send({ type: 'getBatchQueue' });
    if (!res?.ok) throw new Error(res?.error || '读取资源库失败');
    if (!res.resources?.length) return toast(t('batchEmpty'), 'error');
    // 从任意标签（含插件页面）都能启动：专用新标签由批量流程创建，之后在同一标签逐条导航。
    const first = res.resources[0];
    const opened = await withTimeout(send({ type: 'pub:openResource', url: first.url, refDomain: first.targetDomain }), 15000);
    if (!opened?.ok || !opened.tabId) throw new Error(opened?.error || '打开首条资源失败');
    const b = { queue: res.resources, index: 0, tabId: opened.tabId, targetUrl: task.targetUrl, waiting: false, error: '' };
    batchRun = b;
    activateTab('assistant');
    await refreshActiveTab();
    // 新标签刚创建时 chrome.tabs.query 可能仍返回旧标签；待激活事件到来后再检查，
    // 短暂的激活延迟不算用户切换标签，后续步骤仍会严格校验 tabId/URL。
    const deadline = Date.now() + LIMITS.navTimeoutMs;
    while (batchRun === b && Date.now() < deadline) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active?.id === b.tabId) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (batchRun === b) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active?.id !== b.tabId) throw new Error('新标签未能激活，连续准备已停止');
      void prepareBatchItem(b);
    }
  } catch (e) {
    batchRun = null;
    toast(e.message, 'error');
  } finally {
    batchStarting = false;
    renderAssistant();
  }
}

/** Chrome 切换标签是异步的；只等自己的专用标签激活，绝不误操作其它标签。 */
async function waitBatchTabActive(b) {
  const deadline = Date.now() + 3000;
  while (batchRun === b && Date.now() < deadline) {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active?.id === b.tabId) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(t('batchNoTab'));
}

/** 恢复暂停的一条：先找回专用标签，再由用户明确允许导航回资源页。 */
async function resumeBatchItem() {
  const b = batchRun;
  if (!b?.error || batchRecovering || batchDecisionBusy) return;
  batchRecovering = true;
  renderAssistant();
  try {
    const tab = await chrome.tabs.get(b.tabId).catch(() => null);
    const action = sequenceResumeAction(b, tab);
    if (action === 'activate') {
      if (tab) await chrome.tabs.update(tab.id, { active: true });
      else {
        const item = b.queue[b.index];
        const opened = await send({ type: 'pub:openResource', url: item.url, refDomain: item.targetDomain });
        if (!opened?.ok || !opened.tabId) throw new Error(opened?.error || t('batchNoTab'));
        b.tabId = opened.tabId;
      }
    }
    // 等激活事件完成后再判断：刚切回批量标签时 Chrome 的 query 可能还返回旧标签。
    await waitBatchTabActive(b);
    const current = await chrome.tabs.get(b.tabId);
    if (!samePageUrl(current.url, b.queue[b.index].url)) {
      // 用户已明确点击恢复，此时才重置专用标签；不是自动覆盖当前访问的网页。
      const item = b.queue[b.index];
      const result = await send({ type: 'pub:navigate', url: item.url, refDomain: item.targetDomain, expectedTabId: b.tabId });
      if (!result?.ok) throw new Error(result?.error || t('batchNoTab'));
    }
    if (batchRun === b) {
      b.error = '';
      batchRecovering = false;
      void prepareBatchItem(b);
    }
  } catch (e) {
    b.error = e.message || t('batchNoTab');
  } finally {
    batchRecovering = false;
    renderAssistant();
  }
}

/** 跳过失败条目：用户切走标签或改了页面时先停住，不能把下一条打开到错误网页。 */
async function skipBatchItem() {
  const b = batchRun;
  if (!b || (!b.waiting && !b.error) || batchRecovering || batchDecisionBusy) return;
  batchRecovering = true;
  renderAssistant();
  try {
    const tab = await chrome.tabs.get(b.tabId).catch(() => null);
    if (tab) await chrome.tabs.update(tab.id, { active: true });
    else {
      const next = b.queue[b.index + 1];
      if (!next) {
        const recorded = await withTimeout(send({ type: 'project:skip', targetUrl: b.targetUrl,
          url: b.queue[b.index].url }), 15000);
        if (!recorded?.ok) throw new Error(recorded?.error || t('asstStepNoResp'));
        if (recorded.snapshot) applySnapshot(recorded.snapshot);
        b.index++; batchRecovering = false; void prepareBatchItem(b); return;
      }
      const opened = await send({ type: 'pub:openResource', url: next.url, refDomain: next.targetDomain });
      if (!opened?.ok || !opened.tabId) throw new Error(opened?.error || t('batchNoTab'));
      b.tabId = opened.tabId;
    }
    await waitBatchTabActive(b);
    if (batchRun !== b) return;
    const recorded = await withTimeout(send({ type: 'project:skip', targetUrl: b.targetUrl,
      url: b.queue[b.index].url }), 15000);
    if (!recorded?.ok) throw new Error(recorded?.error || t('asstStepNoResp'));
    if (recorded.snapshot) applySnapshot(recorded.snapshot);
    b.index++;
    b.error = '';
    batchRecovering = false;
    void prepareBatchItem(b);
  } catch (e) {
    b.error = e.message || t('batchNoTab');
  } finally {
    batchRecovering = false;
    renderAssistant();
  }
}

function activateTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  if (name === 'library') loadLibrary();
}

/** 刷新当前激活标签页（助手页的操作对象），随后重渲染助手区 */
async function refreshActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = tab && /^https?:/.test(tab.url || '') ? tab.url : '';
  } catch {
    activeTabUrl = '';
  }
  renderAssistant();
}

function renderAssistant() {
  if (!snap) return;
  const sequence = publishMode === 'sequence' || !!batchRun || batchStarting;
  $('#batch-return-projects').hidden = !batchRun;
  $('#batch-return-projects').disabled = batchDecisionBusy || batchRecovering;
  $('#publish-mode-single').classList.toggle('active', !sequence);
  $('#publish-mode-sequence').classList.toggle('active', sequence);
  $('#publish-mode-single').setAttribute('aria-pressed', String(!sequence));
  $('#publish-mode-sequence').setAttribute('aria-pressed', String(sequence));
  $('#publish-mode-single').disabled = !!batchRun || batchStarting || prepareBusy;
  $('#publish-mode-sequence').disabled = !!batchRun || batchStarting || prepareBusy;
  $('#publish-mode-note').textContent = t(sequence ? 'publishModeSequenceHint' : 'publishModeSingleHint');
  $('#publish-single-resource').hidden = sequence;
  $('#publish-single-prepare').hidden = sequence;
  $('#publish-sequence-prepare').hidden = !sequence;
  const pub = snap.publish;
  // 后台会话与当前激活标签页一致才算绑定：字段区及跳过仅对绑定页面生效；确认可在结果页操作
  const bound = !!(pub && activeTabUrl && pub.resourceUrl === activeTabUrl);
  const stage = bound ? pub.stage : null;

  // 「当前任务」字段回填：仅在非聚焦时覆盖，避免打断输入
  const at = snap.assistantTask || {};
  const project = (snap.projects || []).find((p) => p.id === activeProjectId);
  const locked = !!batchRun || batchStarting || !!prepareBusy || batchRecovering || batchDecisionBusy || projectSaving;
  $('#project-running-hint').hidden = !batchRun;
  $('#project-new').disabled = locked;
  $('#project-save').disabled = locked;
  $('#project-save').textContent = t(project ? 'projectUpdate' : 'projectSave');
  $('#project-active').textContent = t(project ? 'projectActive' : 'projectDraft', { name: project?.name || '' });
  $('#project-progress').textContent = projectDraft
    ? t('projectUnsaved') : project
      ? t('projectProgress', { done: project.confirmed, skipped: project.skipped, remaining: project.remaining })
      : at.targetUrl ? t('projectNotSaved') : '';
  $('#project-list').innerHTML = (snap.projects || []).length ? snap.projects.map((p) => `
    <div class="project-row${p.id === activeProjectId ? ' selected' : ''}">
      <div class="project-info"><strong title="${esc(p.name)}">${esc(p.name)}</strong>
        <small title="${esc(p.targetUrl)}">${esc(p.targetUrl)}</small>
        <small>${t('projectCardProgress', { done: p.confirmed, skipped: p.skipped, remaining: p.remaining })}</small></div>
      <button type="button" class="btn btn-outline btn-sm" data-project="${esc(p.id)}" ${locked ? 'disabled' : ''}>${t('projectLoad')}</button>
    </div>`).join('') : `<p class="step-hint">${t('projectEmpty')}</p>`;
  const fillIfIdle = (sel, val) => {
    const el = $(sel);
    if (document.activeElement !== el && el.value !== (val || '')) el.value = val || '';
  };
  fillIfIdle('#at-name', projectDraft ? projectDraft.name : at.name);
  fillIfIdle('#at-url', projectDraft ? projectDraft.targetUrl : at.targetUrl);
  fillIfIdle('#at-intro', projectDraft ? projectDraft.siteIntro : at.siteIntro);
  fillIfIdle('#at-keyword', projectDraft ? projectDraft.mainKeyword : at.mainKeyword);
  $('#at-url').readOnly = !!project;
  $('#at-url').title = project ? t('projectTargetLocked') : '';
  for (const sel of ['#at-name', '#at-url', '#at-intro', '#at-keyword', '#asst-tpl', '#asst-tpl-save', '#asst-tpl-del']) {
    $(sel).disabled = locked;
  }

  // 「当前任务」详情折叠：未配置任务时强制展开引导填写；收起时标题行显示任务名摘要
  if (!asstTaskTouched && !at.name && !at.targetUrl) asstTaskCollapsed = false;
  $('#asst-task-body').hidden = asstTaskCollapsed;
  const toggleBtn = $('#asst-task-toggle');
  toggleBtn.textContent = asstTaskCollapsed ? '▸' : '▾';
  toggleBtn.title = t(asstTaskCollapsed ? 'asstExpand' : 'asstCollapse');
  const taskNameEl = $('#asst-task-name');
  taskNameEl.hidden = !asstTaskCollapsed;
  taskNameEl.textContent = projectDraft ? (projectDraft.name || t('projectDraftName')) : (at.name || at.targetUrl || '');
  taskNameEl.title = projectDraft ? projectDraft.targetUrl : (at.targetUrl || '');

  // 当前资源 = 当前激活标签页
  $('#asst-url').textContent = activeTabUrl || t('asstNoPage');
  $('#asst-url').title = activeTabUrl;
  const action = publishAction(snap, activeTabUrl);
  const primary = $('#asst-primary');
  const primaryLabels = { task: 'publishNeedTask', key: 'publishNeedKey',
    resource: 'publishNeedResource', review: 'publishReviewReady', prepare: 'publishPrepare' };
  primary.textContent = prepareBusy ? t('publishStopPrepare') : projectDraft ? t('projectSaveFirst')
    : action === 'prepare' && prepareProgress ? t('publishContinue') : t(primaryLabels[action]);
  primary.disabled = !!batchRun || batchStarting || batchDecisionBusy || (prepareCancel && prepareBusy)
    || (action === 'review' && !prepareBusy);
  $('#asst-primary-hint').textContent = prepareProgress || (action === 'prepare' && !(snap.resources || []).some((r) => samePageUrl(r.url, activeTabUrl))
    ? t('publishNotInLibrary') : '');
  // 「定位同行网站」右侧输入框：绑定资源切换时回填会话 refDomain（用户可在框内改域名再定位）
  if (bound && pub.resourceUrl !== asstLocateUrl) {
    asstLocateUrl = pub.resourceUrl;
    $('#asst-locate-domain').value = pub.refDomain || '';
  }
  // 未绑定（刚点立即发布/换一个，还没跑任何步骤）也预填：导航时后台已记下该资源来自哪个同行
  const pr = snap.pendingRef || {};
  if (!bound && pr.url && activeTabUrl && samePageUrl(pr.url, activeTabUrl) && pr.url !== asstLocateUrl) {
    asstLocateUrl = pr.url;
    $('#asst-locate-domain').value = pr.domain || '';
  }

  // 状态行：优先绑定会话的 uiStatus（key 走 i18n，text 直显），无则给默认引导
  let status = '';
  if (bound && pub.uiStatus) status = pub.uiStatus.key ? t(pub.uiStatus.key) : (pub.uiStatus.text || '');
  if (!status) status = !activeTabUrl
    ? (sequence ? t('publishSequenceIdle') : t('asstNoPage'))
    : stage === 'awaiting_review' ? t('asstReady')
      : sequence && !batchRun ? t('publishSequenceIdle') : t('asstManual');
  $('#asst-status').textContent = status;
  $('#asst-dot').classList.toggle('idle', stage !== 'awaiting_review');

  // 步骤按钮：激活标签页是可注入网页即可点、可反复触发；
  // 「自动填写表单」需评论已生成（绑定会话的 manual.comment）；本地 busy 中的步骤临时置灰防重入
  document.querySelectorAll('.asst-step').forEach((b) => {
    const step = b.dataset.step;
    const needComment = step === 'fill' && !(bound && (pub.manual || {}).comment);
    b.title = needComment ? t('asstStepNeedComment') : '';
    b.disabled = !activeTabUrl || needComment || !!prepareBusy || asstStepBusy === step || !!batchRun;
  });

  // 字段区：摘要（标题/摘要+文章语言）+ 评论字段（评论/译文/昵称+邮箱），各带复制按钮；
  // 仅绑定会话时展示（切到别的标签页后旧数据不误导）。
  // 文章语言跟在「摘要」标签行右侧、昵称/邮箱并排一行，都是为了省高度
  const m = bound ? (pub.manual || {}) : {};
  const copies = [];
  const fieldHtml = (key, val, side = '') => {
    const i = copies.push(val) - 1;
    return `
    <div class="asst-field">
      <div class="asst-field-label"><span>${t(key)}</span>${side}<button class="asst-copy" title="${t('copy')}" aria-label="${t('copy')}" data-idx="${i}">⧉</button></div>
      <div class="asst-field-val">${esc(val)}</div>
    </div>`;
  };
  const parts = [];
  if (m.sumTitle) parts.push(fieldHtml('fieldTitle', m.sumTitle));
  if (m.summary) {
    const lang = m.artLang ? `<span class="asst-field-side">${t('fieldLang')}: ${esc(m.artLang)}</span>` : '';
    parts.push(fieldHtml('fieldSummary', m.summary, lang));
  } else if (m.artLang) {
    parts.push(fieldHtml('fieldLang', m.artLang));
  }
  if (m.comment) parts.push(fieldHtml('fieldComment', m.comment));
  if (m.translation) parts.push(fieldHtml('fieldTranslation', m.translation));
  const nameEmail = [['fieldName', m.name], ['fieldEmail', m.email]].filter(([, v]) => v);
  if (nameEmail.length) {
    parts.push(`<div class="asst-field-pair">${nameEmail.map(([k, v]) => fieldHtml(k, v)).join('')}</div>`);
  }
  const box = $('#asst-fields');
  box.innerHTML = parts.join('');
  box.querySelectorAll('.asst-copy').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copies[Number(btn.dataset.idx)]);
        const old = btn.textContent;
        btn.textContent = '✓';
        btn.title = t('copied');
        setTimeout(() => { btn.textContent = old; btn.title = t('copy'); }, 1200);
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });

  // 定位同行网站 / 换一个：激活标签页是可注入网页即可用
  $('#asst-locate').disabled = !activeTabUrl;
  $('#asst-next').disabled = !activeTabUrl || !!batchRun || !!prepareBusy;
  renderBatch();
  // 跳过只在绑定待确认时可用；人工记账支持网站提交后的结果页
  const review = stage === 'awaiting_review';
  $('#asst-confirm-published').disabled = batchDecisionBusy || !!prepareBusy || batchStarting
    || (batchRun ? (!batchRun.waiting || !!batchRun.error || batchRecovering) : !activeTabUrl || !projectId(at.targetUrl) || !!projectDraft);
  $('#asst-sequence-unconfirmed').hidden = !batchRun;
  $('#asst-skip').disabled = !review || batchDecisionBusy || !!prepareBusy || (!!batchRun && (!batchRun.waiting || batchRecovering));
  // 资源操作基于当前网页 URL 与资源库状态，不基于旧发布会话；后台写入后仍须重新校验。
  const currentResource = (snap.resources || []).find((r) => r.url === activeTabUrl);
  const invalidBtn = $('#asst-disable');
  invalidBtn.disabled = invalidBusy || !currentResource || currentResource.enabled === false;
  invalidBtn.textContent = t(invalidBusy ? 'asstInvalidSaving' : currentResource?.enabled === false
    ? 'asstInvalidDone' : 'asstMarkInvalid');
  invalidBtn.title = t(!currentResource ? 'asstInvalidNotInLibrary' : currentResource.enabled === false
    ? 'asstInvalidRestoreHint' : 'asstInvalidHint');
  $('#asst-disable-hint').textContent = t(!activeTabUrl ? 'asstNoPage' : !currentResource
    ? 'asstInvalidNotInLibrary' : currentResource.enabled === false ? 'asstInvalidRestoreHint' : 'asstInvalidHelp');
  // 「标注为已发过」：同口径（按当前页面 URL 往 published 表补记录，不要求绑定会话）
  $('#asst-mark-published').disabled = !activeTabUrl || !projectId(at.targetUrl) || !!projectDraft || !!batchRun || batchStarting || !!prepareBusy || batchDecisionBusy;
  // 「将当前资源添加到资源库」：同样只要求激活标签页是可注入网页（同行域名取「定位同行网站」输入框）
  $('#asst-add-resource').disabled = !activeTabUrl;
  // 「备注」输入行：标记上一次已确认的发布（lastPublish），与当前标签页是否绑定无关；
  // 换了一条发布记录时把输入框重置为该记录已存的备注（无则给默认文案），同一条内保留用户输入
  const lp = snap.lastPublish || null;
  const lpKey = lp ? `${lp.url}|${lp.publishedAt || ''}` : '';
  if (lpKey !== asstNoteKey) {
    asstNoteKey = lpKey;
    $('#asst-note').value = lp ? (lp.note || t('asstNoteDefault')) : '';
    $('#asst-note').title = lp ? `${lp.url}\n${lp.publishedAt || ''}` : '';
  }
  $('#asst-note-save').disabled = !lp;
  // 填表完成进入待确认时自动切到助手 Tab（后台无法主动弹面板，缓解「看不到确认界面」）
  if (review && !asstLastReview) {
    const cur = document.querySelector('.tab.active');
    if (cur && cur.dataset.tab !== 'assistant') activateTab('assistant');
  }
  asstLastReview = review;
}

/** 单条一键准备：只执行摘要、表单识别、评论生成、填表；绝不调用 pub:decision。 */
async function prepareCurrent() {
  if (prepareBusy) {
    prepareCancel = true; // 当前 AI 请求可收尾，但后续步骤不会再启动
    $('#asst-primary').disabled = true;
    return;
  }
  const action = publishAction(snap, activeTabUrl);
  if (action === 'task') {
    asstTaskCollapsed = false;
    renderAssistant();
    $('#at-url').focus();
    return;
  }
  if (action === 'key') return chrome.runtime.openOptionsPage();
  if (action === 'resource') return activateTab('library');
  if (action === 'review' || batchRun || batchStarting) return;
  if (asstStepBusy) return toast(t('asstStepNoResp'), 'error');

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab || tab.url !== activeTabUrl) return toast(t('asstNoPage'), 'error');
  const url = tab.url;
  const task = currentTaskFromFields();
  if (projectDraft) return toast(t('projectSaveFirst'), 'error');
  if (!/^https?:\/\//i.test(task.targetUrl)) return toast(t('publishNeedTask'), 'error');
  if (snap?.publish?.resourceUrl === url && snap.publish.stage === 'awaiting_review') return;
  prepareBusy = true;
  prepareCancel = false;
  prepareProgress = '';
  renderAssistant();
  try {
    const saved = await withTimeout(send({ type: 'setAssistantTask', ...task }), 15000);
    if (!saved?.ok) throw new Error(saved?.error || t('asstStepNoResp'));
    if (saved.snapshot) applySnapshot(saved.snapshot);
    const manual = snap?.publish?.resourceUrl === url ? snap.publish.manual : {};
    const steps = missingPublishSteps(manual);
    for (let i = 0; i < steps.length; i++) {
      if (prepareCancel) break;
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active || active.id !== tab.id || active.url !== url || currentTaskFromFields().targetUrl !== task.targetUrl)
        throw new Error(t('asstNoPage'));
      const step = steps[i];
      prepareProgress = t('publishPreparing', { step: t(({ summarize: 'stepSummarize', detectForm: 'stepDetect',
        genComment: 'stepGen', fill: 'stepFill' })[step]), n: i + 1, total: steps.length });
      renderAssistant();
      const timeout = (Number(snap?.settings?.aiTimeoutMs) || 20000) * 3 + 30000;
      const result = await withTimeout(send({ type: 'pub:step', step, expectedTabId: tab.id }), timeout);
      if (!result?.ok) throw new Error(result?.error || t('asstStepNoResp'));
    }
    if (!prepareCancel) {
      const state = await send({ type: 'getSnapshot' });
      if (state?.snapshot) applySnapshot(state.snapshot);
      if (state?.snapshot?.publish?.stage !== 'awaiting_review'
        || state.snapshot.publish.resourceUrl !== url) throw new Error(t('asstStepNoResp'));
      prepareProgress = '';
    }
  } catch (e) {
    prepareProgress = t('publishPrepareError', { reason: e.timeoutFlag ? t('asstStepNoResp') : e.message });
  } finally {
    prepareBusy = false;
    renderAssistant();
  }
}

/** 步骤按钮：发 pub:step；看门狗超时未回包（SW 被回收/请求挂死）提示可再点一次重试 */
async function runStep(step) {
  if (asstStepBusy) return;
  asstStepBusy = step;
  const timeout = (Number(snap?.settings?.aiTimeoutMs) || 20000) * 3 + 30000;
  clearTimeout(asstWatchdog);
  asstWatchdog = setTimeout(() => {
    asstStepBusy = null;
    renderAssistant(); // 先恢复按钮状态，再覆盖状态行（避免被快照渲染抹掉提示）
    $('#asst-status').textContent = t('asstStepNoResp');
  }, timeout);
  renderAssistant();
  let failed = false;
  try {
    const res = await send({ type: 'pub:step', step });
    if (res && res.ok === false) {
      failed = true;
      if (res.error) toast(res.error, 'error');
    }
  } catch {
    failed = true;
  }
  clearTimeout(asstWatchdog);
  asstStepBusy = null;
  renderAssistant();
  if (failed) $('#asst-status').textContent = t('asstStepNoResp');
}

/** 给 Promise 加超时：超时后以带 timeoutFlag 标记的错误 reject（面板直连注入的兜底，防止按钮卡死） */
function withTimeout(p, ms) {
  let timer;
  return Promise.race([
    p,
    new Promise((_, rej) => { timer = setTimeout(() => { const e = new Error('timeout'); e.timeoutFlag = true; rej(e); }, ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** 向标签页主框架注入 publisher（页面内幂等守卫防重复）并调 locateLink 循环标记指向该域名的锚点 */
async function locateInTab(tabId, domain) {
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/publisher.js'] });
  const [r] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: (d) => window.__BCM_PUB__ && window.__BCM_PUB__.locateLink({ domain: d }),
    args: [domain],
  });
  return r && r.result;
}

/** 「定位同行网站」：面板直连注入主框架执行（不经后台）。域名取右侧输入框（可手改），
 *  空则按当前标签页 URL 查 analysis 表取同行域名（与后台 bind 的兜底口径一致）并顺手回填输入框。 */
async function runLocate() {
  const btn = $('#asst-locate');
  const status = $('#asst-status');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = t('asstLocating');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/^https?:/.test(tab.url || '')) { status.textContent = t('asstNoPage'); return; }
    let domain = $('#asst-locate-domain').value.trim();
    if (!domain) {
      try {
        const rows = await idbGetAll('analysis');
        const hit = rows.find((r) => r && samePageUrl(r.url, tab.url));
        domain = (hit && hit.targetDomain) || '';
        if (domain) $('#asst-locate-domain').value = domain;
      } catch { /* 查不到则按未找到目标域名提示 */ }
    }
    if (!domain) { status.textContent = t('asstNoTarget'); return; }
    // 带超时：目标页渲染进程假死时 executeScript 可能永不返回，不能让按钮卡死在「正在定位」
    const res = await withTimeout(locateInTab(tab.id, domain), LIMITS.locateTimeoutMs);
    if (res && res.ok && res.index != null) status.textContent = t('asstLocated', { n: res.index, m: res.total });
    else status.textContent = t('asstNoLink');
  } catch (e) {
    if (e && e.timeoutFlag) status.textContent = t('asstLocateTimeout');
    else toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function decide(decision) {
  if (batchDecisionBusy || batchRecovering) return;
  batchDecisionBusy = true;
  const b = batchRun;
  let advance = false;
  try {
    await refreshActiveTab(); // 先对齐激活标签页 URL，避免面板持有过期绑定状态
    const url = b ? b.queue[b.index]?.url : snap?.publish?.resourceUrl;
    const res = await withTimeout(send({ type: 'pub:decision', decision,
      domain: $('#asst-locate-domain').value.trim(), expectedTabId: b?.tabId }), 15000);
    if (!res?.ok) return toast(res?.error || t('asstStepNoResp'), 'error');
    if (url && decision === 'skip') {
      const recorded = await withTimeout(send({ type: 'project:skip', url,
        targetUrl: b?.targetUrl || currentTaskFromFields().targetUrl }), 15000);
      if (!recorded?.ok) return toast(recorded?.error || t('asstStepNoResp'), 'error');
      if (recorded.snapshot) applySnapshot(recorded.snapshot);
    }
    // 跳过只前进队列，不计入已发历史
    if (b && batchRun === b && b.waiting && decision === 'skip') {
      b.waiting = false;
      b.index++;
      advance = true;
    }
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    batchDecisionBusy = false;
    renderAssistant();
    if (advance && batchRun === b) void prepareBatchItem(b);
  }
}

/** 用户在网页上提交并亲自核对结果后，按准备时的资源 URL/目标地址记账；不触发网页 Submit。 */
async function confirmPublished() {
  if (batchDecisionBusy || prepareBusy || batchStarting || batchRecovering || projectDraft) return;
  const b = batchRun;
  const targetUrl = currentTaskFromFields().targetUrl;
  if (!projectId(targetUrl)) return toast(t('publishNeedTask'), 'error');
  const item = b?.queue[b.index];
  let advance = false;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab || tab.id !== (b?.tabId ?? tab.id) || (b ? !item : !/^https?:/.test(tab.url || '')))
    return toast(t('batchTabChanged'), 'error');
  if (b && (!b.waiting || b.error || !item || currentTaskFromFields().targetUrl !== b.targetUrl))
    return toast(t('batchTabChanged'), 'error');
  // 网页提交可能跳到结果页：连续模式仍固定以原资源 URL 记账，而不是结果页 URL。
  const url = b ? item.url : tab.url;
  if (!confirm(t('asstConfirmVerify'))) return;
  // 用户核对期间可能切换页面或项目；后台再校验 tabId、项目和原资源绑定。
  batchDecisionBusy = true;
  renderAssistant();
  try {
    const res = await withTimeout(send({ type: 'pub:markPublished', domain: $('#asst-locate-domain').value.trim(),
      resourceUrl: url, expectedTabId: tab.id, expectedTargetUrl: b?.targetUrl || targetUrl,
      requirePrepared: !!b }), 15000);
    if (!res?.ok) return toast(res?.error || t('asstStepNoResp'), 'error');
    toast(t('asstConfirmRecorded'), 'success');
    if (b && batchRun === b) {
      b.waiting = false;
      b.index++;
      advance = true;
    }
  } catch (e) { toast(e.message, 'error'); }
  finally {
    batchDecisionBusy = false;
    renderAssistant();
    if (advance && batchRun === b) void prepareBatchItem(b);
  }
}

/** 「标记为无效资源」：analysis 表该 url 记录 enabled=false（数据保留，结果走状态行/日志） */
async function markInvalid() {
  if (invalidBusy || !activeTabUrl || !(snap?.resources || []).some((r) => r.url === activeTabUrl && r.enabled)) return;
  const url = activeTabUrl;
  invalidBusy = true;
  renderAssistant();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.url !== url) throw new Error(t('asstInvalidPageChanged'));
    const res = await withTimeout(send({ type: 'pub:markInvalid', expectedTabId: tab.id, expectedUrl: url }), 15000);
    if (!res?.ok) throw new Error(res?.error || t('asstStepNoResp'));
    if (res.snapshot) applySnapshot(res.snapshot);
    await loadLibrary(); // 资源页即使当前未显示，也立即与 IDB 对齐，不留旧的“可发布”状态。
    toast(t('asstInvalidSuccess', { n: res.updated }), 'success');
  } catch (e) {
    toast(e.message, 'error');
    await loadLibrary(); // 超时/写入失败后以落盘状态为准，不能假装已停用。
  } finally {
    invalidBusy = false;
    renderAssistant();
  }
}

/** 「标注为已发过」：往 published 表补一条记录（同行域名随消息带给后台，取「定位同行网站」输入框） */
async function markAsPublished() {
  const btn = $('#asst-mark-published');
  btn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (batchRun || batchStarting) return toast(t('projectBusy'), 'error');
    if (!tab || !/^https?:/.test(tab.url || '')) return;
    if (!confirm(t('asstConfirmVerify'))) return;
    const res = await send({ type: 'pub:markPublished', domain: $('#asst-locate-domain').value.trim(),
      expectedTabId: tab.id, expectedTargetUrl: currentTaskFromFields().targetUrl });
    if (res && res.ok === false) toast(res.error || t('asstStepNoResp'), 'error');
    else toast(t('asstConfirmRecorded'), 'success');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    renderAssistant();
  }
}

/** 「将当前资源添加到资源库」：同行网站取「定位同行网站」右侧输入框的值，后台补录 analysis 表（ready） */
async function addResource() {
  const btn = $('#asst-add-resource');
  btn.disabled = true;
  try {
    const res = await send({ type: 'pub:addResource', domain: $('#asst-locate-domain').value.trim() });
    if (res && res.ok === false) toast(res.error || t('asstStepNoResp'), 'error');
  } catch (e) {
    toast(e.message, 'error');
  }
  btn.disabled = false;
}

/** 「备注」：给上一次已确认的发布打标记（后台写 lastPublish，并尽力同步 published 表 comment） */
async function saveNote() {
  try {
    const res = await send({ type: 'pub:note', comment: $('#asst-note').value });
    if (res && res.ok === false) toast(res.error || t('asstStepNoResp'), 'error');
    else toast(t('asstNoteSaved'));
  } catch (e) {
    toast(e.message, 'error');
  }
}

/** 「换一个」：当前激活标签页导航到资源库中未发布过的下一条资源 */
async function pickNext() {
  const btn = $('#asst-next');
  btn.disabled = true;
  try {
    const res = await send({ type: 'pickNextResource' });
    if (res && res.ok === false) toast(res.error || t('asstNoMore'), 'error');
  } catch (e) {
    toast(e.message, 'error');
  }
  renderAssistant();
}

/* ---- 助手页「当前任务」与模板 ---- */

function currentTaskFromFields() {
  return {
    name: $('#at-name').value.trim(),
    targetUrl: $('#at-url').value.trim(),
    siteIntro: $('#at-intro').value.trim(),
    mainKeyword: $('#at-keyword').value.trim(),
  };
}

function hasUnsavedProject() {
  if (projectDraft) return Object.values(projectDraft).some(Boolean);
  const task = snap?.assistantTask || {};
  const fields = currentTaskFromFields();
  return ['name', 'targetUrl', 'siteIntro', 'mainKeyword'].some((key) => fields[key] !== (task[key] || ''));
}

function newProject() {
  if (batchRun || batchStarting || prepareBusy || batchDecisionBusy || projectSaving) return toast(t('projectBusy'), 'error');
  if (hasUnsavedProject() && !confirm(t('projectCreateConfirm'))) return;
  activeProjectId = '';
  projectDraft = { name: '', targetUrl: '', siteIntro: '', mainKeyword: '' };
  asstTaskCollapsed = false;
  asstTaskTouched = true;
  renderAssistant();
  $('#at-url').focus();
}

async function loadProject(id) {
  if (batchRun || batchStarting || prepareBusy || batchDecisionBusy || projectSaving) return toast(t('projectBusy'), 'error');
  if (id === activeProjectId && !projectDraft) return;
  if (hasUnsavedProject() && !confirm(t('projectSwitchConfirm'))) return;
  projectSaving = true;
  try {
    const res = await send({ type: 'selectProject', id });
    if (!res?.ok) throw new Error(res?.error || t('projectNotSaved'));
    projectDraft = null;
    activeProjectId = id;
    publishMode = res.snapshot?.projects?.find((p) => p.id === id)?.mode || 'single';
    if (res.snapshot) applySnapshot(res.snapshot);
    await loadLibrary();
  } catch (e) { toast(e.message, 'error'); }
  finally { projectSaving = false; renderAssistant(); }
}

async function saveProject() {
  if (batchRun || batchStarting || prepareBusy || batchDecisionBusy || projectSaving) return toast(t('projectBusy'), 'error');
  const fields = currentTaskFromFields();
  if (!projectId(fields.targetUrl)) return toast(t('publishNeedTask'), 'error');
  projectSaving = true;
  try {
    const type = activeProjectId ? 'updateProject' : 'saveProject';
    const res = await send({ type, ...fields, id: activeProjectId });
    if (!res?.ok) throw new Error(res?.error || t('projectNotSaved'));
    activeProjectId = projectId(fields.targetUrl);
    projectDraft = null;
    publishMode = res.snapshot?.projects?.find((p) => p.id === activeProjectId)?.mode || publishMode;
    if (res.snapshot) applySnapshot(res.snapshot);
    await loadLibrary();
    toast(t('projectSaved'), 'success');
  } catch (e) { toast(e.message, 'error'); }
  finally { projectSaving = false; renderAssistant(); }
}

function fillTplOptions(list, selected) {
  asstTemplates = list || [];
  const sel = $('#asst-tpl');
  sel.innerHTML = `<option value="" data-i18n="tplSelect">${t('tplSelect')}</option>` +
    asstTemplates.map((x) => `<option value="${esc(x.name)}" ${x.name === selected ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  $('#asst-tpl-del').disabled = !sel.value;
}

async function reloadTemplates(selected) {
  try {
    const res = await send({ type: 'getTemplates' });
    if (res && res.templates) fillTplOptions(res.templates, selected);
  } catch { /* 面板打开时后台未必就绪，忽略 */ }
}

// ================= 事件绑定 =================

function bindEvents() {
  // Tab 切换
  $('#tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    activateTab(btn.dataset.tab);
  });
  $('#home-import').addEventListener('click', () => { activateTab('library'); $('#import-file').click(); });
  $('#home-discover').addEventListener('click', () => activateTab('collect'));
  $('#home-library').addEventListener('click', () => activateTab('library'));
  $('#home-publish').addEventListener('click', () => activateTab('assistant'));
  $('#discover-import').addEventListener('click', () => { activateTab('library'); $('#import-file').click(); });
  $('#library-import-primary').addEventListener('click', () => $('#import-file').click());
  $('#publish-open-library').addEventListener('click', () => activateTab('library'));
  $('#publish-mode-single').addEventListener('click', () => setPublishMode('single'));
  $('#publish-mode-sequence').addEventListener('click', () => setPublishMode('sequence'));
  $('#asst-primary').addEventListener('click', prepareCurrent);
  $('#project-new').addEventListener('click', newProject);
  $('#project-list').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-project]');
    if (button) void loadProject(button.dataset.project);
  });
  $('#project-save').addEventListener('click', saveProject);

  // 收集
  $('#btn-collect').addEventListener('click', async () => {
    const mode = snap && snap.collect ? (snap.collect.mode || 'collect') : 'collect';
    const collectRunning = snap && snap.collect && (snap.collect.status === 'running'
      || (snap.collect.status === 'idle' && snap.collect.snowball?.enabled)) && mode === 'collect';
    const stopping = snap && snap.collect && snap.collect.status === 'stopping';
    if (collectRunning || (stopping && mode === 'collect')) {
      await act({ type: 'stopCollect' });
    } else {
      const domain = $('#collect-domain').value.trim();
      if (!domain) return toast(t('targetDomain') + '?', 'error');
      await act({ type: 'startCollect', domain, provider: $('#collect-provider').value,
        snowball: $('#snowball-enabled').checked, maxDepth: Number($('#snowball-depth').value) });
    }
  });

  // 分析（对已收集的数据集逐条访问 + 规则判定）
  $('#btn-analyze').addEventListener('click', async () => {
    const c = snap && snap.collect;
    const analyzeRunning = c && (c.status === 'running' || (c.status === 'idle' && c.snowball?.enabled))
      && (c.mode || 'collect') === 'analyze';
    const stopping = c && c.status === 'stopping';
    if (analyzeRunning || (stopping && (c.mode || 'collect') === 'analyze')) {
      await act({ type: 'stopCollect' });
    } else {
      await act({ type: 'startAnalysis' });
    }
  });

  $('#btn-scan-seeds').addEventListener('click', async () => {
    const running = snap?.collect?.status === 'running' && snap.collect.mode === 'seeds';
    await act({ type: running ? 'stopCollect' : 'scanLibrarySeeds' });
  });
  $('#seed-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-seed]');
    if (btn) { chosenSeed = btn.dataset.seed; $('#collect-domain').value = chosenSeed; }
  });

  // 助手页：步骤按钮 / 定位同行网站 / 换一个 / 人工确认记账 / 跳过
  document.querySelectorAll('.asst-step').forEach((b) => {
    b.addEventListener('click', () => runStep(b.dataset.step));
  });
  $('#asst-locate').addEventListener('click', runLocate);
  $('#asst-next').addEventListener('click', pickNext);
  $('#batch-start').addEventListener('click', startBatch);
  $('#batch-stop').addEventListener('click', stopBatchToProjects);
  $('#batch-return-projects').addEventListener('click', stopBatchToProjects);
  $('#batch-resume').addEventListener('click', resumeBatchItem);
  $('#batch-skip').addEventListener('click', skipBatchItem);
  $('#asst-confirm-published').addEventListener('click', confirmPublished);
  $('#asst-skip').addEventListener('click', () => decide('skip'));
  $('#asst-disable').addEventListener('click', markInvalid);
  $('#asst-mark-published').addEventListener('click', markAsPublished);
  $('#asst-add-resource').addEventListener('click', addResource);
  $('#asst-note-save').addEventListener('click', saveNote);

  // 助手页「当前任务」：折叠/展开任务详情
  $('#asst-task-toggle').addEventListener('click', () => {
    asstTaskTouched = true;
    asstTaskCollapsed = !asstTaskCollapsed;
    renderAssistant();
  });

  // 编辑保留在表单中，点「保存项目修改」才持久化；不把未保存内容偷偷写入当前项目。
  ['#at-name', '#at-url', '#at-intro', '#at-keyword'].forEach((sel) => {
    $(sel).addEventListener('input', () => {
      projectDraft = currentTaskFromFields();
      $('#project-progress').textContent = t('projectUnsaved');
    });
  });

  // 模板下拉：选中即填充字段并保存为当前任务
  $('#asst-tpl').addEventListener('change', () => {
    $('#asst-tpl-del').disabled = !$('#asst-tpl').value;
    const tpl = asstTemplates.find((x) => x.name === $('#asst-tpl').value);
    if (!tpl) return;
    $('#at-name').value = tpl.name || '';
    $('#at-url').value = tpl.targetUrl || '';
    $('#at-intro').value = tpl.siteIntro || '';
    $('#at-keyword').value = tpl.mainKeyword || '';
    projectDraft = currentTaskFromFields();
    $('#project-progress').textContent = t('projectUnsaved');
  });

  // 存为模板（同名覆盖即编辑）
  $('#asst-tpl-save').addEventListener('click', async () => {
    const input = prompt(t('tplNamePrompt'), $('#at-name').value.trim() || $('#asst-tpl').value);
    const tplName = (input || '').trim();
    if (!tplName) return;
    if (asstTemplates.some((x) => x.name === tplName) && !confirm(t('tplOverwrite', { name: tplName }))) return;
    const res = await send({ type: 'saveTemplate', ...currentTaskFromFields(), name: tplName });
    if (res && res.ok === false) return toast(res.error, 'error');
    if (res && res.templates) fillTplOptions(res.templates, tplName);
    toast(t('tplSaved'), 'success');
  });

  // 删除模板
  $('#asst-tpl-del').addEventListener('click', async () => {
    const tplName = $('#asst-tpl').value;
    if (!tplName) return;
    if (!confirm(`${t('delete')}「${tplName}」?`)) return;
    const res = await send({ type: 'deleteTemplate', name: tplName });
    if (res && res.templates) fillTplOptions(res.templates);
    toast(t('tplDeleted'), 'success');
  });

  // 翻页间隔保存（单位秒 → 毫秒）
  const savePageDelay = () => {
    const min = parseInt($('#page-delay-min').value, 10) * 1000;
    const max = parseInt($('#page-delay-max').value, 10) * 1000;
    if (!Number.isFinite(min) || !Number.isFinite(max)) return;
    send({ type: 'setSettings', patch: { pageDelayMinMs: min, pageDelayMaxMs: max } }).catch(() => {});
    toast(t('saved'), 'success');
  };
  $('#page-delay-min').addEventListener('change', savePageDelay);
  $('#page-delay-max').addEventListener('change', savePageDelay);

  // 页面 AS 下限保存（后台收敛到 0-100）
  $('#min-ascore').addEventListener('change', () => {
    const v = parseInt($('#min-ascore').value, 10);
    if (!Number.isFinite(v)) return;
    send({ type: 'setSettings', patch: { minAscore: v } }).catch(() => {});
    toast(t('saved'), 'success');
  });

  // 日志
  $('#btn-clear-logs').addEventListener('click', () => act({ type: 'clearLogs' }));

  // 日志开关：关闭后后台 addLog 直接丢弃新日志
  $('#log-enabled').addEventListener('change', (e) => {
    send({ type: 'setSettings', patch: { logEnabled: e.target.checked } }).catch(() => {});
  });

  // 一键复制日志（调试时方便发给 AI）
  $('#btn-copy-logs').addEventListener('click', async () => {
    const logs = snap && snap.logs ? snap.logs : [];
    if (!logs.length) return toast(t('noLogs'), 'error');
    // snap.logs 为新→旧，复制时转成旧→新的时间线顺序
    const text = logs.slice().reverse().map((l) => {
      const src = ({ collect: '收集', publish: '发布', ai: 'AI', system: '系统' })[l.src] || l.src;
      return `${fmtTime(l.t)} [${l.level}] ${src} ${l.msg}${l.url ? ` | ${l.url}` : ''}`;
    }).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast(t('logsCopied'), 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  // 资源筛选 chips
  $('#type-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    filters.type = chip.dataset.type;
    renderLibrary();
  });
  $('#status-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const s = chip.dataset.status;
    filters.status = filters.status === s ? null : s; // 再点一次取消
    renderLibrary();
  });
  $('#res-search').addEventListener('input', renderLibrary);

  // 资源行内操作
  $('#res-list').addEventListener('click', async (e) => {
    // 分组折叠/展开
    const fold = e.target.closest('button[data-gfold]');
    if (fold) {
      const td = fold.dataset.gfold;
      if (collapsedGroups.has(td)) collapsedGroups.delete(td);
      else collapsedGroups.add(td);
      renderLibrary();
      return;
    }
    const btn = e.target.closest('button[data-ract]');
    if (!btn) return;
    const url = btn.dataset.url;
    const res = (libraryRows || []).find((r) => r.url === url);
    if (!res) return;
    if (btn.dataset.ract === 'open') chrome.tabs.create({ url: res.url });
    if (btn.dataset.ract === 'toggle') {
      const sameUrl = libraryRows.filter((r) => r.url === url);
      const enabled = sameUrl.some((r) => r.enabled === false);
      btn.disabled = true;
      try {
        const saved = await withTimeout(send({ type: 'setLibraryEnabled',
          keys: sameUrl.map((r) => [r.targetDomain, r.url]), enabled }), 15000);
        if (!saved?.ok) throw new Error(saved?.error || t('asstStepNoResp'));
        await loadLibrary();
        if (saved.snapshot) applySnapshot(saved.snapshot);
        toast(t(enabled ? 'resEnableSuccess' : 'resDisableSuccess'), 'success');
      } catch (err) { toast(err.message, 'error'); await loadLibrary(); }
      return;
    }
    // 选中资源：在新标签页打开，避免覆盖当前插件页或用户正在看的网页；侧栏自动回到发布
    if (btn.dataset.ract === 'publish') {
      if (libraryRows.some((r) => r.url === url && r.enabled === false)) return toast(t('resDisabledAction'), 'error');
      if (batchRun || batchStarting || prepareBusy) return toast(t('publishModeBusy'), 'error');
      setPublishMode('single');
      btn.disabled = true;
      try {
        const nav = await send({ type: 'pub:openResource', url: res.url, refDomain: res.targetDomain || '' });
        if (!nav?.ok) return toast(nav?.error || t('asstNoPage'), 'error');
        prepareProgress = '';
        activateTab('assistant');
        await refreshActiveTab();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    }
    if (btn.dataset.ract === 'delete') {
      // 同行域名参与主键（同一 url 可能被多个目标域名收集到），按 [targetDomain, url] 精确定位
      const row = (libraryRows || []).find((r) => r.url === url && r.targetDomain === btn.dataset.td);
      if (!row) return;
      if (!confirm(t('confirmDeleteResource'))) return;
      libraryRows = (libraryRows || []).filter((r) => !(r.url === row.url && r.targetDomain === row.targetDomain));
      renderLibrary();
      await act({ type: 'deleteLibraryResource', targetDomain: row.targetDomain, url: row.url });
    }
  });

  // 总开关：启用全部 / 停用全部
  $('#res-toggle-all').addEventListener('change', async (e) => {
    const all = libraryRows || [];
    if (!all.length) return;
    const enabled = e.target.checked;
    e.target.disabled = true;
    try {
      const saved = await withTimeout(send({ type: 'setLibraryEnabled',
        keys: all.map((r) => [r.targetDomain, r.url]), enabled }), 15000);
      if (!saved?.ok) throw new Error(saved?.error || t('asstStepNoResp'));
      await loadLibrary();
      if (saved.snapshot) applySnapshot(saved.snapshot);
      toast(t(enabled ? 'resEnableSuccess' : 'resDisableSuccess'), 'success');
    } catch (err) { toast(err.message, 'error'); await loadLibrary(); }
    finally { renderLibrary(); }
  });

  // 导出收集数据集 CSV
  $('#btn-export-backlinks').addEventListener('click', async () => {
    try {
      const res = await send({ type: 'getBacklinksCsv' });
      if (res && res.ok === false) return toast(res.error, 'error');
      const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const d = new Date();
      const p = (x) => String(x).padStart(2, '0');
      a.download = `backlinks_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  // 导出 CSV
  $('#btn-export-csv').addEventListener('click', () => {
    const rs = libraryRows || snap.resources || [];
    if (!rs.length) return toast(t('noResources'), 'error');
    const blob = new Blob([toCSV(rs)], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    a.download = `resources_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  // 导入资源清单（CSV / TSV / XLSX）：解析后交给后台按 [targetDomain, url] upsert 进 analysis 表
  $('#btn-import-resources').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // 清空以便重复选同一个文件
    if (!file) return;
    try {
      let matrix;
      if (/\.xlsx$/i.test(file.name)) {
        const { readXlsxRows } = await import('../lib/xlsx.js');
        matrix = await readXlsxRows(await file.arrayBuffer());
      } else {
        matrix = parseDelimited(await file.text());
      }
      const { resources, skipped, duplicates } = mapResourceRows(matrix);
      if (!resources.length) return toast(t('importEmpty'), 'error');
      const res = await send({ type: 'importResources', rows: resources });
      if (res && res.ok === false) return toast(res.error, 'error');
      libraryRows = null;
      await loadLibrary();
      toast(t('importDone', { n: res.imported, skipped: skipped + duplicates }), 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // 页脚
  $('#btn-settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#btn-clear-data').addEventListener('click', async () => {
    if (confirm(t('confirmClearData'))) await act({ type: 'clearData' });
  });
  // 开发用：直接重载插件（状态都在 storage 里，重载后可断点续跑）
  $('#btn-reload').addEventListener('click', () => chrome.runtime.reload());
  $('#lang-select').addEventListener('change', (e) => {
    setLanguage(e.target.value);
    applyI18n();
    render();
    send({ type: 'setSettings', patch: { language: e.target.value } });
  });
}

// ================= 启动 =================

async function init() {
  bindEvents();
  try {
    const res = await send({ type: 'getSnapshot' });
    if (res && res.snapshot) {
      const selected = (res.snapshot.projects || []).find((p) => p.id === projectId(res.snapshot.assistantTask?.targetUrl));
      activeProjectId = selected?.id || '';
      publishMode = selected?.mode || 'single';
      applySnapshot(res.snapshot);
    }
  } catch (e) {
    toast(e.message, 'error');
  }
  reloadTemplates();
  await refreshActiveTab();
  // 激活标签页变化 / 页内跳转时刷新助手页的操作对象
  chrome.tabs.onActivated.addListener(refreshActiveTab);
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (tab && tab.active && (info.url || info.status)) refreshActiveTab();
  });
  // 后台快照推送（sendMessage 单向广播，无连接状态，SW 重启不影响送达）
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'stateChanged') applySnapshot(msg.snapshot);
  });
}

init();
