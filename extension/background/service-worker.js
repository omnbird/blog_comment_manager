/**
 * MV3 Service Worker：消息路由 + 状态快照广播 + 保活与断点续跑。
 */
import {
  load, getState, save, clearAll, addLog, domainOf,
} from '../lib/storage.js';
import { backlinksCsv, sleep, isPublishPageReady, resourceAnnotationMap, resourceCommentLinkMap, resourceDomainRatingMap, parseDomainRating } from '../lib/util.js';
import { idbGet, idbGetDomain, idbGetAll, idbPut, idbPutAll, idbDelete, idbUpdate } from '../lib/idb.js';
import { backlinkRow, backlinkStats, backlinkCsv, pageUrl, newBacklinkCheck, countSubmission, backlinkResult } from '../lib/backlink-log.js';
import { LIMITS } from '../lib/config.js';
import { BacklinkChecks } from './backlink-checks.js';
import { Submissions } from './submissions.js';
import { projectId, projectEditTarget, projectProgress, projectResourceResults, belongsToProject } from '../lib/projects.js';
import { localDay, normalizeDailyTargets, resolveDailyPlan, dailyProgress, loadDailyProgress } from '../lib/daily-plan.js';
import { CollectController } from './collect.js';
import { PublishAssistant } from './publish.js';
import { testKey } from '../lib/openrouter.js';
import { aiHasKey, activeAiProvider } from '../lib/ai-provider.js';
import { bodyLinkAvailable, bodyLinkRequested, isCommentOnlyForm } from '../lib/workflow.js';

import { scheduledChecks } from '../lib/scheduled-checks.js';

const ALARM_TICK = 'bcm-tick';
const ALARM_CHECKS = 'bcm-backlink-checks';

// 点击工具栏图标直接打开侧边栏（无 popup）
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => {
  console.error('[BCM] sidePanel behavior error', e);
});

let collect, publish, checks, submissions;
let clearingData = false;

function ensureControllers() {
  // 控制器统一以 notify(['a','b']) 数组形式传 key；此处展开后交给 save
  const notify = async (keys = []) => {
    await save(...keys);
    broadcast();
  };
  if (!collect) collect = new CollectController(notify);
  if (!publish) publish = new PublishAssistant(notify);
  if (!checks) checks = new BacklinkChecks(notify);
  if (!submissions) submissions = new Submissions(publish, checks, notify);
}

async function ensureCheckAlarm() {
  if (!chrome.alarms.get || !await chrome.alarms.get(ALARM_CHECKS)) chrome.alarms.create(ALARM_CHECKS, { periodInMinutes: LIMITS.backlinkAlarmMinutes });
}

/** 当前「当前任务」的目标地址（与发布口径一致：缺省回落到设置里的身份网址） */
function taskTargetUrl(st = getState()) {
  return (st.assistantTask && st.assistantTask.targetUrl) || st.settings.identity.website || '';
}
function taskProjectId(st = getState()) { return projectId(st.assistantTask?.projectId || taskTargetUrl(st)); }

