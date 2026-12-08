import { bodyLinkEnabled } from '../lib/workflow.js';
/** 提交接续：显式批次授权、持久提交锁、跨导航只读探测。未知结果绝不重投。 */
import { getState, save, addLog } from '../lib/storage.js';
import { idbGet, idbGetAll, idbPut, idbUpdate } from '../lib/idb.js';
import { pageUrl, canSubmit, countSubmission, newBacklinkCheck } from '../lib/backlink-log.js';
import { LIMITS, SUBMIT_HINTS } from '../lib/config.js';
import { fmtDateTime, sleep } from '../lib/util.js';
import { readFrames, checkerConfig } from './backlink-checks.js';
import { localDay, loadDailyProgress, validateDailyAnchor, commentAnchor } from '../lib/daily-plan.js';

export function receiptResult(frames, attempt) {
  const messages = frames.flatMap((f) => f.result.messages.filter((s) => !(attempt.baselineMessages || []).includes(s)));
  for (const status of ['failed', 'pending', 'ok']) {
    const reason = messages.find((s) => SUBMIT_HINTS[status].some((hint) => s.toLowerCase().includes(hint)));
    if (reason) return { status, reason };
  }
  const matches = frames.reduce((n, f) => n + f.result.matches.length, 0);
  if (matches > attempt.baselineMatches) return { status: 'ok', reason: '已加载评论区出现本次评论' };
  return null;
}

/** 自动模式需要本次回显或文档切换证据；单纯点击后的静默不能证明实际提交。 */
export function hasSubmissionResponse({ frames, top }, attempt, receipt = receiptResult(frames, attempt)) {
  if (receipt && ['ok', 'pending'].includes(receipt.status)) return true;
  if (attempt.pageDocumentId && top.documentId && attempt.pageDocumentId !== top.documentId) return true;
  const submittedFrame = frames.find((f) => f.frameId === attempt.frameId);
  return !!(attempt.documentId && submittedFrame?.documentId && attempt.documentId !== submittedFrame.documentId);
}

