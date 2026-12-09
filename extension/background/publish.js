import { bodyLinkEnabled, bodyLinkRequested, isCommentOnlyForm } from '../lib/workflow.js';
import { buildCommentReview, requireCommentReview, normalizeCommentSample } from '../lib/comment-review.js';
import { articleFields, requireArticleContext, commentPromotionContext } from '../lib/article-context.js';
import { waitForFormCandidate } from '../lib/form-readiness.js';
/**
 * 发布助手：侧栏显式调度当前资源，按每日计划选目标页面，不运行后台发布循环。
 * 项目身份为 assistantTask.projectId，本条实际推广地址为 targetUrl；旧任务仍兼容。
 * 准备先检查、识别同一候选表单，再总结、生成并填表；取消贯穿页面操作与 AI 请求。
 * 人工点“已提交”只记录提交事实，不要求评论出现，也不自动验证共享资源。
 * published 继续按 [资源 URL,实际目标 URL] 防重，并保存项目身份、提交时间及回查信息。
 * 旧成功/待审核入口保留兼容；自动提交锁和只读探测由 Submissions 管理。
 * 资源候选按当天各目标剩余数量分配，同批资源去重；已跳过的资源按项目排除。
 */
import { getState, addLog } from '../lib/storage.js';
import { PUBLISH_SELECTORS, SUBMIT_HINTS, LIMITS } from '../lib/config.js';
import { idbGet, idbPut, idbPutAll, idbGetAll, idbUpdate } from '../lib/idb.js';
import { fmtDateTime, samePageUrl, classifySubmitResult, sleep, waitTabComplete, abortable, resourceAnnotationMap } from '../lib/util.js';
import { projectId, belongsToProject } from '../lib/projects.js';
import { loadDailyProgress, selectDailyAnchor, validateDailyAnchor, commentAnchor } from '../lib/daily-plan.js';
import { newBacklinkCheck, pageUrl, manualSubmissionTime } from '../lib/backlink-log.js';
import { detectForm, generateComment, generateIdentity, summarizeArticle, translateComment, assessCommentExamples } from '../lib/openrouter.js';

/** AI 表单识别失败时的兜底选择器（WordPress 默认评论表单） */
function defaultForm() {
  return {
    comment: PUBLISH_SELECTORS.comment[0],
    author: PUBLISH_SELECTORS.author[0],
    email: PUBLISH_SELECTORS.email[0],
    url: PUBLISH_SELECTORS.website[0],
    submit: PUBLISH_SELECTORS.submit[0],
    saveInfo: PUBLISH_SELECTORS.saveInfo[0],
    linkMethod: 'website_field',
  };
}

/** 文章语言是否就是用户阅读语言（一致则评论译文没有存在必要，省下这次 AI 调用） */
function langMatches(artLang, target) {
  const a = String(artLang || '').toLowerCase();
  if (!a) return false;
  return target === 'en' ? /(en|英)/.test(a) : /(中|zh|chinese)/.test(a);
}

/** 对当前目标网址筛未发布资源，供「换一个」与批量准备共用（纯函数，按 URL 去重）。 */
export function selectPublishCandidates(analysis, published, targetUrl) {
  if (!projectId(targetUrl)) return [];
  const done = new Set((published || []).filter((r) => r && projectId(r.targetUrl) === projectId(targetUrl)).map((r) => pageUrl(r.url)));
  const disabled = new Set((analysis || []).filter((r) => r && r.enabled === false).map((r) => r.url));
  const seen = new Set();
  return [...(analysis || [])]
    .filter((r) => r && r.url && (r.status === 'ready' || r.status === 'captcha')
      && !disabled.has(r.url) && !done.has(pageUrl(r.url)))
    .sort((a, b) => ((a.status === 'ready' ? 0 : 1) - (b.status === 'ready' ? 0 : 1))
      || ((b.checkedAt || 0) - (a.checkedAt || 0)))
    .filter((r) => !seen.has(r.url) && seen.add(r.url));
}

export class PublishAssistant {
  constructor(notify) {
    this.notify = notify;
    // 正在执行中的助手页步骤：按「标签页+步骤」去重，避免其它窗口的并发步骤被误报成功
    this.stepBusy = new Set();
    this.operations = new Map();
    this.cancelledOperations = new Set();
    // 插件主动导航时记下的「目标 URL → 同行域名」（立即发布/换一个）：bind 时优先用，
    // 页面跳转后 URL 变了也能对上来源；SW 回收会丢，此时靠 bind 里按 URL 查 analysis 兜底
    this.pendingRef = { url: '', domain: '' };
  }