async function updateAssistantTask(task, keepBatch = false) {
  const st = getState();
  if ((projectId(task.targetUrl) !== projectId(taskTargetUrl(st)) || projectId(task.projectId || task.targetUrl) !== taskProjectId(st))
    && (await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
    throw new Error('上一条已经点击提交，请先确认已提交或记录异常，再切换项目或目标页面');
  if (['targetUrl', 'siteIntro', 'mainKeyword'].some((k) => (task[k] || '') !== (st.assistantTask[k] || ''))) {
    if (submissions && !keepBatch) await submissions.stop('项目或目标页面已切换');
    if (publish) await publish.cancelOperation();
    st.publishRuntime = null;
  }
  st.assistantTask = task;
  await save('assistantTask', 'publishRuntime');
}

/** 「已发布」按当前任务判定：published 表中存在 [url, 当前任务目标地址] 记录才算已发布 */
function publishedUrlSet(published, st) {
  const id = taskProjectId(st);
  return new Set(published.filter((r) => r && id && belongsToProject(r, id)).map((r) => r.url));
}

async function snapshot() {
  const st = getState();
  // 可用资源 = analysis 表命中结论的记录（不经内存态）；同一 url 可能被多个目标域名收集到，按 url 去重合并：
  // 任一记录停用即停用，对当前任务目标地址发布过即标 published
  const [analysis, published, seeds, projects, skips, attempts, plans] = await Promise.all([
    idbGetAll('analysis').catch(() => []),
    idbGetAll('published').catch(() => []),
    idbGetAll('seeds').catch(() => []),
    idbGetAll('projects').catch(() => []),
    idbGetAll('projectSkips').catch(() => []),
    idbGetAll('publishAttempts').catch(() => []),
    idbGetAll('dailyPlans'),
  ]);
  const publishedUrls = publishedUrlSet(published, st);
  const annotations = resourceAnnotationMap(analysis);
  const commentLinks = resourceCommentLinkMap(analysis);
  const ratings = resourceDomainRatingMap(analysis);
  const ownerId = taskProjectId(st), projectResults = projectResourceResults(published, skips, ownerId);
  const hits = analysis
    .filter((r) => r && r.url && VALID_STATUSES.includes(r.status))
    .sort((a, b) => (b.checkedAt || 0) - (a.checkedAt || 0)); // 新命中的在前
  const byUrl = new Map();
  for (const r of hits) {
    const cur = byUrl.get(r.url);
    if (!cur) {
      byUrl.set(r.url, {
        url: r.url,
        domain: domainOf(r.url),
        type: r.type === 'profile' ? 'profile' : 'blog_comment',
        status: r.status,
        annotations: annotations.get(r.url),
        commentLinks: commentLinks.get(r.url) || null,
        domainRating: ratings.get(r.url)?.domainRating ?? null,
        projectStatus: projectResults.get(r.url)?.status || 'unprocessed',
        projectNote: projectResults.get(r.url)?.note || '',
        enabled: r.enabled !== false, // 旧数据无该字段，默认启用
        published: publishedUrls.has(r.url),
        checkedAt: r.checkedAt,
      });
    } else {
      cur.enabled = cur.enabled && r.enabled !== false;
      cur.published = cur.published || publishedUrls.has(r.url);
    }
  }
  const resources = [...byUrl.values()];
  const checkRecords = published.filter((r) => r.backlinkCheck && belongsToProject(r, ownerId));
  const progress = projectProgress(projects, published, analysis, skips).map((p) => ({ ...p,
    dailyPlan: dailyProgress(p, resolveDailyPlan(p, plans), published) }));
  return {
    dailyPlan: progress.find((p) => p.id === ownerId)?.dailyPlan || null,
    publishBatch: st.publishBatch,
    submissionAttempts: attempts.filter((a) => belongsToProject(a, ownerId))
      .map(({ commentText, baselineMessages, baselineMatches, ...a }) => a),
    backlinkStats: backlinkStats(checkRecords),
    backlinkRecords: checkRecords.sort((a,b) => b.backlinkCheck.publishedAt - a.backlinkCheck.publishedAt)
      .map((r) => ({ ...backlinkRow(r), url: r.url, targetUrl: r.targetUrl, error: r.backlinkCheck.error || '',
        result: backlinkResult(r.backlinkCheck), inLibrary: resources.some((item) => item.url === r.url),
        nextCheckAt: r.backlinkCheck.nextCheckAt, weekChecked: r.backlinkCheck.weekChecked })),
    collect: {
      status: st.collectState.status,
      mode: st.collectState.mode || 'collect',
      targetDomain: st.collectState.targetDomain,
      provider: st.collectState.provider,
      phase: st.collectState.phase,
      discovered: st.collectState.discovered,
      analyzed: st.collectState.analyzed,
      matched: st.collectState.matched,
      queued: st.collectState.queued,
      seeds: seeds.length,
      domainQueue: (st.collectState.domainQueue || []).length,
      snowball: st.collectState.snowball || { enabled: false, currentDepth: 0, maxDepth: 2 },
    },
    // 助手页顶部「当前任务」配置（目标地址/网站介绍/主关键词）
    assistantTask: { ...st.assistantTask },
    projects: progress,
    projectHistory: [
      ...published.filter((r) => belongsToProject(r, ownerId)),
      ...skips.filter((r) => belongsToProject(r, ownerId))
        .filter((r) => !published.some((p) => p.url === r.url && projectId(p.targetUrl) === projectId(r.targetUrl)))
        .map((r) => ({ ...r, status: r.status || 'skipped' })),
    ].sort((a, b) => new Date(b.publishedAt || b.skippedAt || 0) - new Date(a.publishedAt || a.skippedAt || 0)),
    // 助手页（对当前激活标签页的人工交互）所需的全部数据随快照下发：uiStatus.key 由面板经
    // i18n 翻译，动态错误文本用 uiStatus.text；manual 里 name/email 从 identity 展开。
    // 面板按 publish.resourceUrl 与当前激活标签页 URL 是否一致决定字段区与 Submit/Skip 是否生效
    publish: st.publishRuntime
      ? {
          resourceUrl: st.publishRuntime.resourceUrl,
          tabId: st.publishRuntime.tabId,
          pageDocumentId: st.publishRuntime.pageDocumentId || '',
          sourceUrl: st.publishRuntime.sourceUrl || st.publishRuntime.resourceUrl,
          stage: st.publishRuntime.stage,
          refDomain: st.publishRuntime.refDomain || '',
          uiStatus: st.publishRuntime.uiStatus || null,
          manual: (() => {
            const m = st.publishRuntime.manual || {};
            const id = m.identity || {};
            return {
              sumTitle: m.sumTitle || '', summary: m.summary || '', artLang: m.artLang || '',
              comment: m.comment || '', translation: m.translation || '',
              formDetected: !!m.form, formKind: m.formKind || '',
              commentPolicy: m.commentPolicy || '',
              bodyLinkAvailable: bodyLinkAvailable(m),
              includeBodyLink: bodyLinkRequested(m),
              ...(isCommentOnlyForm(m) ? {commentOnly:true} : {}),
              ...(m.commentReview ? {commentReview:m.commentReview} : {}),
              ...(m.articleUrl ? {articleUrl:m.articleUrl} : {}),
              ...(m.articleVerified === false && m.formKind !== 'profile' ? {manualCommentOnly:true} : {}),
              name: id.name || '', email: id.email || '',
            };
          })(),
        }
      : null,
    // 插件最近一次主动导航的「目标 URL → 同行域名」（资源库立即发布/换一个）：
    // 绑定会话建立前面板也能据此把同行域名预填进「定位同行网站」输入框
    pendingRef: (publish && publish.pendingRef) || { url: '', domain: '' },
    // 上次 Submit 成功的发布（助手页「备注」的标记对象，与当前标签页解耦）
    lastPublish: st.lastPublish ? { ...st.lastPublish } : null,
    resources,
    logs: st.logs.slice(-200).reverse(),
    settings: {
      language: st.settings.language,
      hasKey: aiHasKey(st.settings),
      aiProvider: activeAiProvider(st.settings),
      pageDelayMinMs: st.settings.pageDelayMinMs,
      pageDelayMaxMs: st.settings.pageDelayMaxMs,
      minAscore: st.settings.minAscore,
      logEnabled: st.settings.logEnabled !== false,
      aiTimeoutMs: st.settings.aiTimeoutMs, // 助手页步骤按钮看门狗用（aiTimeoutMs * 3 + 30000）
      publishMode: st.settings.publishMode,
      publishLimit: st.settings.publishLimit,
    },
  };
}

async function broadcast() {
  const msg = { type: 'stateChanged', snapshot: await snapshot() };
  // 无连接单向广播给扩展页面（sidepanel）：不依赖长连接，SW 重启换新实例后照样送达；
  // 面板未打开时无人接收，静默忽略
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function ensureAlarm(on) {
  if (on) {
    chrome.alarms.create(ALARM_TICK, { periodInMinutes: 0.5 });
  } else {
    chrome.alarms.clear(ALARM_TICK);
  }
}

function isIdle() {
  const cs = getState().collectState;
  return cs.status === 'idle' && !cs.snowball?.enabled;
}

/**
 * 空闲时把收集统计刷新为 IndexedDB 存量口径（跨轮次累积）：
 * 已发现 = backlinks 表条数；已分析 = analysis 表条数；
 * 队列中 = backlinks 里未分析过的；博客评论资源 = analysis 中命中结论（ready/captcha，与资源库筛选一致）条数。
 */
const VALID_STATUSES = ['ready', 'captcha'];
// Chrome 在插件重载后会两次创建 side panel 文档（恢复 + 附着），每次都会发 getSnapshot；
// 短时间内的重复触发去抖，只跑一次
const STATS_REFRESH_DEBOUNCE_MS = 3000;
let lastStatsRefreshAt = 0;
export function resetStatsRefreshDebounce() { lastStatsRefreshAt = 0; } // 测试用
async function refreshCollectStatsFromIdb() {
  if (Date.now() - lastStatsRefreshAt < STATS_REFRESH_DEBOUNCE_MS) return;
  lastStatsRefreshAt = Date.now();
  const st = getState();
  const c = st.collectState;
  if (c.status !== 'idle') {
    addLog('collect', `统计刷新跳过：status=${c.status}`, 'warn');
    await save('logs');
    return;
  }
  try {
    // targetDomain 丢失时（如旧版 save 覆盖写 bug 抹掉持久化状态）从 IndexedDB 恢复最近收集的域名
    if (!c.targetDomain) {
      const all = await idbGetAll('backlinks');
      if (all.length) {
        all.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        c.targetDomain = all[0].targetDomain;
        addLog('collect', `目标域名丢失，已从收集数据恢复：${c.targetDomain}`, 'warn');
        await save('collectState');
      }
    }
    if (!c.targetDomain) {
      addLog('collect', '统计刷新跳过：无目标域名且收集数据为空', 'warn');
      await save('logs');
      return;
    }
    const [links, analysis] = await Promise.all([
      idbGetDomain('backlinks', c.targetDomain),
      idbGetDomain('analysis', c.targetDomain),
    ]);
    const analyzedUrls = new Set(analysis.map((r) => r.url));
    const next = {
      discovered: links.length,
      analyzed: analysis.length,
      queued: links.filter((r) => !analyzedUrls.has(r.url)).length,
      matched: analysis.filter((r) => VALID_STATUSES.includes(r.status)).length,
      seen: links.map((r) => r.url),
    };
    addLog('collect', `统计刷新（${c.targetDomain}）：已发现=${next.discovered} / 已分析=${next.analyzed} / 队列中=${next.queued} / 博客评论资源=${next.matched}`, 'info');
    if (c.discovered !== next.discovered || c.analyzed !== next.analyzed
      || c.queued !== next.queued || c.matched !== next.matched) {
      Object.assign(c, next);
      await save('collectState', 'logs');
      broadcast();
    } else {
      await save('logs');
    }
  } catch (e) {
    addLog('collect', `统计刷新失败：${e.message}`, 'error');
    await save('logs');
  }
}

// ---------------- 消息处理 ----------------

async function handleMessage(msg, sender) {
  await load();
  ensureControllers();
  if (clearingData && msg.type !== 'getSnapshot') return { ok: false, error: '正在停止任务并清空数据，请稍候' };

  if (['pub:navigate', 'pub:openResource', 'pickNextResource', 'pub:step', 'pub:markPublished', 'project:skip', 'pub:cancel', 'pub:markInvalid'].includes(msg.type)) {
    const pending = (await idbGetAll('publishAttempts')).find((a) => a.state === 'submitting'
      && (msg.expectedTabId == null || a.tabId === msg.expectedTabId));
    const manualFailure = pending?.mode === 'manual' && msg.type === 'project:skip' && msg.status === 'failed'
      && pending.url === pageUrl(msg.url) && pending.targetUrl === projectId(msg.targetUrl);
    if (pending && !manualFailure) return { ok: false, error: '本条正在等待提交结果，不能导航、重填或重复登记；可停止后续接续' };
  }

  switch (msg.type) {
    // ---- Popup 拉取与控制 ----
    case 'getSnapshot':
      await ensureCheckAlarm();
      // SW 回收后只恢复正在提交的结果探测，不再发起点击。
      for (const a of await idbGetAll('publishAttempts')) if (a.state === 'submitting') void submissions.monitor(a);
      await refreshCollectStatsFromIdb();
      return { ok: true, snapshot: await snapshot() };

    case 'startCollect':
      await collect.start(msg.domain, msg.provider, { snowball: msg.snowball, maxDepth: msg.maxDepth });
      ensureAlarm(true);
      return { ok: true, snapshot: await snapshot() };

    case 'stopCollect':
      await collect.stop();
      if (isIdle()) ensureAlarm(false);
      return { ok: true, snapshot: await snapshot() };

    case 'startAnalysis':
      await collect.startAnalysis();
      ensureAlarm(true);
      return { ok: true, snapshot: await snapshot() };

    case 'scanLibrarySeeds':
      await collect.startSeedScan();
      ensureAlarm(true);
      return { ok: true, snapshot: await snapshot() };

    case 'getSeeds': {
      const rows = await idbGetAll('seeds');
      rows.sort((a, b) => (b.seenAt || 0) - (a.seenAt || 0));
      return { ok: true, seeds: rows.slice(0, 30) };
    }

    // ---- 项目：配置独立持久化；进度从 published 历史按目标网址实时计算，不另存计数 ----
    case 'saveProject': {
      const id = projectId(msg.targetUrl);
      if (!id) return { ok: false, error: '请填写有效的 http(s) 目标网址' };
      const previous = await idbGet('projects', id);
      const row = { ...(previous || {}), id, name: (msg.name || '').trim() || new URL(id).hostname,
        targetUrl: id, siteIntro: (msg.siteIntro || '').trim(), mainKeyword: (msg.mainKeyword || '').trim(),
        mode: previous?.mode || 'single', updatedAt: Date.now() };
      await idbPut('projects', row);
      await updateAssistantTask({ name: row.name, projectId: row.id, targetUrl: row.targetUrl, siteIntro: row.siteIntro, mainKeyword: row.mainKeyword });
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'updateProject': {
      const id = projectId(msg.id);
      const old = id ? await idbGet('projects', id) : null;
      if (!old) return { ok: false, error: '项目不存在' };
      if (!projectEditTarget(id, msg.targetUrl)) return { ok: false, error: '项目目标网址不可修改；新网址请新建项目，旧发布记录会保留' };
      const row = { ...old, name: (msg.name || '').trim() || new URL(id).hostname,
        siteIntro: (msg.siteIntro || '').trim(), mainKeyword: (msg.mainKeyword || '').trim(), updatedAt: Date.now() };
      await idbPut('projects', row);
      await updateAssistantTask({ name: row.name, projectId: row.id, targetUrl: row.targetUrl,
        siteIntro: row.siteIntro, mainKeyword: row.mainKeyword });
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'setProjectMode': {
      const id = projectId(msg.id);
      const row = id ? await idbGet('projects', id) : null;
      if (!row || !['single', 'sequence'].includes(msg.mode)) return { ok: false, error: '项目或工作方式无效' };
      await idbPut('projects', { ...row, mode: msg.mode });
      return { ok: true };
    }

    case 'selectProject': {
      const row = await idbGet('projects', projectId(msg.id));
      if (!row) return { ok: false, error: '项目不存在' };
      const targetUrl = row.id === taskProjectId() ? taskTargetUrl() : row.targetUrl;
      await updateAssistantTask({ name: row.name, projectId: row.id, targetUrl,
        siteIntro: row.siteIntro || '', mainKeyword: row.mainKeyword || '' });
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    // ---- 助手页「当前任务」配置（生成的评论内嵌链接吃这里的 targetUrl/siteIntro/mainKeyword）----
    case 'setAssistantTask': {
      await updateAssistantTask({
        name: (msg.name || '').trim(),
        targetUrl: (msg.targetUrl || '').trim(),
        siteIntro: (msg.siteIntro || '').trim(),
        mainKeyword: (msg.mainKeyword || '').trim(),
      });
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'scheduledTasks:get': {
      const [records, projects, alarm] = await Promise.all([
        idbGetAll('published'), idbGetAll('projects'),
        chrome.alarms.get ? chrome.alarms.get(ALARM_CHECKS).then((value) => ({ registered: !!value, nextWakeAt: value?.scheduledTime || 0 })).catch(() => ({ registered: null, nextWakeAt: 0 }))
          : Promise.resolve({ registered: null, nextWakeAt: 0 }),
      ]);
      return { ok: true, ...scheduledChecks(records, projects, { current: checks.currentJob,
        queued: [...checks.queue.values()], worker: getState().backlinkWorker }),
        scheduler: { ...alarm, ...getState().backlinkScheduler, scanning: !!checks.scanning,
          periodMinutes: LIMITS.backlinkAlarmMinutes }, updatedAt: Date.now() };
    }

    case 'dailyPlan:get': {
      const id = taskProjectId(), project = await idbGet('projects', id);
      const date = msg.date || localDay();
      if (!project || !/^\d{4}-\d{2}-\d{2}$/.test(date) || localDay(new Date(`${date}T12:00:00`)) !== date)
        return { ok: false, error: '项目或日期无效' };
      const plan = resolveDailyPlan(project, await idbGetAll('dailyPlans'), date);
      return { ok: true, plan: { ...plan, targets: normalizeDailyTargets(plan.targets, project.targetUrl) },
        progress: dailyProgress(project, plan, await idbGetAll('published')) };
    }

    case 'dailyPlan:save': {
      const id = taskProjectId(), project = await idbGet('projects', id), date = msg.date;
      if (!project || msg.projectId !== id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || localDay(new Date(`${date}T12:00:00`)) !== date)
        return { ok: false, error: '项目或日期已改变，未保存计划' };
      const targets = normalizeDailyTargets(msg.targets, project.targetUrl);
      if (date === localDay()) {
        if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
          return { ok: false, error: '请先确认当前提交，再修改今天的计划' };
        await submissions.stop('今日发布计划已修改，请显式开始接续');
        await publish.cancelOperation();
        getState().publishRuntime = null; await save('publishRuntime');
      }
      await idbPut('dailyPlans', { projectId: id, date, targets, updatedAt: Date.now() });
      await broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'dailyPlan:selectTarget': {
      const id = taskProjectId(), daily = await loadDailyProgress(id), target = projectId(msg.targetUrl);
      if (msg.projectId !== id || !daily?.remaining || !daily.targets.some((r) => r.targetUrl === target && r.remaining > 0))
        return { ok: false, error: '该目标今日已完成，请调整每日发布设置' };
      if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
        return { ok: false, error: '请先确认当前提交，再切换目标页面' };
      if (msg.url && (await idbGetAll('published')).some((r) => belongsToProject(r, id) && pageUrl(r.url) === pageUrl(msg.url)))
        return { ok: false, error: '当前项目已使用过该资源，不重复评论' };
      const project = await idbGet('projects', id);
      await updateAssistantTask({ name: project.name, projectId: id, targetUrl: target,
        siteIntro: project.siteIntro || '', mainKeyword: project.mainKeyword || '' }, true);
      return { ok: true, snapshot: await snapshot() };
    }

    // 资源库：直接读 IndexedDB analysis 表，取命中结论（ready/captcha，验证码资源也算命中）的记录（不经内存态）
    case 'getLibraryResources': {
      const [rows, published, skips] = await Promise.all([
        idbGetAll('analysis').catch(() => []),
        idbGetAll('published').catch(() => []),
        idbGetAll('projectSkips').catch(() => []),
      ]);
      const publishedUrls = publishedUrlSet(published);
      const annotations = resourceAnnotationMap(rows);
      const commentLinks = resourceCommentLinkMap(rows);
      const ratings = resourceDomainRatingMap(rows);
      const results = projectResourceResults(published, skips, taskProjectId());
      const resources = rows
        .filter((r) => r && r.url && VALID_STATUSES.includes(r.status))
        .sort((a, b) => (b.checkedAt || 0) - (a.checkedAt || 0)) // 新命中的在前
        .map((r) => ({
          url: r.url,
          domain: domainOf(r.url),
          targetDomain: r.targetDomain,
          type: r.type === 'profile' ? 'profile' : 'blog_comment', // 分析阶段目前只产生 blog_comment；导入清单可能带 profile
          status: r.status,
          annotations: annotations.get(r.url),
          commentLinks: commentLinks.get(r.url) || null,
          domainRating: ratings.get(r.url)?.domainRating ?? null,
          projectStatus: results.get(r.url)?.status || 'unprocessed',
          projectNote: results.get(r.url)?.note || '',
          enabled: r.enabled !== false, // 旧数据无该字段，默认启用
          published: publishedUrls.has(r.url), // 对当前任务目标地址发布过才算已发布
          checkedAt: r.checkedAt,
        }));
      return { ok: true, resources };
    }

    case 'setResourceAnnotations': {
      if (!/^https?:\/\//i.test(msg.url || '')) return { ok: false, error: '资源网址无效' };
      const patch = msg.annotations || {};
      if ((patch.login !== undefined && !['unknown', 'yes', 'no'].includes(patch.login))
        || !['verified', 'unverified'].includes(patch.verification)
        || !['unknown', 'yes', 'no'].includes(patch.captcha)
        || !['unknown', 'yes', 'no'].includes(patch.moderation)) return { ok: false, error: '资源标注选项无效' };
      const rows = await idbGetAll('analysis');
      const matches = rows.filter((r) => r.url === msg.url);
      if (!matches.length) return { ok: false, error: '此网页尚未加入资源库，请先添加' };
      const annotations = { login: patch.login ?? resourceAnnotationMap(matches).get(msg.url)?.login ?? 'unknown', verification: patch.verification, captcha: patch.captcha, moderation: patch.moderation,
        note: String(patch.note || '').trim().slice(0, 1000), updatedAt: Date.now() };
      await idbPutAll('analysis', matches.map((r) => ({ ...r, annotations })));
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    // 资源清单导入（面板解析 CSV/XLSX 后把行数据交给后台）：按 [targetDomain, url] upsert 进 analysis 表；
    // 已存在的记录保留原有 enabled 启停标记，不覆盖发布历史
    case 'addResourceUrl': {
      let parsed;
      try { parsed = new URL(String(msg.url || '').trim()); } catch {
        return { ok: false, code: 'resourceUrlInvalid', error: '请输入完整的 http/https 网址' };
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        return { ok: false, code: 'resourceUrlInvalid', error: '请输入完整的 http/https 网址' };
      }
      const url = parsed.origin + parsed.pathname + parsed.search;
      const existing = await idbGetAll('analysis');
      if (existing.some((r) => r.url === url)) return { ok: false, code: 'resourceUrlExists', error: '该链接已在资源库中，可搜索后查看或恢复启用' };
      return handleMessage({ type: 'importResources', rows: [{ url, targetDomain: '', reason: '手动添加资源链接' }] }, sender);
    }
    case 'importResources': {
      const rows = Array.isArray(msg.rows) ? msg.rows : [];
      if (!rows.length) return { ok: false, error: '清单里没有可导入的资源' };
      const existing = await idbGetAll('analysis').catch(() => []);
      const sharedAnnotations = resourceAnnotationMap(existing);
      const sharedCommentLinks = resourceCommentLinkMap(existing);
      const sharedRatings = resourceDomainRatingMap(existing);
      const oldByKey = new Map(existing.map((r) => [`${r.targetDomain}\u0000${r.url}`, r]));
      const now = Date.now();
      const toWrite = rows.map((r) => {
        const old = oldByKey.get(`${r.targetDomain || ''}\u0000${r.url}`);
        const row = {
          ...(old || {}),
          targetDomain: r.targetDomain || '',
          url: r.url,
          status: r.status === 'captcha' ? 'captcha' : 'ready',
          type: r.type === 'profile' ? 'profile' : 'blog_comment',
          reason: r.reason || '导入资源清单',
          checkedAt: (old && old.checkedAt) || now,
          enabled: old ? old.enabled !== false : true,
          ...(sharedAnnotations.has(r.url) ? { annotations: sharedAnnotations.get(r.url) } : {}),
          ...(sharedCommentLinks.has(r.url) ? { commentLinks: sharedCommentLinks.get(r.url) } : {}),
        };
        const domainRating = parseDomainRating(r.domainRating);
        Object.assign(row, domainRating == null ? sharedRatings.get(r.url) : { domainRating, domainRatingAt: Math.max(now, (sharedRatings.get(r.url)?.domainRatingAt || 0) + 1) });
        for (const k of ['linkStrategy', 'linkFormat', 'hasUrlField']) {
          if (r[k]) row[k] = r[k];
        }
        return row;
      });
      try {
        await idbPutAll('analysis', toWrite);
      } catch (e) {
        addLog('system', `导入资源清单写入失败：${e.message}`, 'error');
        await save('logs');
        return { ok: false, error: `写入失败：${e.message}` };
      }
      const noTarget = toWrite.filter((r) => !r.targetDomain).length;
      addLog('system', `导入资源清单：${toWrite.length} 条（个人主页 ${toWrite.filter((r) => r.type === 'profile').length} / 有验证码 ${toWrite.filter((r) => r.status === 'captcha').length}${noTarget ? ` / 缺同行域名 ${noTarget}` : ''}）`, 'success');
      await save('logs');
      broadcast();
      return { ok: true, imported: toWrite.length, snapshot: await snapshot() };
    }

    // 资源启用/停用：只改 analysis 记录的 enabled 标记，数据保留（删了下次分析会重跑一遍）
    // keys: [[targetDomain, url], ...]，单条与批量（总开关）共用
    case 'setLibraryEnabled': {
      const keys = Array.isArray(msg.keys) ? msg.keys : [];
      const enabled = msg.enabled !== false;
      const want = new Set(keys.map(([d, u]) => `${d} ${u}`));
      addLog('system', `资源启停请求：${keys.length} 条，enabled=${enabled}`, 'info', keys[0] && keys[0][1]);
      const rows = await idbGetAll('analysis').catch(() => []);
      const dirty = rows
        .filter((r) => r && r.url && want.has(`${r.targetDomain} ${r.url}`) && (r.enabled !== false) !== enabled)
        .map((r) => ({ ...r, enabled }));
      // 一条都没匹配到通常是 key 对不上（主键不一致），打印请求 key 与库存样本对比
      if (!dirty.length && keys.length) {
        if (!rows.some((r) => r && want.has(`${r.targetDomain} ${r.url}`)))
          return { ok: false, error: '资源已不存在，请刷新资源列表' };
        const sample = rows.filter((r) => r && r.url).slice(0, 3)
          .map((r) => `[${r.targetDomain}, ${r.url}]`).join(' | ');
        addLog('system', `资源启停未匹配到待更新记录：请求 key=${[...want].join(' | ')}；analysis 共 ${rows.length} 条，样本：${sample || '(空)'}`,
          'warn', keys[0] && keys[0][1]);
      }
      if (dirty.length) {
        try { await idbPutAll('analysis', dirty); }
        catch (e) {
          addLog('system', `资源启用状态写入失败：${e.message}`, 'error');
          return { ok: false, error: `资源启停写入失败：${e.message}` };
        }
        // 回读第一条校验落库结果
        const [d, u] = keys[0] || [];
        const back = d ? await idbGet('analysis', [d, u]).catch(() => null) : null;
        addLog('system', `资源启停写入 ${dirty.length} 条；回读校验 enabled=${back ? back.enabled : '(读不到记录)'}`, 'info', u);
      }
      await save('logs');
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    // 资源库行内删除：同时删 analysis 与 backlinks 记录（只删 analysis 的话，该外链会回到「队列中」，下次「开始分析」又重跑回库）；
    // published 发布历史保留
    case 'deleteLibraryResource': {
      const url = msg.url;
      if (!url) return { ok: false, error: '缺少资源 URL' };
      if ((await idbGetAll('publishAttempts')).some((a) => a.url === pageUrl(url) && a.state === 'submitting'))
        return { ok: false, error: '本条已经提交，请先记录提交结果后再删除资源' };
      for (const store of ['analysis', 'backlinks']) {
        for (const row of await idbGetAll(store)) if (row.url === url) await idbDelete(store, [row.targetDomain, row.url]);
      }
      addLog('system', `已删除资源全部归档，发布历史保留：${url}`, 'info', url);
      await save('logs');
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    // ---- 任务模板（存 IndexedDB templates 表，主键 name）：助手页「当前任务」从这里选择填充 ----
    case 'getTemplates': {
      const templates = await idbGetAll('templates').catch(() => []);
      templates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { ok: true, templates };
    }

    case 'saveTemplate': {
      const name = (msg.name || '').trim();
      if (!name) return { ok: false, error: '模板名称不能为空' };
      const tpl = {
        name,
        targetUrl: (msg.targetUrl || '').trim(),
        siteIntro: (msg.siteIntro || '').trim(),
        mainKeyword: (msg.mainKeyword || '').trim(),
        updatedAt: Date.now(),
      };
      await idbPut('templates', tpl);
      addLog('system', `任务模板已保存：${name}`, 'info');
      await save('logs');
      const templates = await idbGetAll('templates').catch(() => []);
      templates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { ok: true, templates };
    }

    case 'deleteTemplate': {
      const name = (msg.name || '').trim();
      if (!name) return { ok: false, error: '模板不存在' };
      await idbDelete('templates', name);
      addLog('system', `任务模板已删除：${name}`, 'info');
      await save('logs');
      const templates = await idbGetAll('templates').catch(() => []);
      templates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { ok: true, templates };
    }

    case 'clearData': {
      clearingData = true;
      try {
        await publish.cancelOperation();
        await submissions.shutdown();
        await checks.shutdown();
        await collect.stop();
        // 等待已有写入收尾后清空，旧任务不能把记录重新写回。
        for (let i = 0; i < 180 && (collect.busy || collect.scraping || collect.opening); i++) await sleep(250);
        if (collect.busy || collect.scraping || collect.opening) return { ok: false, error: '收集任务仍在停止，请稍后重试清空' };
        await clearAll();
        ensureAlarm(false);
        broadcast();
        return { ok: true, snapshot: await snapshot() };
      } finally { clearingData=false;checks=null;submissions=null;ensureControllers(); }
    }

    case 'clearLogs': {
      getState().logs = [];
      await save('logs');
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'setSettings': {
      // 设置唯一写入口：options 页与 popup 都走这里，避免直接写 storage 被后台内存态覆盖
      const st = getState();
      const patch = msg.patch || {};
      if (['manual', 'auto'].includes(patch.publishMode)) st.settings.publishMode = patch.publishMode;
      if (patch.publishLimit != null) st.settings.publishLimit = Math.max(1, Math.min(100, Math.floor(Number(patch.publishLimit) || 10)));
      if (patch.language) st.settings.language = patch.language === 'en' ? 'en' : 'zh';
      if (patch.summaryLang) st.settings.summaryLang = patch.summaryLang === 'en' ? 'en' : 'zh';
      if (typeof patch.logEnabled === 'boolean') st.settings.logEnabled = patch.logEnabled;
      if (typeof patch.aiProvider === 'string' && ['openrouter', 'zhipu'].includes(patch.aiProvider))
        st.settings.aiProvider = patch.aiProvider;
      if (typeof patch.openrouterKey === 'string') st.settings.openrouterKey = patch.openrouterKey.trim();
      if (typeof patch.zhipuKey === 'string') st.settings.zhipuKey = patch.zhipuKey.trim();
      if (patch.zhipuModels && typeof patch.zhipuModels === 'object') {
        for (const k of Object.keys(st.settings.zhipuModels)) {
          if (typeof patch.zhipuModels[k] === 'string') st.settings.zhipuModels[k] = patch.zhipuModels[k].trim();
        }
      }
      if (patch.models && typeof patch.models === 'object') {
        for (const k of Object.keys(st.settings.models)) {
          if (typeof patch.models[k] === 'string') st.settings.models[k] = patch.models[k].trim();
        }
      }
      if (patch.identity && typeof patch.identity === 'object') {
        if (typeof patch.identity.name === 'string') st.settings.identity.name = patch.identity.name;
        if (typeof patch.identity.email === 'string') st.settings.identity.email = patch.identity.email.trim();
        if (typeof patch.identity.website === 'string') st.settings.identity.website = patch.identity.website.trim();
      }
      // 收集翻页随机间隔（毫秒），收敛到 1s-60s 且 min<=max
      const clamp = (v, d) => Math.min(Math.max(Number(v) || d, 1000), 60000);
      if (patch.pageDelayMinMs != null || patch.pageDelayMaxMs != null) {
        let min = clamp(patch.pageDelayMinMs ?? st.settings.pageDelayMinMs, 3000);
        let max = clamp(patch.pageDelayMaxMs ?? st.settings.pageDelayMaxMs, 9000);
        if (min > max) [min, max] = [max, min];
        st.settings.pageDelayMinMs = min;
        st.settings.pageDelayMaxMs = max;
      }
      // 收集筛选：页面 AS 下限，收敛到 0-100
      if (patch.minAscore != null) {
        st.settings.minAscore = Math.round(Math.min(Math.max(Number(patch.minAscore) || 0, 0), 100));
      }
      // AI 单次请求超时（毫秒），收敛到 5s-300s
      if (patch.aiTimeoutMs != null) {
        st.settings.aiTimeoutMs = Math.min(Math.max(Number(patch.aiTimeoutMs) || 20000, 5000), 300000);
      }
      await save('settings');
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'testKey':
      return await testKey(msg.key || '', msg.provider || 'openrouter', msg.model || '');

    // ---- 内容脚本上报 ----
    // 收集数据集导出（侧边栏下载 CSV）：以 IndexedDB 按目标域名读取，跨收集轮次累积
    case 'getBacklinksCsv': {
      const st = getState();
      const rows = await idbGetDomain('backlinks', st.collectState.targetDomain).catch(() => []);
      if (!rows.length) return { ok: false, error: '还没有收集到外链数据' };
      return { ok: true, csv: backlinksCsv(rows), count: rows.length };
    }

    case 'pub:decision': {
      // 页面提交一律由用户在网站亲自操作；此消息只允许跳过，不记账。
      if (msg.decision !== 'skip') return { ok: false, error: '插件不代替用户点击网页提交按钮' };
      return await publish.onDecision('skip', msg.domain, msg.expectedTabId);
    }

    case 'pub:markInvalid': {
      // 助手页「标记为无效资源」：analysis 表该 url 的记录 enabled=false（数据保留）
      const result = await publish.markInvalid(msg.expectedTabId, msg.expectedUrl);
      if (result.ok) {
        await broadcast();
        return { ...result, snapshot: await snapshot() };
      }
      return result;
    }

    case 'pub:markSubmitted':
    case 'pub:markPublished': {
      if (msg.expectedProjectId && msg.expectedProjectId !== taskProjectId()) return { ok: false, error: '当前项目已改变，未记录提交' };
      const inFlight = msg.resourceUrl ? await idbGet('publishAttempts', [pageUrl(msg.resourceUrl), taskTargetUrl()]) : null;
      if (inFlight?.state === 'submitting' && inFlight.mode === 'auto') return { ok: false, error: '自动提交仍在处理，请先等待网页回显' };
      // 助手页「标注为已发过」：往 published 表补一条记录（主键 [url, 当前任务目标地址]）；
      // domain = 面板「定位同行网站」输入框的同行域名（空则回落会话 refDomain）
      const result = await publish.markAsPublished(msg.domain, {
        resourceUrl: msg.resourceUrl, expectedTabId: msg.expectedTabId, expectedTargetUrl: msg.expectedTargetUrl,
        requirePrepared: msg.requirePrepared,
        status: msg.type === 'pub:markSubmitted' ? 'submitted' : msg.status, note: msg.note,
      });
      if (result.ok) {
        const last = getState().lastPublish, key = [last.url, last.targetUrl];
        const attempt = await idbGet('publishAttempts', key);
        await idbUpdate('published', key, (row) => row ? { ...row, backlinkCheck: row.backlinkCheck || newBacklinkCheck(attempt?.clickedAt || Date.now()) } : row);
        if (attempt && attempt.state !== 'confirmed') {
          await idbUpdate('publishAttempts', key, (current) => current?.id === attempt.id
            ? { ...current, state: 'confirmed', clickedAt: last.submittedAt || current.clickedAt,
              result: msg.type === 'pub:markSubmitted' ? 'submitted' : msg.status || 'manual', finishedAt: Date.now() } : current);
          getState().publishBatch = countSubmission(getState().publishBatch, attempt);
          await save('publishBatch');
        } else if (!attempt && getState().publishBatch?.active && belongsToProject(last, taskProjectId())) {
          getState().publishBatch = countSubmission(getState().publishBatch, {
            id: JSON.stringify(key), batchId: getState().publishBatch.id,
          });
          await save('publishBatch');
        }
        return { ...result, snapshot: await snapshot() };
      }
      return result;
    }

    case 'pub:startBatch':
      await submissions.start(msg.mode, msg.limit);
      return { ok: true, snapshot: await snapshot() };
    case 'pub:stopBatch':
      await submissions.stop();
      return { ok: true, snapshot: await snapshot() };
    case 'pub:armSubmission':
      return await submissions.arm(msg);
    case 'pub:submissionInvalid':
      return submissions.invalid(msg, sender);
    case 'pub:submissionClicked':
      return await submissions.clicked(msg, sender);
    case 'backlink:export': {
      const records = (await idbGetAll('published')).filter((r) => r.backlinkCheck && belongsToProject(r, taskProjectId()));
      return { ok: true, csv: backlinkCsv(records) };
    }
    case 'backlink:recheck': {
      const row = await idbGet('published', [msg.url, msg.targetUrl]);
      if (!row?.backlinkCheck) return { ok: false, error: '回查记录不存在' };
      await idbUpdate('published', [row.url,row.targetUrl], (current) => current?.backlinkCheck
        ? { ...current, backlinkCheck: { ...current.backlinkCheck, manualRequested:true, nextCheckAt:Date.now() } } : current);
      checks.enqueue(row.url, row.targetUrl);
      return { ok: true };
    }
    case 'backlink:note': {
      await idbUpdate('published', [msg.url, msg.targetUrl], (row) => row ? { ...row, comment: String(msg.note || '').trim() } : row);
      return { ok: true, snapshot: await snapshot() };
    }
    case 'backlink:cleanup': {
      // 用户先导出后明确点击清理；仅移除回查详情，不删除发布历史和防重复依据。
      const cutoff = Date.now() - LIMITS.backlinkRetentionMs;
      for (const row of await idbGetAll('published')) if (row.backlinkCheck?.publishedAt < cutoff
        && belongsToProject(row, taskProjectId())) {
        await idbUpdate('published', [row.url, row.targetUrl], (current) => {
          if (!current) return current;
          const { backlinkCheck, ...history } = current; return history;
        });
      }
      return { ok: true, snapshot: await snapshot() };
    }

    case 'pub:addResource': {
      // 助手页「将当前资源添加到资源库」：当前标签页补录进 analysis 表（ready）；
      // domain = 面板「定位同行网站」输入框的同行域名（随消息带上，必填）
      return await publish.addCurrentResource(msg.domain);
    }

    case 'pub:note': {
      // 助手页「备注」：给上一次人工确认的发布（lastPublish）打标记，不要求当前标签页绑定
      return await publish.saveNote(msg.comment);
    }

    case 'pub:step': {
      if (msg.expectedProjectId && msg.expectedProjectId !== taskProjectId()) return { ok: false, error: '当前项目已改变，未执行准备' };
      // 助手页的步骤按钮：获取标题与摘要 / 识别表单 / 生成评论 / 填写表单（对当前激活标签页）
      await submissions.cancelArmed(msg.expectedTabId);
      if ((await idbGetAll('publishAttempts')).some((a)=>a.tabId===msg.expectedTabId && a.state==='submitting')) return {ok:false,error:'本条已经点击提交，请先等待结果'};
      return await publish.onStep(msg.step, msg.expectedTabId, msg.operationId, msg.expectedUrl, msg.sourceUrl, msg.expectedTargetUrl, msg.expectedDocumentId);
    }

    case 'pub:cancel':
      await submissions.cancelArmed(msg.expectedTabId, msg.operationId);
      if ((await idbGetAll('publishAttempts')).some((a)=>a.tabId===msg.expectedTabId && a.state==='submitting')) return {ok:false,error:'本条已经点击提交，请先等待结果'};
      return await publish.cancelOperation(msg.operationId, msg.resourceUrl, msg.expectedTabId);

    case 'pub:ready': {
      const tab = await publish.activeTab();
      if (!tab || tab.id !== msg.expectedTabId) return { ok: false, error: '当前标签页已切换' };
      const page = await publish.pageState(tab.id);
      return { ok: true, ...page, ready: isPublishPageReady(page, msg) };
    }

    case 'pub:acceptCommentReview': {
      const rt = getState().publishRuntime;
      const matches = () => getState().publishRuntime === rt && rt?.tabId === msg.expectedTabId
        && rt.resourceUrl === msg.resourceUrl && projectId(msg.targetUrl) === projectId(taskTargetUrl())
        && rt.manual?.commentReview?.fingerprint === msg.fingerprint && !!msg.fingerprint;
      if (!matches()) return {ok:false,error:'项目、页面或评论证据已改变，请重新检查'};
      if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting')) return {ok:false,error:'当前正在提交，不能修改确认'};
      const page = await publish.pageState(rt.tabId);
      if (!matches() || page.pendingUrl || !page.documentId || page.documentId !== msg.expectedDocumentId
        || page.url?.split('#')[0] !== rt.resourceUrl.split('#')[0])
        return {ok:false,error:'网页已刷新或跳转，请重新检查'};
      await submissions.stop('已有评论检查已确认，请重新准备');
      await publish.cancelOperation();
      if (!matches() || (await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
        return {ok:false,error:'页面或提交状态已改变'};
      rt.manual = {...rt.manual,commentReview:{...rt.manual.commentReview,accepted:true},comment:null,translation:'',anchorText:''};
      rt.stage = 'awaiting_steps';
      await save('publishRuntime'); await broadcast();
      return {ok:true,snapshot:await snapshot()};
    }

    case 'pub:setBodyLink': {
      const rt = getState().publishRuntime;
      if (!rt || rt.tabId !== msg.expectedTabId || rt.resourceUrl !== msg.resourceUrl
        || projectId(msg.targetUrl) !== projectId(taskTargetUrl())) return { ok:false, error:'项目或页面已改变' };
      if (typeof msg.enabled !== 'boolean' || !bodyLinkAvailable(rt.manual))
        return { ok:false, error:'未确认只有评论框，且未发现其他评论的正文外链，不能启用正文链接' };
      if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
        return { ok:false, error:'当前已提交，请先确认结果，不能更改正文链接策略' };
      await submissions.stop('正文链接设置已修改，请重新生成并填表');
      if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting'))
        return {ok:false,error:'本条已经提交，请先确认结果'};
      await publish.cancelOperation();
      if (getState().publishRuntime !== rt) return {ok:false,error:'页面已改变'};
      rt.manual = { ...rt.manual, includeBodyLink:msg.enabled, commentPolicy:msg.enabled?'linked':'plain',
        comment:null, translation:'', anchorText:'' };
      rt.stage = 'awaiting_steps'; rt.uiStatus = {key:'bodyLinkChanged'};
      await save('publishRuntime'); await broadcast();
      return {ok:true,snapshot:await snapshot()};
    }

    case 'pub:updateComment': {
      const rt = getState().publishRuntime;
      if (!rt || rt.tabId !== msg.expectedTabId || rt.resourceUrl !== msg.resourceUrl
        || projectId(msg.targetUrl) !== projectId(taskTargetUrl())) return { ok: false, error: '项目或页面已改变' };
      rt.manual.comment = String(msg.comment || '').trim();
      rt.manual.translation = '';
      await save('publishRuntime');
      return { ok: true };
    }

    case 'pub:openResource': {
      // 资源页选中一条：在新标签页打开，不要求原标签页是普通网页
      return await publish.openResource(msg.url, msg.refDomain, msg.operationId);
    }

    case 'pub:navigate': {
      // 批量准备：在已打开的网页标签页逐条导航（同行域名随消息带上）
      return await publish.navigateTo(msg.url, msg.refDomain, msg.expectedTabId, msg.operationId);
    }

    case 'pickNextResource': {
      // 助手页「换一个」：当前激活标签页导航到资源库中未发布过的下一条资源
      return await publish.pickNext();
    }

    case 'project:skip': {
      // 跳过只存项目进度，不写 published；按原资源 URL 而非提交结果页归档。
      const id = projectId(msg.targetUrl);
      if (!id || projectId(getState().assistantTask.targetUrl) !== id || !/^https?:\/\//i.test(msg.url || ''))
        return { ok: false, error: '项目或资源地址不匹配，未记录跳过' };
      const pending = await idbGet('publishAttempts', [pageUrl(msg.url), id]);
      if (pending?.state === 'submitting' && (msg.status !== 'failed' || pending.mode !== 'manual'))
        return { ok: false, error: '本条正在提交，请先确认结果后再跳过' };
      await idbPut('projectSkips', { targetUrl: id, projectId: taskProjectId(), url: msg.url, skippedAt: Date.now(),
        status: msg.status === 'failed' ? 'failed' : 'skipped', comment: String(msg.note || '').trim() });
      if (msg.status === 'failed') await idbUpdate('publishAttempts', [pageUrl(msg.url), id], (a) => a
        ? { ...a, state: 'failed', result: 'failed', reason: '人工记录异常：' + String(msg.note || ''), finishedAt: Date.now() } : a);
      const rt = getState().publishRuntime;
      if ((rt?.sourceUrl || rt?.resourceUrl) === msg.url) {
        rt.stage = 'awaiting_steps';
        rt.manual = { ...rt.manual, comment: null, translation: '', identity: null };
        await save('publishRuntime');
      }
      broadcast();
      return { ok: true, snapshot: await snapshot() };
    }

    case 'getBatchQueue':
      // 连续准备仅逐条填表，等待人工在网页提交并核对/跳过；这里仅读候选清单
      return await publish.batchCandidates();

    case 'project:retry': {
      const id = projectId(msg.targetUrl);
      const row = id ? await idbGet('projectSkips', [id, msg.url]) : null;
      if (!row || !belongsToProject(row, taskProjectId())) return { ok: false, error: '当前项目已改变或记录不存在' };
      await idbDelete('projectSkips', [id, msg.url]);
      const attemptKey=[pageUrl(msg.url),id];
      await idbUpdate('publishAttempts',attemptKey,(a)=>a?.state==='failed'
        ? {...a,state:'cancelled',reason:'用户明确重新加入待处理'} : a);
      return { ok: true, snapshot: await snapshot() };
    }

    default:
      return { ok: false, error: `未知消息类型: ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((r) => { try { sendResponse(r || { ok: true }); } catch { /* port closed */ } })
    .catch((e) => { try { sendResponse({ ok: false, error: e.message }); } catch { /* port closed */ } });
  return true; // 异步响应
});

// ---- 保活 / 断点续跑（收集队列；发布由助手页对当前标签页驱动，无后台循环）----
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_CHECKS) {
    void load().then(() => { ensureControllers(); return checks.due(); }).catch(console.error);
    return;
  }
  if (alarm.name !== ALARM_TICK) return;
  (async () => {
    await load();
    ensureControllers();
    const st = getState();
    if (st.collectState.status === 'running' || (st.collectState.status === 'idle' && st.collectState.snowball?.enabled)) collect.resume();
    // SW 在停止途中被回收时状态会卡在 stopping：此处无循环在跑（新实例），直接落地为 idle
    if (st.collectState.status === 'stopping' && !collect.busy && !collect.scraping && !collect.opening) {
      collect.finish('stopCollect');
    }
    if (isIdle()) ensureAlarm(false);
  })().catch((e) => console.error('[BCM] alarm error', e));
});

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    await load();
    ensureControllers();
    chrome.alarms.create(ALARM_CHECKS, { periodInMinutes: LIMITS.backlinkAlarmMinutes });
    await submissions.recover();
    void checks.due();
    await refreshCollectStatsFromIdb();
    const st = getState();
    // 断点续跑：running 队列与滚雪球 idle 过渡态都可恢复
    if (!isIdle()) { ensureAlarm(true); collect.resume(); }
  })().catch(console.error);
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await load();
    ensureControllers();
    chrome.alarms.create(ALARM_CHECKS, { periodInMinutes: LIMITS.backlinkAlarmMinutes });
    await submissions.recover();
    void checks.due();
    await refreshCollectStatsFromIdb();
    const st = getState();
    if (!isIdle()) { ensureAlarm(true); collect.resume(); }
  })().catch(console.error);
});

// 标签页被用户手动关闭时清理引用
chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    await load();
    const st = getState();
    if (st.collectState.providerTabId === tabId) st.collectState.providerTabId = null;
    if (st.collectState.analyzeTabId === tabId) st.collectState.analyzeTabId = null;
    if (st.publishRuntime && st.publishRuntime.tabId === tabId) st.publishRuntime.tabId = null;
    ensureControllers();
    for (const a of await idbGetAll('publishAttempts')) if (a.tabId === tabId && a.state === 'submitting' && a.mode === 'manual')
      await submissions.finish(a, 'unknown', '提交页已关闭且尚未人工确认，请核对原页；未重复提交');
    await save('publishRuntime', 'collectState');
  })().catch(() => {});
});

// 列表页整页跳转后（SPA 内部跳转不会触发）重新注入拦截钩子
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete') return;
  (async () => {
    await load();
    ensureControllers();
    const st = getState();
    if (st.collectState.status === 'running' && st.collectState.providerTabId === tabId) {
      collect.injectInterceptor().catch((e) => addLog('collect', `重新注入拦截器失败：${e.message}`, 'warn'));
    }
  })().catch(() => {});
});