export class Submissions {
  constructor(publish, checks, notify) { this.publish = publish; this.checks = checks; this.notify = notify; this.monitoring = new Set(); this.armBusy = false; this.pending = new Set(); this.disposed = false; }
  track(task) { this.pending.add(task); return task.finally(()=>this.pending.delete(task)); }
  arm(msg) { if(this.disposed)return Promise.reject(new Error('数据正在清理'));return this.track(this.armInner(msg)); }
  clicked(msg,sender) { if(this.disposed)return Promise.resolve({ok:false});return this.track(this.clickedInner(msg,sender)); }
  finish(...args) { if(this.disposed)return Promise.resolve();return this.track(this.finishInner(...args)); }
  async start(mode, limit) {
    if (!['manual', 'auto'].includes(mode) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('发布模式或本轮条数无效（1–100）');
    const st = getState(), cfg = this.publish.taskConfig(), targetUrl = cfg.targetUrl;
    if (!targetUrl) throw new Error('请先选择发布项目');
    if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting')) throw new Error('上一条仍在提交，请等待结果');
    await this.stop();
    if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting')) throw new Error('上一条已经点击提交，请先等待结果');
    const daily = await loadDailyProgress(cfg.projectId || targetUrl);
    if (daily && !daily.remaining) throw new Error('今日计划已完成，请先调整每日发布设置');
    st.settings.publishMode = mode; st.settings.publishLimit = limit;
    st.publishBatch = { id: crypto.randomUUID(), targetUrl, mode, limit: daily ? Math.min(limit, daily.remaining) : limit,
      ...(daily ? { projectId: daily.projectId, date: daily.date, targetUrls: daily.targets.map((r) => r.targetUrl) } : {}),
      completed: 0, counted: [], active: true, reason: '' };
    await this.notify(['settings', 'publishBatch']);
    return { ok: true };
  }
  async stop(reason = '') {
    const st = getState();
    if (st.publishBatch) st.publishBatch = { ...st.publishBatch, active: false, reason };
    for (const a of await idbGetAll('publishAttempts')) if (a.state === 'armed') {
      await this.cancelAttempt(a);
    }
    await this.notify(['publishBatch']);
    return { ok: true };
  }
  async armInner(msg) {
    if (this.armBusy) throw new Error('正在设置本条提交监听，请稍候');
    this.armBusy = true;
    let attempt;
    try {
      const st = getState(), batch = st.publishBatch, rt = st.publishRuntime, cfg = this.publish.taskConfig();
      if (!canSubmit(batch, cfg.targetUrl, cfg.projectId || cfg.targetUrl) || msg.batchId !== batch.id) throw new Error('本轮已停止或已达到发布上限');
      if (batch.projectId) {
        const daily = await loadDailyProgress(batch.projectId);
        if (batch.date !== localDay() || !daily?.remaining || !daily.targets.some((r) => r.targetUrl === cfg.targetUrl && r.remaining > 0))
          throw new Error('当天计划已完成或日期已改变，请重新开始');
      }
      const tab = await this.publish.activeTab();
      if (!rt || !tab || tab.id !== msg.tabId || rt.tabId !== tab.id || rt.stage !== 'awaiting_review'
        || rt.operationId !== msg.operationId || !rt.manual?.formValidated || tab.url !== rt.resourceUrl) throw new Error('当前页面或表单未就绪，请重新准备');
      if (rt.manual.formKind !== 'profile' && rt.manual.articleVerified === false)
        throw new Error('本条需要自行填写评论，请在网页手动提交后确认，不启用自动提交或接续监听');
      const url = pageUrl(rt.sourceUrl || rt.resourceUrl), key = [url, cfg.targetUrl];
      if ((await idbGetAll('publishAttempts')).some((a) => a.state === 'submitting')) throw new Error('上一条仍在提交，请等待结果');
      const previous = await idbGet('publishAttempts', key);
      if (await idbGet('published', key)) throw new Error('本条已经有发布记录，未再次提交');
      if (previous && ['submitting', 'unknown', 'confirmed', 'failed'].includes(previous.state)) throw new Error('本条已有提交尝试，请人工核对结果；未重复提交');
      if (previous?.state === 'armed' && previous.batchId === batch.id && previous.operationId === rt.operationId
        && previous.commentText === (rt.manual.comment || '')) return { ok: true, attempt: previous };
      if (previous?.state === 'armed') {
        await this.cancelAttempt(previous);
        if ((await idbGet('publishAttempts',key))?.state==='submitting') throw new Error('重填前本条已点击提交，请先等待结果');
      }
      const data = await this.publish.detectAll(tab.id);
      if (batch.mode === 'auto' && (data?.hasCaptcha || data?.loginRequired)) throw new Error('网页含验证码或登录要求，请人工处理后使用人工提交模式');
      const anchorText = commentAnchor(rt.manual.comment, cfg.targetUrl);
      const anchorProgress = await loadDailyProgress(cfg.projectId || cfg.targetUrl);
      const anchorTarget = anchorProgress?.targets.find((r) => r.targetUrl === cfg.targetUrl);
      const configuredAnchor = !!anchorTarget?.anchors?.length;
      if (bodyLinkEnabled(rt.manual))
        validateDailyAnchor(anchorProgress, cfg.targetUrl, anchorText);
      const before = await readFrames(tab.id, cfg.targetUrl, rt.manual.comment || '');
      if (this.disposed || !canSubmit(st.publishBatch, cfg.targetUrl, cfg.projectId || cfg.targetUrl) || st.publishBatch.id !== batch.id || st.publishRuntime !== rt) throw new Error('本轮或页面已改变，未监听或点击提交');
      attempt = { id: crypto.randomUUID(), url, targetUrl: cfg.targetUrl, taskName: cfg.name,
        projectId: cfg.projectId || cfg.targetUrl,
        targetDomain: rt.refDomain || '', tabId: tab.id, frameId: rt.manual.frameId || 0,
        documentId: rt.manual.documentId, pageDocumentId: rt.pageDocumentId, operationId: rt.operationId,
        batchId: batch.id, mode: batch.mode, state: 'armed', armedAt: Date.now(),
        anchorText, commentText: rt.manual.comment || '', baselineMessages: before.frames.flatMap((f) => f.result.messages),
        baselineOtherFrames: before.frames.filter((f)=>f.frameId !== (rt.manual.frameId || 0)).reduce((n,f)=>n+f.result.matches.length,0),
        baselineMatches: before.frames.reduce((n,f) => n + f.result.matches.length, 0) };
      await idbPut('publishAttempts', attempt);
      const watch = await this.publish.frameCall(tab.id, attempt.frameId, 'watchSubmission', { id: attempt.id, expectedAnchor: configuredAnchor && bodyLinkEnabled(rt.manual) ? anchorText : '', targetUrl: cfg.targetUrl, checker:checkerConfig(cfg.targetUrl,rt.manual.comment || '') }, attempt.documentId);
      if (!watch?.ok) throw new Error(watch?.error || '无法监听本条提交');
      if (batch.mode === 'auto') {
        const current = await this.publish.activeTab();
        if (!canSubmit(st.publishBatch, cfg.targetUrl, cfg.projectId || cfg.targetUrl) || current?.id !== tab.id || current.url !== rt.resourceUrl) throw new Error('本轮已停止或网页已切换，未点击提交');
        // 先持久化再点击：即使导航关闭消息通道或 SW 被回收，也绝不再次发起点击。
        attempt = await idbUpdate('publishAttempts', key, (row) => row?.id === attempt.id && row.state === 'armed'
          ? { ...row, state: 'submitting', clickedAt: Date.now() } : row);
        if (!attempt || !['submitting','confirmed'].includes(attempt.state)) throw new Error('本条监听已停止，未点击提交');
        if (attempt.state === 'confirmed') return { ok: true, attempt };
        if (!canSubmit(st.publishBatch, cfg.targetUrl, cfg.projectId || cfg.targetUrl) || st.publishBatch.id !== batch.id) {
          await this.finish(attempt, 'unknown', '提交准备期间已停止，请人工核对，未重复点击'); return { ok: true };
        }
        try {
          const result = await this.publish.frameCall(tab.id, attempt.frameId, 'submitPrepared', { id: attempt.id }, attempt.documentId);
          if (result && !result.ok) { await this.finish(attempt, result.uncertain ? 'unknown' : 'failed', result.error); return { ok: true }; }
        } catch { /* 点击可能已导致原文档卸载：继续探测，绝不重发 */ }
        void this.monitor(attempt);
      }
      await this.notify([]);
      return { ok: true, attempt };
    } catch (e) {
      if (attempt?.state === 'armed') {
        await this.cancelAttempt(attempt);
      }
      await this.stop(e.message); throw e;
    } finally { this.armBusy = false; }
  }
  invalid(msg,sender) { if(this.disposed)return Promise.resolve({ok:false});return this.track(this.invalidInner(msg,sender)); }
  async invalidInner(msg, sender) {
    const a = (await idbGetAll('publishAttempts')).find((r) => r.id === msg.id);
    if (!a || a.state !== 'armed' || a.tabId !== sender.tab?.id || a.frameId !== sender.frameId
      || (a.documentId && a.documentId !== sender.documentId)) return { ok: false };
    const st = getState(), rt = st.publishRuntime;
    if (st.publishBatch?.id !== a.batchId || rt?.operationId !== a.operationId) return { ok: false };
    const reason = '网页中的正文锚文本已改变，请重新生成并填表；未提交';
    rt.uiStatus = { text: reason };
    await this.stop(reason); await this.notify(['publishRuntime']);
    return { ok: true };
  }
  async clickedInner(msg, sender) {
    const a = (await idbGetAll('publishAttempts')).find((r) => r.id === msg.id);
    if (!a || a.tabId !== sender.tab?.id || a.frameId !== sender.frameId || (a.documentId && sender.documentId !== a.documentId)) return { ok: false };
    // 页面点击与“停止/关闭侧栏”可能并发。取消监听不代表已经发出的网页请求被取消，
    // 同一 token 的迟到通知仍须接管；事务内转移，禁止旧取消快照覆盖 submitting。
    const attempt = await idbUpdate('publishAttempts', [a.url,a.targetUrl], (current) => {
      if (current?.id !== a.id || !['armed','cancelled','submitting'].includes(current.state)) return current;
      const when = Number(msg.clickedAt), clickedAt = when >= current.armedAt && when <= Date.now() + 1000 ? when : Date.now();
      if (current.state === 'submitting' && current.clickObserved) return current;
      return { ...current, state: 'submitting', clickedAt: current.state==='submitting' && !Number.isFinite(when) ? current.clickedAt : clickedAt, clickObserved:true,
        ...(typeof msg.commentText==='string' ? {commentText:msg.commentText.slice(0,20000)} : {}),
        ...(Number.isInteger(msg.baselineMatches) ? {baselineMatches:(current.baselineOtherFrames || 0)+msg.baselineMatches} : {}) };
    });
    if (attempt?.id !== a.id || attempt.state !== 'submitting') return { ok: false };
    await this.notify([]); void this.monitor(attempt);
    return { ok: true };
  }
  async monitor(attempt) {
    // 写历史后、写尝试状态前被回收时，按已落盘的提交记录收尾，不再依赖网页。
    if (await idbGet('published', [attempt.url, attempt.targetUrl])) {
      await this.finish(attempt, 'submitted', '恢复已保存的提交记录'); return;
    }
    // 人工模式只记录点击事实，由侧栏“已提交”确认后再继续，不等待外链或审核提示。
    if (attempt.mode === 'manual') return;
    if (this.monitoring.has(attempt.id)) return;
    this.monitoring.add(attempt.id);
    try {
      while (!this.disposed && Date.now() - attempt.clickedAt < LIMITS.submissionTimeoutMs) {
        await sleep(LIMITS.submissionPollMs);
        const current = await idbGet('publishAttempts', [attempt.url, attempt.targetUrl]);
        if (current?.id !== attempt.id || current.state !== 'submitting') return;
        attempt = current; // 吸收真实点击时捕获的正文、基线和时间，不能沿用点击前快照
        try {
          const tab = await chrome.tabs.get(attempt.tabId);
          if (!/^https?:/.test(tab.url || '') || tab.status === 'loading') continue;
          const result = await readFrames(attempt.tabId, attempt.targetUrl, attempt.commentText);
          if (new URL(result.top.result.url).hostname.replace(/^www\./,'') !== new URL(attempt.url).hostname.replace(/^www\./,'')) continue;
          const receipt = receiptResult(result.frames, attempt);
          const quiet = result.frames.every((f) => !f.result.lastMutation || Date.now() - f.result.lastMutation >= LIMITS.submissionQuietMs);
          if (receipt?.status === 'failed') { await this.finish(attempt, 'failed', receipt.reason); return; }
          if (hasSubmissionResponse(result, attempt, receipt) && Date.now() - attempt.clickedAt >= LIMITS.submissionQuietMs
            && quiet && result.frames.every((f) => f.result.ready && !f.result.unavailable)) {
            await this.finish(attempt, 'submitted', '网页已完成回显且未发现明确错误，链接留存交给定时回查'); return;
          }
        } catch { /* 刷新期间注入可能失败，下次重新注入 */ }
      }
      await this.finish(attempt, 'unknown', '提交后未得到明确结果，已暂停；请核对原页，未重复提交');
    } catch (e) {
      await this.finish(attempt, 'unknown', `提交探测中断：${e.message}`);
    } finally { this.monitoring.delete(attempt.id); }
  }
  async finishInner(attempt, status, reason, evidence = null) {
    const key = [attempt.url, attempt.targetUrl], existing = await idbGet('publishAttempts', key);
    if (existing?.id !== attempt.id || ['confirmed', 'failed', 'unknown'].includes(existing.state)) return;
    attempt = { ...attempt, ...existing, clickedAt:existing.clickedAt || attempt.clickedAt };
    const anchorText = commentAnchor(attempt.commentText, attempt.targetUrl);
    const st = getState(), accepted = ['ok', 'pending', 'submitted'].includes(status);
    if (accepted) {
      status = 'submitted';
      const check = newBacklinkCheck(attempt.clickedAt);
      await idbUpdate('published', key, (row) => row || { url: attempt.url, targetUrl: attempt.targetUrl,
        projectId: attempt.projectId || attempt.targetUrl, submittedAt: attempt.clickedAt, anchorText,
        taskName: attempt.taskName, targetDomain: attempt.targetDomain, publishedAt: fmtDateTime(attempt.clickedAt),
        status, failReason: reason, comment: '', backlinkCheck: check });
      await this.publish.verifyResourceFromResult(attempt.url, status);
      st.publishBatch = countSubmission(st.publishBatch, attempt);
      st.lastPublish = { url: attempt.url, targetUrl: attempt.targetUrl, projectId: attempt.projectId || attempt.targetUrl,
        taskName: attempt.taskName, publishedAt: fmtDateTime(attempt.clickedAt), status, note: '' };
    } else {
      if (st.publishBatch?.id === attempt.batchId) st.publishBatch = { ...st.publishBatch, active: false, reason };
    }
    await idbPut('publishAttempts', { ...attempt, state: accepted ? 'confirmed' : status, result: status, reason, finishedAt: Date.now() });
    if (st.publishRuntime?.operationId === attempt.operationId) {
      st.publishRuntime.stage = accepted ? 'awaiting_steps' : 'awaiting_review';
      if (accepted) st.publishRuntime.manual = { ...st.publishRuntime.manual, comment: null, translation: '', identity: null };
    }
    addLog('publish', `提交结果：${status}（${reason}）`, accepted ? 'info' : 'warn', attempt.url);
    await this.notify(['publishBatch', 'publishRuntime', 'lastPublish', 'logs']);
    if (accepted) void this.checks.due();
  }
  async recover() {
    // 重启不自动启动新发布；已点击的本条只恢复探测，永不恢复点击。
    await this.stop('浏览器已重启，请显式开始新一轮');
    for (const a of await idbGetAll('publishAttempts')) if (a.state === 'submitting') {
      if (await idbGet('published', [a.url, a.targetUrl])) await this.finish(a, 'submitted', '恢复已保存的提交记录');
      else if (a.mode === 'manual') await this.finish(a, 'unknown', '浏览器重启前的人工提交尚未确认，请核对原页；未重复提交');
      else void this.monitor(a);
    }
  }
  async cancelArmed(tabId, operationId) {
    for (const a of await idbGetAll('publishAttempts')) if (a.state === 'armed' && a.tabId === tabId && (!operationId || a.operationId === operationId)) {
      await this.cancelAttempt(a);
    }
  }
  async cancelAttempt(a) {
    const current = await idbUpdate('publishAttempts', [a.url,a.targetUrl], (row) => row?.id === a.id && row.state === 'armed'
      ? { ...row, state: 'cancelled', cancelledAt: Date.now() } : row);
    if (current?.id !== a.id || current.state !== 'cancelled') return;
    const result = await this.publish.frameCall(a.tabId,a.frameId,'disarmSubmission',null,a.documentId).catch(()=>null);
    if (result?.clickedAt) await this.clicked({id:a.id,...result}, {tab:{id:a.tabId},frameId:a.frameId,documentId:a.documentId});
  }
  async shutdown() {
    this.disposed = true;
    await this.stop('已清理数据');
    while(this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