  async pageState(tabId) {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true,
      func: () => ({ url: location.href, title: document.title, loading: document.readyState !== 'complete',
        ready: !!document.body && (document.body.innerText.trim().length > 80 || !!document.querySelector('textarea, input[type="url"]')) }) });
    const tab = await chrome.tabs.get(tabId);
    return { ...result?.result, documentId: result?.documentId || '', tabUrl: tab.url, pendingUrl: tab.pendingUrl || '' };
  }

  async cancelOperation(operationId, resourceUrl, tabId) {
    if (operationId) {
      this.cancelledOperations.add(operationId);
      if (this.cancelledOperations.size > 1000) this.cancelledOperations.delete(this.cancelledOperations.values().next().value);
    }
    for (const [key, operation] of this.operations) {
      if (operationId && operation.id !== operationId) continue;
      if (operation.id) this.cancelledOperations.add(operation.id);
      operation.controller.abort();
      this.stepBusy.delete(key);
    }
    const rt = getState().publishRuntime;
    if (rt && ((operationId && rt.operationId === operationId)
      || (resourceUrl && rt.resourceUrl === resourceUrl && rt.tabId === tabId))) {
      rt.stage = 'awaiting_steps';
      rt.operationId = '';
      rt.uiStatus = { text: '准备已停止，可重试或跳过' };
      await this.notify(['publishRuntime']);
    }
    return { ok: true };
  }

  /** 当前激活标签页（助手页的默认操作对象）；非 http(s) 页面不可操作，返回 null */
  async activeTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab && /^https?:/.test(tab.url || '') ? tab : null;
  }

  /** 当前任务配置：助手页「当前任务」字段，目标地址缺省回落到设置里的身份网址 */
  taskConfig() {
    const st = getState();
    const t = st.assistantTask || {};
    return {
      name: t.name || '',
      projectId: projectId(t.projectId || t.targetUrl || st.settings.identity.website),
      targetUrl: projectId(t.targetUrl || st.settings.identity.website) || t.targetUrl || st.settings.identity.website || '',
      siteIntro: t.siteIntro || '',
      mainKeyword: t.mainKeyword || '',
    };
  }

  /** 昵称优先使用当前页词组；计划中的内页未配词时继承项目首页词组。 */
  async identityName(cfg) {
    const progress = await loadDailyProgress(cfg.projectId);
    const target = progress?.targets.find((row) => row.targetUrl === projectId(cfg.targetUrl));
    const name = selectDailyAnchor(progress, cfg.targetUrl)
      || (target && projectId(cfg.targetUrl) !== projectId(cfg.projectId) ? selectDailyAnchor(progress, cfg.projectId) : '');
    if (!name) throw new Error('请先在每日发布设置中，为当前目标页或项目首页添加锚文本，作为发布名字备选');
    return name;
  }

  /** 身份按本条资源和目标保存；重写正文、重检表单及重复填表均复用。 */
  async prepareIdentity(rt, cfg, signal) {
    const m = rt.manual || {}, st = getState();
    requireCommentReview(m);
    if (isCommentOnlyForm(m)) {
      rt.manual = { ...m, identity: null, identityTarget: '', identityResource: '' };
      return null;
    }
    if (m.identityTarget === cfg.targetUrl && m.identityResource === rt.resourceUrl
      && m.identity?.name) return m.identity;
    const name = await this.identityName(cfg);
    let identity = { name, email: st.settings.identity.email };
    if (m.formKind !== 'profile') {
      try {
        identity = await generateIdentity({ title: m.title, text: m.excerpt, name, signal });
      } catch (e) {
        if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
        addLog('ai', `邮箱生成失败，使用设置邮箱并保留已选名字：${e.message}`, 'warn', rt.resourceUrl);
      }
    }
    if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
    if (st.publishRuntime !== rt || this.taskConfig().targetUrl !== cfg.targetUrl)
      throw new Error('项目或页面已改变，请重新准备');
    identity.website = cfg.targetUrl;
    rt.manual = { ...rt.manual, identity, identityTarget: cfg.targetUrl, identityResource: rt.resourceUrl };
    await this.notify(['publishRuntime']);
    return identity;
  }

  /** 每次检测核对样例，样例或文档改变时旧确认作废；失败仍交由用户决定。 */
  async reviewComments(rt, cfg, samples, signal) {
    if (rt.manual.formKind === 'profile') return;
    if (isCommentOnlyForm(rt.manual)) {
      // 没有昵称栏就不检查品牌昵称；正文是否留链由本条设置单独决定。
      delete rt.manual.commentReview;
      return;
    }
    const fingerprint = JSON.stringify([rt.resourceUrl,cfg.targetUrl,rt.manual.documentId,samples]);
    if (rt.manual.commentReview?.fingerprint === fingerprint) return;
    let result = {};
    try { if (samples.length) result = await assessCommentExamples(samples,signal,rt.resourceUrl); }
    catch (e) {
      if (signal?.aborted) throw new DOMException('操作已取消','AbortError');
      addLog('ai',`已有评论品牌检查失败，需人工决定：${e.message}`,'warn',rt.resourceUrl);
    }
    if (signal?.aborted) throw new DOMException('操作已取消','AbortError');
    if (getState().publishRuntime !== rt || this.taskConfig().targetUrl !== cfg.targetUrl) throw new Error('项目或页面已改变');
    rt.manual = {...rt.manual,commentReview:{...buildCommentReview(samples,result),fingerprint}};
    await this.notify(['publishRuntime']);
  }

  async rememberResource(url, tabId) {
    const id = this.taskConfig().projectId;
    const row = id ? await idbGet('projects', id) : null;
    if (row) await idbPut('projects', { ...row, lastResourceUrl: url, lastTabId: tabId });
  }

  /**
   * 绑定激活标签页：publishRuntime 已指向该页面则复用；否则新建会话——
   * 全框架注入 publisher（评论框可能在 iframe 里）+ 纯规则页面检测（验证码/登录/表单），
   * 并确定 refDomain（「定位同行网站」参考的收集目标域名）：优先用插件导航时记下的
   * 同行域名（pendingRef，立即发布/换一个时已知来源），兜底按 URL 查 analysis 表。
   */
  async bind(tab, signal, documentId = '') {
    const st = getState();
    const cur = st.publishRuntime;
    if (cur && cur.resourceUrl.split('#')[0] === tab.url.split('#')[0] && (!documentId || cur.pageDocumentId === documentId)) {
      cur.tabId = tab.id; // SW 回收后 tabId 可能过期，每次操作前刷新
      // 页面可能被站点整页重载过（如 WAF 浏览器校验通过后跳转），注入不存活于导航之后，
      // 每次操作前重新注入（幂等守卫，成本很低）
      await this.injectAll(tab.id).catch(() => {});
      return cur;
    }
    const rt = st.publishRuntime = {
      resourceUrl: tab.url,
      pageDocumentId: documentId,
      tabId: tab.id,
      stage: 'awaiting_steps',
      refDomain: '',
      uiStatus: { key: 'asstManual' },
      manual: { title: tab.title || '', excerpt: '', form: null, frameId: 0, comment: null, identity: null },
    };
    try {
      const rows = await idbGetAll('analysis');
      const hit = rows.find((r) => r && samePageUrl(r.url, tab.url));
      if (hit) rt.refDomain = hit.targetDomain || '';
    } catch { /* 查不到则面板「定位同行网站」会提示 */ }
    // 插件导航时已知的同行域名优先：跳转后 URL 变了、analysis 查不到也能对上来源
    if (this.pendingRef.url && this.pendingRef.domain && samePageUrl(this.pendingRef.url, tab.url)) {
      rt.refDomain = this.pendingRef.domain;
    }
    await this.injectAll(tab.id).catch(() => {});
    if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
    const d = await abortable(this.detectAll(tab.id), signal).catch((e) => { if (signal?.aborted) throw e; return null; });
    if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
    if (st.publishRuntime !== rt) return rt; // 检测期间用户切到了别的页面
    if (!d) {
      rt.uiStatus = { text: '无法注入页面脚本（可能被反爬拦截），可尝试手动复制评论粘贴' };
    } else {
      rt.manual = { ...rt.manual, ...articleFields(rt.manual,d), frameId: (d.forms[0] && d.forms[0].frameId) || 0 };
      if (d.hasCaptcha) {
        await this.markCaptcha(tab.url);
        rt.uiStatus = { key: 'asstCaptcha' };
        addLog('publish', '检测到验证码，已标记资源；可在页面中手动完成验证后继续执行步骤', 'warn', tab.url);
      } else if (d.loginRequired) {
        await this.markLoginRequired(tab.url);
        rt.uiStatus = { key: 'asstLogin' };
      } else if (!d.forms.length) {
        // 未找到表单不代表没有表单：可人工找到后点「识别表单」重试，或生成评论后复制手动粘贴
        rt.uiStatus = { key: 'asstNoForm' };
      }
    }
    // 同目标网址已在此页面发布过：提示避免重复评论（不阻断，用户显式操作仍可继续）
    const cfg = this.taskConfig();
    if (cfg.targetUrl && await idbGet('published', [tab.url, cfg.targetUrl]).catch(() => null)) {
      rt.uiStatus = { key: 'asstAlreadyPublished' };
    }
    await this.notify(['publishRuntime', 'logs']);
    return rt;
  }

  /**
   * 发布成功：记入 published 表（已发过的外链，按 [url, targetUrl] 去重）。
   * 不要求 url 在资源库（analysis 表）中——手动打开的资源页同样落库；
   * targetDomain = 同行网站域名（面板「定位同行网站」输入框的值，空则回落会话 refDomain）。
   */
  async markPublished(url, targetUrl, taskName, targetDomain, status = 'ok', failReason = '') {
    try {
      await idbPut('published', { url, targetUrl, targetDomain: targetDomain || '', taskName: taskName || '', publishedAt: fmtDateTime(), status, failReason });
    } catch (e) {
      addLog('publish', `published 表写入失败：${e.message}`, 'warn', url);
    }
  }

  /**
   * Submit 后探测提交结果：等页面稳定 → 按原框架/主框架重注入后跑 probeSubmit，
   * 页面已跳转时原框架注入会失败，回退到主框架（必要时等加载完成）。
   * 返回探测信号（可能为空对象 → 交由 classifySubmitResult 判为 unknown）。
   */
  async probeSubmitResult(tabId, frameId, submitted) {
    const observed = { commentAppeared: false, hint: '', hintText: '', formPresent: false, textareaHasComment: false };
    await sleep(LIMITS.submitProbeDelayMs);
    const args = {
      commentText: (submitted && submitted.commentText) || '',
      submitSel: (submitted && submitted.submitSel) || '',
      profileOnly: !!(submitted && submitted.profileOnly),
      hints: SUBMIT_HINTS,
    };
    const absorb = (results) => {
      for (const r of Array.isArray(results) ? results : [results]) {
        const d = r && r.result;
        if (!d || !d.ok) continue;
        observed.commentAppeared = observed.commentAppeared || !!d.commentAppeared;
        observed.formPresent = observed.formPresent || !!d.formPresent;
        observed.textareaHasComment = observed.textareaHasComment || !!d.textareaHasComment;
        if (!observed.hint && d.hint) { observed.hint = d.hint; observed.hintText = d.hintText || ''; }
      }
      return Object.values(observed).some((v) => v === true) || !!observed.hint;
    };
    const tryProbe = async (target, allFrames = false) => {
      try {
        const results = await chrome.scripting.executeScript({
          target: allFrames ? { ...target, allFrames: true } : target,
          func: (c) => window.__BCM_PUB__ && window.__BCM_PUB__.probeSubmit(c),
          args: [args],
        });
        return absorb(results);
      } catch { return false; }
    };
    // 表单未提交成功的页面不会跳转，先在原框架探测；失败（框架被销毁/已跳转）再回主框架
    if (await tryProbe({ tabId, frameIds: [frameId || 0] })) return observed;
    await waitTabComplete(tabId, LIMITS.navTimeoutMs).catch(() => {});
    await this.injectAll(tabId).catch(() => {});
    if (await tryProbe({ tabId })) return observed;
    await tryProbe({ tabId }, true);
    return observed;
  }

  /** 发现验证码：把 analysis 表里的资源结论改为 captcha（保留 enabled 标记） */
  async markCaptcha(url) {
    try {
      const rows = await idbGetAll('analysis');
      const hit = rows.find((r) => r && r.url === url && r.status === 'ready');
      if (hit) await idbPut('analysis', { ...hit, status: 'captcha', reason: '发布时检测到验证码', checkedAt: Date.now() });
    } catch { /* 标记失败不影响主流程 */ }
  }

  /**
   * Submit 成功后把页面补录进资源库（analysis 表，结论 ready）：手动打开的资源页
   * 不在资源库里，发布成功即证明它是可用资源，按同行域名归档后资源库/「换一个」都能用上。
   * 同 url 已有记录（任意同行域名）则跳过；没有同行域名无法归档（主键 [targetDomain, url]），跳过并记日志。
   */
  async ensureAnalysisResource(url, targetDomain) {
    try {
      const rows = await idbGetAll('analysis');
      if (rows.some((r) => r && r.url === url)) return;
      if (!targetDomain) {
        addLog('publish', '页面不在资源库且未填写同行域名（「定位同行网站」右侧输入框），未补录进资源库', 'info', url);
        return;
      }
      await idbPut('analysis', { targetDomain, url, status: 'ready', reason: '发布成功补录（手动打开的资源页）', checkedAt: Date.now() });
      addLog('publish', `已把页面补录进资源库（同行：${targetDomain}）`, 'info', url);
    } catch (e) {
      addLog('publish', `资源库补录失败：${e.message}`, 'warn', url);
    }
  }

  /** 注入 publisher.js 到页面的所有框架（评论框可能在 iframe 里，如 Disqus）；个别框架不可注入时退回主框架 */
  async injectAll(tabId) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/publisher.js'], injectImmediately: true });
    } catch {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content/publisher.js'], injectImmediately: true });
    }
  }

  /**
   * 跨框架采集：在每个框架里执行 detect 并合并结果。
   * 标题/正文取主框架；表单候选跨框架合并并带上 frameId（后续填表/提交/高亮按 frameId 定向）；
   * 验证码与登录提示可能在 iframe 里，跨框架取并集。
   */
  async detectAll(tabId) {
    const cfg = {
      injectImmediately: true,
      func: (c) => window.__BCM_PUB__ && window.__BCM_PUB__.detect(c),
      args: [{ selectors: PUBLISH_SELECTORS, limits: { articleMinTextLength:LIMITS.articleMinTextLength,articleExcerptLimit:LIMITS.articleExcerptLimit,commentExpandSettleMs: LIMITS.commentExpandSettleMs, commentLinkBodyLimit: LIMITS.commentLinkBodyLimit, commentLinkAnchorLimit: LIMITS.commentLinkAnchorLimit, commentExampleLimit:LIMITS.commentExampleLimit, commentExampleTextLimit:LIMITS.commentExampleTextLimit, commentExampleLinkLimit:LIMITS.commentExampleLinkLimit, commentReviewAgeDays:LIMITS.commentReviewAgeDays }, pageUrl: '' }],
    };
    let results;
    try {
      results = await chrome.scripting.executeScript({ ...cfg, target: { tabId, allFrames: true } });
    } catch {
      // 个别框架无法注入时（如 chrome:// 子框架）退回只采主框架
      results = await chrome.scripting.executeScript({ ...cfg, target: { tabId } });
    }
    const frames = (results || []).filter((r) => r && r.result && r.result.ok);
    for (const row of results || []) {
      const errors = row.result?.ok ? row.result.diagnostics || [] : [row.result?.error].filter(Boolean);
      if (errors.length) addLog('publish',`页面检测诊断（frame ${row.frameId || 0}）：${errors.join('；')}`,'warn');
    }
    if (!frames.length) return null;
    const top = frames.find((r) => r.frameId === 0) || frames[0];
    const forms = [];
    for (const r of frames) {
      for (const f of r.result.forms || []) forms.push({ ...f, frameId: r.frameId, documentId: r.documentId });
    }
    forms.sort((a, b) => (b.visible ? 1 : 0) - (a.visible ? 1 : 0));
    return {
      ok: true,
      title: top.result.title,
      excerpt: top.result.excerpt,
      articleVerified: top.result.articleVerified === true,
      articleUrl: top.result.articleUrl || '',
      articleDocumentId: top.documentId || '',
      forms: forms.slice(0, 3),
      hasCaptcha: frames.some((r) => r.result.hasCaptcha),
      loginRequired: frames.some((r) => r.result.loginRequired),
      commentLinks: frames.map((r) => r.result.commentLinks).find((e) => e?.found === true) || { found: false },
      commentExamples: [...new Map(frames.flatMap((r) => r.result.commentExamples || []).map(normalizeCommentSample).map((sample) => [JSON.stringify(sample),sample])).values()]
        .sort((a,b) => (a.publishedAt ?? Infinity)-(b.publishedAt ?? Infinity)).slice(0,LIMITS.commentExampleLimit),
    };
  }

  async markLoginRequired(url) {
    const rows = (await idbGetAll('analysis')).filter((r) => samePageUrl(r.url, url));
    if (rows.length) await idbPutAll('analysis', rows.map((r) => ({ ...r, loginRequired: true })));
  }

  async preflightForm(tabId, signal, options = {}) {
    let { data, candidate } = await waitForFormCandidate({ ...options, signal, pollMs: LIMITS.publishFormPollMs,
      probe: async () => {
        try {
          await abortable(this.injectAll(tabId), signal);
          const data = await abortable(this.detectAll(tabId), signal);
          if (data?.loginRequired) await this.markLoginRequired(getState().publishRuntime?.sourceUrl || getState().publishRuntime?.resourceUrl);
          if (data?.hasCaptcha || data?.loginRequired) return { data };
          const candidate = data?.forms?.find((form) => form.visible === true);
          const located = candidate ? await abortable(this.frameCall(tabId, candidate.frameId, 'markCandidate', candidate.candidateId, candidate.documentId), signal) : null;
          return { data, candidate, located };
        } catch (e) {
          if (signal?.aborted) throw e;
          return { data: null }; // 框架尚未就绪或注入暂时失败，仍在原文档等待窗口内重试。
        }
      },
    });
    if (!data.articleVerified && data.articleUrl) {
      // 只读用户已打开的明确原文，不自动导航、开页或处理登录验证。
      const tabs = await chrome.tabs.query({});
      const original = tabs.find((tab) => tab.id !== tabId && tab.url?.split('#')[0] === data.articleUrl.split('#')[0] && !tab.pendingUrl);
      if (original) {
        try {
          await this.injectAll(original.id);
          const article = await abortable(this.detectAll(original.id),signal);
          const current = await abortable(this.pageState(original.id),signal);
          if (article?.articleVerified && article.articleDocumentId && current.documentId === article.articleDocumentId
            && !current.pendingUrl && current.url?.split('#')[0] === data.articleUrl.split('#')[0] && !article.hasCaptcha && !article.loginRequired)
            data = {...data,title:article.title,excerpt:article.excerpt,articleVerified:true};
        } catch (e) { if (signal?.aborted) throw e; }
      }
    }
    return { data, candidate };
  }

  async saveCommentLinkEvidence(url, evidence) {
    const commentLinks = { found: evidence?.found === true, exampleUrl: evidence?.exampleUrl || '', checkedAt: Date.now() };
    const rows = (await idbGetAll('analysis')).filter((r) => samePageUrl(r.url, url));
    if (rows.length) await idbPutAll('analysis', rows.map((r) => ({ ...r, commentLinks })));
    return commentLinks;
  }

  /** 在表单所在框架里执行填表/提交/高亮（表单可能在 iframe 中） */
  async frameCall(tabId, frameId, fn, arg = null, documentId = null) {
    // args 必须可序列化：submit 这类无参调用不能传 undefined（会抛 Value is unserializable）
    const [res] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId || 0] },
      func: (f, a) => window.__BCM_PUB__ && window.__BCM_PUB__[f] && window.__BCM_PUB__[f](a),
      args: [fn, arg], injectImmediately: true,
    });
    return res && res.result;
  }

  /** 标题与摘要：长正文先经 AI 提炼（语言由设置 summaryLang 决定）；失败退回原标题 + 原始摘录 */
  async summarize(url, title, excerpt, signal) {
    try {
      const cfg=this.taskConfig();
      const art = await summarizeArticle({ title, text: excerpt, lang: getState().settings.summaryLang || 'zh', targetUrl:cfg.targetUrl,siteIntro:cfg.siteIntro,mainKeyword:cfg.mainKeyword,signal });
      addLog('ai', `标题与摘要完成（${art.summary.length} 字）`, 'info', url);
      return art;
    } catch (e) {
      if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
      addLog('ai', `标题与摘要失败，改用原标题与原始摘录：${e.message}`, 'warn', url);
      return { title: title || '', summary: excerpt || '', language: '', promotionAllowed: false };
    }
  }

  /**
   * 助手页步骤按钮回调：获取标题与摘要 / 识别表单 / 生成评论 / 填写表单。
   * 操作对象 = 当前激活标签页；rt.uiStatus / rt.manual 更新后 notify，由面板从快照渲染
   * （uiStatus.key 走 i18n 翻译，动态错误文本用 uiStatus.text 直显）。
   */
  async onStep(step, expectedTabId = null, operationId = '', expectedUrl = '', sourceUrl = '', expectedTargetUrl = '', expectedDocumentId = '') {
    if (expectedTargetUrl && projectId(expectedTargetUrl) !== projectId(this.taskConfig().targetUrl)) return { ok: false, error: '当前项目已改变' };
    if (!['checkForm', 'summarize', 'detectForm', 'prepareIdentity', 'genComment', 'fill'].includes(step)) return { ok: false, error: '未知步骤' };
    const tab = await this.activeTab();
    if (!tab || (expectedTabId != null && tab.id !== expectedTabId))
      return { ok: false, code: 'tab_changed', error: '当前标签页已切换，步骤已取消' };
    if (expectedUrl && tab.url !== expectedUrl && !expectedDocumentId)
      return { ok: false, code: 'page_changed', error: '网页发生了跳转，请重新读取后重试' };
    if (operationId && this.cancelledOperations.has(operationId)) return { ok: false, cancelled: true };
    const busyKey = `${tab.id}:${step}`;
    if (this.stepBusy.has(busyKey)) return { ok: false, error: '该步骤正在执行，请等待完成' };
    this.stepBusy.add(busyKey);
    const operation = { id: operationId, controller: new AbortController() };
    this.operations.set(busyKey, operation);
    const signal = operation.controller.signal;
    const check = () => { if (signal.aborted) throw new DOMException('操作已取消', 'AbortError'); };
    const verifyPage = async () => {
      const active = await this.activeTab();
      if (!active || active.id !== tab.id) {
        const error = new Error('当前标签页已切换，步骤已取消');
        error.code = 'tab_changed'; throw error;
      }
      if (!expectedDocumentId) return;
      const page = await abortable(this.pageState(tab.id), signal);
      if (page.documentId !== expectedDocumentId || page.pendingUrl || page.url?.split('#')[0] !== expectedUrl.split('#')[0]) {
        const error = new Error('网页发生了跳转或刷新，请重新读取后重试');
        error.code = 'page_changed'; throw error;
      }
      tab.url = page.url;
      if (page.title) tab.title = page.title;
    };
    try {
      await verifyPage();
      const rt = await abortable(this.bind(tab, signal, expectedDocumentId), signal);
      check();
      rt.operationId = operationId;
      await verifyPage();
      rt.sourceUrl = sourceUrl || rt.sourceUrl || tab.url;
      const st = getState();
      const cfg = this.taskConfig();
      if (expectedTargetUrl && projectId(expectedTargetUrl) !== projectId(cfg.targetUrl)) throw new Error('当前项目已改变');
      const url = tab.url;
      const m = rt.manual || {};
      // 步骤开始：先更新状态文案并广播，让面板立刻显示「进行中」
      const begin = async (key) => { check(); rt.uiStatus = { key }; await this.notify(['publishRuntime']); };
      const waitOptions={timeoutMs:LIMITS.publishFormWaitMs,verify:verifyPage,onWait:async(elapsed)=>{
        check();rt.uiStatus={key:'waitingForCommentForm',params:{seconds:Math.floor(elapsed/1000)}};await this.notify(['publishRuntime']);
      }};

      if (['summarize', 'genComment', 'fill','prepareIdentity'].includes(step) && !m.formValidated) {
        throw Object.assign(new Error('请先检测、识别并确认可填写的表单，再执行后续步骤'), { code: 'form_unavailable' });
      }
      if (['summarize', 'genComment'].includes(step) && m.formKind === 'profile') {
        throw new Error('资料页无需生成摘要或评论，请直接填写网址');
      }
      if (['summarize','genComment','fill','prepareIdentity'].includes(step)) requireCommentReview(m);
      if (['summarize','genComment'].includes(step)) requireArticleContext(m);
      if (step === 'checkForm') {
        rt.manual = { ...m, form: null, formValidated: false };
        await begin('asstCheckingForm');
        const { data, candidate } = await this.preflightForm(tab.id, signal, waitOptions);
        check();
        const commentLinks = await this.saveCommentLinkEvidence(rt.sourceUrl || url, data.commentLinks);
        check();
        const commentPolicy = bodyLinkEnabled({ ...m, commentLinks }) ? 'linked' : 'plain';
        rt.manual = { ...m, commentLinks, commentPolicy,
          ...(m.commentPolicy !== commentPolicy ? { comment: null, translation: '' } : {}), ...articleFields(m,data), form: null,
          formValidated: false, formKind: candidate.kind, frameId: candidate.frameId,
          candidateId: candidate.candidateId, documentId: candidate.documentId };
        rt.uiStatus = { key: 'asstCandidateLocated' };
      } else if (step === 'summarize') {
        // 获取标题与摘要：AI 按设置里的 summaryLang 输出，同时识别文章语言；展示到助手页（可复制）
        await begin('asstSummarizing');
        const art = await abortable(this.summarize(url, m.title, m.excerpt, signal), signal);
        check();
        rt.manual = { ...m, sumTitle: art.title, summary: art.summary, artLang: art.language, promotionAllowed: art.promotionAllowed === true,
          promotionBridge:art.promotionBridge || '',promotionContext:commentPromotionContext(cfg) };
        rt.uiStatus = { key: 'asstSumDone' };
      } else if (step === 'detectForm') {
        rt.manual = { ...m, form: null, formValidated: false };
        await begin('asstDetecting');
        const { data: d, candidate } = await this.preflightForm(tab.id, signal, waitOptions);
        const frameId = candidate.frameId || 0;
        let form;
        try {
          form = await detectForm({ formHtml: candidate.html, pageUrl: url, signal });
          if (!form || (!form.comment && !form.url)) throw new Error('未识别到评论框或网址字段');
        } catch (e) {
          check();
          if (candidate.kind === 'profile') throw e;
          addLog('ai', `表单识别失败，验证默认选择器：${e.message}`, 'warn', url);
          form = defaultForm();
        }
        if (candidate.kind === 'blog_comment' && candidate.commentSelector) form.comment = candidate.commentSelector;
        const valid = await abortable(this.frameCall(tab.id, frameId, 'validateForm',
          { form, candidateId: candidate.candidateId }, candidate.documentId), signal);
        check();
        if (!valid?.ok) {
          rt.manual = { ...m, form: null, formValidated: false };
          throw Object.assign(new Error(valid?.error || '未确认可填写的表单，已停止后续 AI 步骤'), { code: 'form_unavailable' });
        }
        const commentLinks = await this.saveCommentLinkEvidence(rt.sourceUrl || url, d.commentLinks);
        check();
        const formFields = { author: valid.hasAuthor, email: valid.hasEmail, website: valid.hasWebsite, other: valid.hasOtherInputs };
        if (valid.fields) Object.assign(form, valid.fields);
        const linked = bodyLinkEnabled({ ...m, commentLinks, formKind: candidate.kind, formValidated: true, formFields });
        form.linkMethod = candidate.kind === 'profile' ? 'website_field' : linked ? 'comment_body' : valid.hasWebsite ? 'website_field' : 'plain_text';
        const commentPolicy = linked ? 'linked' : 'plain';
        rt.manual = { ...m, commentLinks, commentPolicy,
          ...(m.commentPolicy !== commentPolicy ? { comment: null, translation: '' } : {}), ...articleFields(m,d),
          form, formFields, formValidated: true, formKind: candidate.kind, frameId,
          candidateId: candidate.candidateId, documentId: candidate.documentId };
        await this.reviewComments(rt,cfg,d.commentExamples || [],signal);
        await this.prepareIdentity(rt, cfg, signal);
        rt.uiStatus = { key: 'asstFormDone' };
        addLog('publish', `已定位并验证表单（留链方式：${form.linkMethod}）`, 'info', url);
      } else if (step === 'prepareIdentity') {
        const valid=await abortable(this.frameCall(tab.id,m.frameId || 0,'validateForm',{form:m.form,candidateId:m.candidateId,formFields:m.formFields},m.documentId),signal);
        if(!valid?.ok)throw Object.assign(new Error('表单已改变，请重新检测后再准备'),{code:'form_unavailable'});
        await begin('preparingPublishIdentity');
        await this.prepareIdentity(rt,cfg,signal);
      } else if (step === 'genComment') {
        // 只有评论框时默认正文留链，其他表单继续按已加载评论证据与用户开关决定。
        await begin('asstGenerating');
        const identity = await this.prepareIdentity(rt, cfg, signal);
        // 标题与摘要优先复用「获取标题与摘要」的缓存；没点过则自动生成一次（同样缓存，
        // 反复点「生成评论」换一条时不会重复总结）
        const art = (m.summary != null && m.sumTitle != null && typeof m.promotionAllowed === 'boolean' && m.promotionContext===commentPromotionContext(cfg))
          ? { title: m.sumTitle, summary: m.summary, language: m.artLang || '', promotionAllowed: m.promotionAllowed, promotionBridge:m.promotionBridge || '' }
          : await abortable(this.summarize(url, m.title, m.excerpt, signal), signal);
        const progress = await loadDailyProgress(cfg.projectId);
        const configuredAnchors = progress?.targets.find((row) => row.targetUrl === cfg.targetUrl)?.anchors || [];
        // 单评论框按用户要求始终提供带链接草稿，关联判断仅供写作参考，不作拦截。
        const requireBodyLink = isCommentOnlyForm(m) && bodyLinkRequested(m);
        const anchorText = art.promotionAllowed || requireBodyLink ? selectDailyAnchor(progress, cfg.targetUrl) : '';
        const linked = bodyLinkEnabled({ ...m, promotionAllowed: art.promotionAllowed === true });
        if (linked && isCommentOnlyForm(m) && !anchorText)
          throw new Error('请先在每日发布设置中，为当前目标页添加正文链接使用的锚文本');
        const comment = await generateComment(
          { url, title: art.title, text: art.summary },
          {
            targetUrl: cfg.targetUrl,
            anchorText, configuredAnchors, promotionAllowed: art.promotionAllowed === true, requireBodyLink, promotionBridge:art.promotionBridge || '', siteIntro: cfg.siteIntro,
            mainKeyword: cfg.mainKeyword,
            articleLang: art.language, linkMethod: linked ? 'comment_body' : 'plain_text', signal,
          },
        );
        addLog('ai', comment.includes('<a') ? '评论生成完成（正文内嵌链接）' : '评论生成完成（普通文本）', 'success', url);
        // 评论译文：仅展示给用户看（评论语言跟随文章，用户未必读得懂），不参与填表；
        // 文章语言与阅读语言一致时跳过；翻译失败不影响主流程
        let translation = '';
        const readLang = st.settings.summaryLang || 'zh';
        if (!langMatches(art.language, readLang)) {
          try {
            translation = await translateComment(comment, readLang, signal);
          } catch (e) {
            check();
            addLog('ai', `评论译文生成失败（不影响发布）：${e.message}`, 'warn', url);
          }
        }
        // 评论/译文/昵称/邮箱全部落进 rt.manual，由助手页从快照渲染（每个字段带复制按钮）
        check();
        rt.manual = { ...m, ...rt.manual, sumTitle: art.title, summary: art.summary, artLang: art.language, promotionAllowed: art.promotionAllowed === true,
          promotionBridge:art.promotionBridge || '',promotionContext:commentPromotionContext(cfg), comment, translation, identity, anchorText };
        rt.uiStatus = { key: 'asstCommentDone' };
      } else if (step === 'fill') {
        check();
      await verifyPage();
      if (st.publishRuntime !== rt || this.taskConfig().targetUrl !== cfg.targetUrl) throw new Error('项目或页面已改变，请重新准备');
        const rows = await idbGetAll('analysis');
        if (rows.some((r) => r.url === url && r.enabled === false)) throw new Error('该资源已失效，所有项目均已停用');
        // 评论与身份二选一即可填：个人主页类页面只需身份（昵称/邮箱/网址），没有评论框
        if (!m.comment && !m.identity) throw new Error('请先生成评论（或身份），再执行「自动填写表单」');
        await this.prepareIdentity(rt, cfg, signal);
        m.identity = rt.manual.identity;
        if (bodyLinkEnabled(m)) validateDailyAnchor(await loadDailyProgress(cfg.projectId), cfg.targetUrl, commentAnchor(m.comment, cfg.targetUrl));
        await begin('asstFilling');
        // 表单识别失败时用默认选择器兜底；仍填不进去可重试，或从助手页复制评论手动粘贴
        if (m.formKind === 'profile' && (!m.form || !m.form.url)) throw new Error('资料页未识别到可编辑的网址字段，不能自动填表');
        const form = m.form || defaultForm();
        check();
        await verifyPage();
        const current = await chrome.tabs.get(tab.id);
        if (current.url?.split('#')[0] !== url.split('#')[0]) throw new Error('页面已改变，请重新准备');
        const f = await abortable(this.frameCall(tab.id, m.frameId || 0, 'fill',
          { form, formFields: m.formFields, candidateId: m.candidateId, comment: m.comment, identity: m.identity, mode: 'semi', resourceUrl: url }, m.documentId), signal);
        check();
        if (!f || !f.ok) throw new Error((f && f.error) || '未知错误');
        addLog('publish', `表单已填入（正文:${f.filled.comment ? '✓' : '✗'} 昵称:${f.filled.author ? '✓' : '✗'} 邮箱:${f.filled.email ? '✓' : '✗'} 网址:${f.filled.website ? '✓' : '✗'}）`, 'info', url);
        // fill 成功后进入待确认阶段：面板允许人工记账/跳过，绝不由插件代点提交
        rt.stage = 'awaiting_review';
        rt.uiStatus = { key: m.formKind !== 'profile' && m.articleVerified === false ? 'identityFilledManualComment' : 'asstReady' };
      }
      check();
      await verifyPage();
      if (st.publishRuntime !== rt || this.taskConfig().targetUrl !== cfg.targetUrl) throw new Error('项目或页面已改变，请重新准备');
      await this.notify(['publishRuntime', 'logs']);
      return { ok: true };
    } catch (e) {
      if (signal.aborted) return { ok: false, cancelled: true };
      addLog('publish', `步骤执行失败：${e.message}`, 'error', tab.url);
      const rt = getState().publishRuntime;
      if (e.code === 'page_changed' && rt?.operationId === operationId) getState().publishRuntime = null;
      else if (rt && rt.resourceUrl === tab.url) {
        if(e.code==='comment_review_required')rt.stage='awaiting_brand_review';
        if (e.code === 'article_unavailable') rt.manual = {...rt.manual,articleVerified:false,excerpt:'',summary:null,sumTitle:null,comment:null,translation:'',anchorText:'',promotionAllowed:false};
        rt.uiStatus = { text: `步骤失败：${e.message}` };
      }
      await this.notify(['publishRuntime', 'logs']);
      return { ok: false, code: e.code, error: e.message };
    } finally {
      if (this.operations.get(busyKey) === operation) {
        this.operations.delete(busyKey);
        this.stepBusy.delete(busyKey);
      }
    }
  }

  /**
   * 助手页 Submit / Skip 回调：仅 awaiting_review（表单已填好待确认）可执行。
   * domain = 面板「定位同行网站」输入框的同行域名（Submit 成功时写进 published 记录；
   * 当前页面不在资源库中时也照常落库，同行域名即取此输入框，空则回落会话 refDomain）。
   */
  async onDecision(decision, domain, expectedTabId = null) {
    if (decision !== 'skip') return { ok: false, error: '插件不代替用户点击网页提交按钮' };
    const tab = await this.activeTab();
    if (expectedTabId != null && tab?.id !== expectedTabId)
      return { ok: false, error: '当前标签页已切换，操作已取消' };
    const rt = getState().publishRuntime;
    // 守卫拒绝必须给出具体原因并记日志：此前静默 {ok:false}，面板只能显示笼统的「超时/无响应」
    if (!tab || !rt || rt.resourceUrl !== tab.url || rt.stage !== 'awaiting_review') {
      const reason = !tab ? '当前标签页不是可操作的网页'
        : !rt ? '没有绑定的助手会话，请先执行「自动填写表单」'
        : rt.resourceUrl !== tab.url ? `当前标签页与绑定页面不一致（页面可能被重载/跳转，原绑定：${rt.resourceUrl}），请重新执行「自动填写表单」`
        : `当前不在待确认阶段（stage=${rt.stage}），请先执行「自动填写表单」`;
      addLog('publish', `Submit/Skip 被拒绝：${reason}`, 'warn', (tab && tab.url) || (rt && rt.resourceUrl) || '');
      await this.notify(['logs']);
      return { ok: false, error: reason };
    }
    const cfg = this.taskConfig();
    let submitted = false; // 提交成功标记：面板据此显示「备注」输入行

    if (decision === 'submit') {
      try {
        // 页面可能在填表后被重载过（WAF 校验/站点跳转）：提交前确保注入还在
        await this.injectAll(tab.id).catch(() => {});
        // 提交在表单所在框架执行（iframe 里的表单在对应框架提交）
        const frameId = (rt.manual && rt.manual.frameId) || 0;
        const s = await this.frameCall(tab.id, frameId, 'submit');
        if (s && s.ok) {
          const refDomain = (domain || '').trim() || rt.refDomain || '';
          // 探测提交结果：确认成功/需审核才计为已发布；失败/无法判定不写 published，留人工确认
          const cls = classifySubmitResult(await this.probeSubmitResult(tab.id, frameId, s));
          addLog('publish', `提交结果：${cls.status}（${cls.reason}）`, cls.status === 'failed' ? 'warn' : 'info', rt.resourceUrl);
          if (cls.status === 'ok' || cls.status === 'pending') {
            submitted = true;
            await this.markPublished(rt.resourceUrl, cfg.targetUrl, cfg.name, refDomain, cls.status, cls.reason);
            // 页面不在资源库（手动打开的资源页）时补录为 ready 资源，之后资源库/「换一个」都能用上
            await this.ensureAnalysisResource(rt.resourceUrl, refDomain);
            // 记下「上次发布」：助手页备注按钮的标记对象（与当前标签页解耦，之后随时可改备注）
            getState().lastPublish = {
              url: rt.resourceUrl,
              targetUrl: cfg.targetUrl,
              taskName: cfg.name,
              publishedAt: fmtDateTime(),
              status: cls.status,
              note: cls.status === 'pending' ? '有审核' : '',
            };
            rt.uiStatus = cls.status === 'pending' ? { key: 'asstSubmittedPending' } : { key: 'asstSubmitted' };
            // 已提交的评论作废：强制重新生成，避免页面刷新后误重复提交同一条
            rt.manual = { ...(rt.manual || {}), comment: null, translation: '', identity: null };
          } else {
            // 失败/无法判定：不写 published（避免「换一个」把它当已发布跳过），把结论告知人工
            addLog('publish', cls.status === 'failed'
              ? `✗ 提交后检测到失败：${cls.reason}（表单内容仍在页面上，可检查后重试）`
              : `？ 提交后无法确认结果：${cls.reason}（请到页面上确认；确认已发布可点「标注为已发过」，否则可重试 Submit）`,
              cls.status === 'failed' ? 'error' : 'warn', rt.resourceUrl);
            rt.uiStatus = cls.status === 'failed'
              ? { text: `提交后检测到失败：${cls.reason}；表单仍在页面上，可检查后重试 Submit（不会记为已发布）` }
              : { text: `提交后无法确认是否成功（${cls.reason}）：请到页面上确认；确认已发布请点「标注为已发过」，否则可重试 Submit` };
            await this.notify(['publishRuntime', 'logs']);
            return { ok: true };
          }
        } else {
          // 提交失败时表单已填好，保留 awaiting_review 让人工检查后再点 Submit 或手动提交
          addLog('publish', `✗ 提交失败：${(s && s.error) || '未知'}（表单内容仍在页面上，可检查后重试）`, 'error', rt.resourceUrl);
          rt.uiStatus = { text: `提交失败：${(s && s.error) || '未知'}，可直接在页面上检查后再点 Submit` };
          await this.notify(['publishRuntime', 'logs']);
          return { ok: true };
        }
      } catch (e) {
        addLog('publish', `✗ 提交异常：${e.message}`, 'error', rt.resourceUrl);
        rt.uiStatus = { text: `提交异常：${e.message}` };
        await this.notify(['publishRuntime', 'logs']);
        return { ok: true };
      }
    } else {
      addLog('publish', '⊘ 人工跳过', 'info', rt.resourceUrl);
      rt.uiStatus = { key: 'asstSkipped' };
    }

    try {
      // 表单高亮/链接标记可能在 iframe 里：全框架清理，恢复页面原样
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => window.__BCM_PUB__ && window.__BCM_PUB__.cleanup() });
    } catch { /* tab may be gone */ }

    // 停在当前页面，退回步骤阶段：可继续操作本页，或点「换一个」去下一条未发布资源
    rt.stage = 'awaiting_steps';
    await this.notify(['publishRuntime', 'lastPublish', 'logs']);
    return { ok: true, submitted };
  }

  /** 助手页「标记为无效资源」：把 analysis 表中当前激活标签页 url 的记录全部停用（enabled=false，数据保留）。不要求绑定会话，只认当前页面 */
  async markInvalid(expectedTabId, expectedUrl) {
    const tab = await this.activeTab();
    if (!tab) return { ok: false, error: '当前没有可操作的网页标签页' };
    if ((expectedTabId != null && tab.id !== expectedTabId) || (expectedUrl && tab.url !== expectedUrl))
      return { ok: false, error: '当前网页已切换，请重新确认要停用的资源' };
    const url = tab.url;
    try {
      const rows = await idbGetAll('analysis');
      const dirty = rows
        .filter((r) => r && r.url === url && r.enabled !== false)
        .map((r) => ({ ...r, enabled: false }));
      if (!dirty.length) return { ok: false, error: '当前网页未在资源库中，或已停用；请先确认网页地址' };
      await idbPutAll('analysis', dirty);
      addLog('publish', `已标记为无效资源（enabled=false，共 ${dirty.length} 条）`, 'info', url);
      const rt = getState().publishRuntime;
      if (rt && rt.resourceUrl === url) {
        rt.uiStatus = { key: 'asstInvalidMarked' };
        await this.notify(['publishRuntime', 'logs']);
      } else {
        await this.notify(['logs']);
      }
      return { ok: true, url, updated: dirty.length };
    } catch (e) {
      addLog('publish', `标记无效资源失败：${e.message}`, 'error', url);
      return { ok: false, error: e.message };
    }
  }

  async verifyResourceFromResult(url, status) {
    if (!['ok', 'pending'].includes(status)) return;
    const rows = (await idbGetAll('analysis')).filter((r) => samePageUrl(r.url, url));
    if (!rows.length) return;
    const annotations = { ...resourceAnnotationMap(rows).get(rows[0].url), verification: 'verified',
      ...(status === 'pending' ? { moderation: 'yes' } : {}), updatedAt: Date.now() };
    await idbPutAll('analysis', rows.map((r) => ({ ...r, annotations })));
  }

  /**
   * 助手页「标注为已发过」：不经提交流程，直接往 published 表补一条记录（主键 [url, targetUrl]），
   * 用于人工确认「这个页面以前发过了」的防重复。目标地址取「当前任务」（缺省回落设置里的身份网址），
   * 同行域名 = 面板「定位同行网站」输入框的值，空则回落会话 refDomain；已有同主键记录则拒绝覆盖。
   */
  async markAsPublished(domain, { resourceUrl, expectedTabId, expectedTargetUrl, requirePrepared = false, status = 'manual', note = '' } = {}) {
    const tab = await this.activeTab();
    if (!tab) return { ok: false, error: '当前没有可操作的网页标签页' };
    if (expectedTabId != null && tab.id !== expectedTabId)
      return { ok: false, error: '当前标签页已切换，未记录发布' };
    const cfg = this.taskConfig();
    if (expectedTargetUrl != null && cfg.targetUrl !== expectedTargetUrl)
      return { ok: false, error: '当前项目目标地址已改变，未记录发布' };
    if (!cfg.targetUrl) return { ok: false, error: '当前任务未配置目标地址，无法归档发布记录' };
    const rt = getState().publishRuntime;
    // 连续模式可能已跳到提交结果页：只允许登记当前会话绑定的原始资源页。
    // 若 URL 仍停在候选页，也允许用户亲自完成提交后再登记。
    const sourceUrl = resourceUrl || tab.url, url = pageUrl(sourceUrl);
    const project = !requirePrepared && resourceUrl && tab.url !== resourceUrl
      ? await idbGet('projects', cfg.projectId) : null;
    const remembered = project?.lastResourceUrl === sourceUrl && project?.lastTabId === tab.id;
    if (!url || (requirePrepared && ((rt?.sourceUrl || rt?.resourceUrl) !== sourceUrl || rt.stage !== 'awaiting_review'))
      || (resourceUrl && !requirePrepared && (rt?.sourceUrl || rt?.resourceUrl) !== resourceUrl && tab.url !== resourceUrl && !remembered))
      return { ok: false, error: '无法确认原资源页正在等待人工确认，请停止连续准备并核对后再记录' };
    // 网页点提交后若跳到了另一页，确认必须来自同一个专用标签；不接受用其他网页冒充结果页。
    if (requirePrepared && rt.tabId !== tab.id)
      return { ok: false, error: '原资源页所在标签已切换，未记录发布' };
    try {
      if (await idbGet('published', [url, cfg.targetUrl]))
        return { ok: false, error: '该页面与当前目标地址已有发布记录' };
      const refDomain = (domain || '').trim() || (rt && rt.resourceUrl === url ? rt.refDomain : '') || '';
      const previousAttempt = await idbGet('publishAttempts', [url, cfg.targetUrl]);
      const now = status === 'submitted' ? manualSubmissionTime(previousAttempt, rt, tab.id) : Date.now();
      const savedStatus = ['ok', 'pending', 'submitted'].includes(status) ? status : 'manual';
      const sameResource = rt && (rt.sourceUrl || rt.resourceUrl) === sourceUrl;
      const actualComment = previousAttempt && ['submitting','unknown','confirmed'].includes(previousAttempt.state)
        ? previousAttempt.commentText : sameResource ? rt.manual?.comment : '';
      const anchorText = commentAnchor(actualComment, cfg.targetUrl);
      // 已经发生的人工提交必须如实保存，不能因超额或改词而丢掉真实记录。
      if (anchorText) {
        try { validateDailyAnchor(await loadDailyProgress(cfg.projectId, now), cfg.targetUrl, anchorText); }
        catch (e) { addLog('publish', `人工提交锚文本超出计划：${e.message}`, 'warn', url); }
      }
      await idbUpdate('published', [url, cfg.targetUrl], (row) => {
        if (row) throw new Error('该页面与当前目标地址已有发布记录');
        return { url, targetUrl: cfg.targetUrl, projectId: cfg.projectId, targetDomain: refDomain,
          taskName: cfg.name || '', publishedAt: fmtDateTime(now), submittedAt: now, status: savedStatus,
          anchorText, backlinkCheck: newBacklinkCheck(now), comment: String(note || '').trim(),
          failReason: savedStatus === 'submitted' ? '人工确认已经提交，链接是否出现由后续回查判断' : '人工核对网页结果后确认' };
      });
      await this.verifyResourceFromResult(url, status);
      // 人工记录的发布结果同步到共享资源，项目结果仍按目标地址独立保存。
      getState().lastPublish = { url, targetUrl: cfg.targetUrl, taskName: cfg.name,
        projectId: cfg.projectId, submittedAt: now, publishedAt: fmtDateTime(now), status: savedStatus, note: String(note || '').trim() };
      if (rt && (rt.sourceUrl || rt.resourceUrl) === sourceUrl) {
        rt.stage = 'awaiting_steps';
        rt.manual = { ...(rt.manual || {}), comment: null, translation: '', identity: null };
        rt.uiStatus = { key: 'asstPublishedMarked' };
      }
      addLog('publish', '人工核对网页结果后标注为已发过（不触发网页提交）', 'info', url);
      await this.notify(['lastPublish', 'publishRuntime', 'logs']);
      return { ok: true };
    } catch (e) {
      addLog('publish', `标注为已发过失败：${e.message}`, 'error', url);
      return { ok: false, error: e.message };
    }
  }

  /**
   * 助手页「将当前资源添加到资源库」：手动把当前激活标签页补录进 analysis 表（结论 ready），
   * 与 Submit 成功后的补录同口径。同行网站域名 = 面板「定位同行网站」右侧输入框的值（必填，
   * 主键 [targetDomain, url] 无法缺省归档）；同 url 已有记录（任意同行域名）视为已在资源库，不重复添加。
   */
  async addCurrentResource(domain) {
    const tab = await this.activeTab();
    if (!tab) {
      return { ok: false, error: '当前没有可操作的网页标签页' };
    }
    const url = tab.url;
    const targetDomain = (domain || '').trim();
    if (!targetDomain) {
      return { ok: false, error: '请先在「定位同行网站」右侧输入框填写同行网站域名' };
    }
    try {
      const rows = await idbGetAll('analysis');
      if (rows.some((r) => r && r.url === url)) {
        return { ok: false, error: '该页面已在资源库中' };
      }
      await idbPut('analysis', { targetDomain, url, status: 'ready', reason: '手动添加（助手页按钮）', checkedAt: Date.now() });
      addLog('publish', `已手动添加进资源库（同行：${targetDomain}）`, 'info', url);
      const rt = getState().publishRuntime;
      if (rt && rt.resourceUrl === url) {
        rt.uiStatus = { key: 'asstResourceAdded' };
        await this.notify(['publishRuntime', 'logs']);
      } else {
        await this.notify(['logs']);
      }
      return { ok: true };
    } catch (e) {
      addLog('publish', `手动添加资源库失败：${e.message}`, 'error', url);
      return { ok: false, error: e.message };
    }
  }

  /**
   * 助手页「备注」：给上一次 Submit 成功的发布打标记（如「有审核」「失败」）。
   * 标记存在 chrome.storage.local 的 lastPublish 里（随快照下发展示），与当前标签页解耦——
   * 提交后跳到别的页面、甚至重开浏览器都能改；同时按记下的 [url, targetUrl] 尽力同步
   * published 表的 comment 字段（记录缺失或写失败不影响备注本身）。
   */
  async saveNote(note) {
    const lp = getState().lastPublish;
    if (!lp || !lp.url) return { ok: false, error: '还没有 Submit 成功的发布记录，无可备注的对象' };
    const text = String(note || '').trim();
    if (!text) return { ok: false, error: '备注内容为空' };
    getState().lastPublish = { ...lp, note: text };
    try {
      await idbUpdate('published', [lp.url, lp.targetUrl], (row) => row ? { ...row, comment: text } : row);
    } catch { /* published 表同步失败不影响备注保存 */ }
    addLog('publish', `上次发布备注已保存：${text}`, 'info', lp.url);
    await this.notify(['lastPublish', 'logs']);
    return { ok: true };
  }

  /**
   * 助手页「换一个」：把当前激活标签页导航到资源库中未发布过的下一条资源。
   * 口径与资源库一致：analysis 表命中结论（ready/captcha）且启用，且 published 表中
   * 对当前任务目标地址无记录；ready 优先于 captcha，同档按命中时间新→旧。
   */
  /** 资源页选中一条：不覆盖当前标签（可能是插件页面/用户正在看的网页），在新标签打开候选页。 */
  async openResource(url, refDomain, operationId = '') {
    if (operationId && this.cancelledOperations.has(operationId)) return { ok: false, cancelled: true };
    if (!/^https?:\/\//i.test(url || '')) return { ok: false, error: '资源网址无效' };
    this.pendingRef = { url, domain: refDomain || '' };
    const tab = await chrome.tabs.create({ url, active: true });
    if (operationId && this.cancelledOperations.has(operationId)) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      return { ok: false, cancelled: true };
    }
    await this.rememberResource(url, tab.id);
    addLog('publish', '已在新标签页打开候选资源', 'info', url);
    await this.notify(['logs']);
    return { ok: true, url, tabId: tab.id };
  }

  /** 连续准备只导航自己的标签；该标签暂时不在前台时先暂停，不覆盖其它标签。 */
  async navigateTo(url, refDomain, expectedTabId = null, operationId = '') {
    const tab = await this.activeTab();
    if (!tab || (expectedTabId != null && tab.id !== expectedTabId))
      return { ok: false, error: '当前标签页已切换，导航已取消' };
    if (!/^https?:\/\//i.test(url || '')) return { ok: false, error: '资源网址无效' };
    let timer;
    let previous = {};
    try {
      previous = await Promise.race([this.pageState(tab.id), new Promise((resolve) => { timer = setTimeout(() => resolve({}), LIMITS.publishNavigationProbeMs); })]);
    } catch { /* 页面不可读取时仍允许导航，使用旧 URL 拦截上一页 */ }
    finally { clearTimeout(timer); }
    if (operationId && this.cancelledOperations.has(operationId)) return { ok: false, cancelled: true };
    this.pendingRef = { url, domain: refDomain || '' };
    await chrome.tabs.update(tab.id, { url });
    await this.rememberResource(url, tab.id);
    addLog('publish', '已在当前标签页打开资源', 'info', url);
    await this.notify(['logs']);
    return { ok: true, url, tabId: tab.id, previousUrl: tab.url, previousDocumentId: previous.documentId || '' };
  }

  /** 批量准备清单：只读 IDB，不自动提交；明确任务目标后才允许排队。 */
  async batchCandidates() {
    const cfg = this.taskConfig(), target = cfg.targetUrl;
    if (!/^https?:\/\//i.test(target)) return { ok: false, error: '请先在「当前任务」填写有效的目标网址' };
    const [analysis, published, skips] = await Promise.all([
      idbGetAll('analysis'), idbGetAll('published'), idbGetAll('projectSkips'),
    ]);
    const skipped = new Set(skips.filter((r) => projectId(r.targetUrl) === projectId(target)).map((r) => r.url));
    const project = await idbGet('projects', cfg.projectId);
    const daily = project ? await loadDailyProgress(cfg.projectId) : null;
    if (daily) {
      const resources = [], seen = new Set(), ignored = new Set([...skips, ...published]
        .filter((r) => belongsToProject(r, cfg.projectId)).map((r) => pageUrl(r.url)));
      for (const t of daily.targets) {
        let left = Math.min(t.remaining, daily.remaining - resources.length);
        const candidates = selectPublishCandidates(analysis, published, t.targetUrl)
          .sort((a, b) => Number(b.url === project.lastResourceUrl) - Number(a.url === project.lastResourceUrl));
        for (const r of candidates) {
          if (left <= 0) break;
          if (seen.has(pageUrl(r.url)) || ignored.has(pageUrl(r.url))) continue;
          seen.add(pageUrl(r.url)); left--;
          resources.push({ url: r.url, targetDomain: r.targetDomain || '', type: r.type || 'blog_comment', targetUrl: t.targetUrl });
        }
      }
      return { ok: true, resources, dailyPlan: daily };
    }
    return { ok: true, resources: selectPublishCandidates(analysis, published, target)
      .filter((r) => !skipped.has(r.url))
      .sort((a, b) => Number(b.url === project?.lastResourceUrl) - Number(a.url === project?.lastResourceUrl))
      .map((r) => ({ url: r.url, targetDomain: r.targetDomain || '', type: r.type || 'blog_comment' })) };
  }

  async pickNext() {
    const tab = await this.activeTab();
    if (!tab) return { ok: false, error: '当前标签页不可导航' };
    const batch = await this.batchCandidates();
    if (!batch.ok) return batch;
    const candidates = batch.resources.filter((r) => r.url !== tab.url);
    if (!candidates.length) return { ok: false, error: '资源库中没有未发布过的资源了' };
    const url = candidates[0].url;
    this.pendingRef = { url, domain: candidates[0].targetDomain || '' };
    await chrome.tabs.update(tab.id, { url });
    await this.rememberResource(url, tab.id);
    addLog('publish', '换一个：已在当前标签页打开下一条未发布资源', 'info', url);
    await this.notify(['logs']);
    return { ok: true, url };
  }
}
