/** 本地回查队列：只打开普通博客页面，串行跨框架读取；Google 查询仅由面板打开。 */
import { idbGet, idbGetAll, idbUpdate } from '../lib/idb.js';
import { LIMITS, BACKLINK_SELECTORS, PUBLISH_SELECTORS } from '../lib/config.js';
import { pageUrl, relType, nextBacklinkCheck, applyBacklinkEvidence, sameBacklinkPage } from '../lib/backlink-log.js';
import { waitTabComplete } from '../lib/util.js';
import { getState, save } from '../lib/storage.js';

export function checkerConfig(targetUrl, commentText = '') {
  return { targetUrl, commentText, selectors: BACKLINK_SELECTORS, commentBodies: PUBLISH_SELECTORS.commentBody,
    quietMs: LIMITS.submissionQuietMs, maxMs: LIMITS.backlinkSettleMs };
}
export async function readFrames(tabId, targetUrl, commentText = '', settled = false) {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/backlink-checker.js'], injectImmediately: true });
  const config={...checkerConfig(targetUrl,commentText),frameNonce:crypto.randomUUID()};
  // 用浏览器窗口身份关联父子框架，不能用 iframe.src 与跳转后的 location.href 比较。
  await chrome.scripting.executeScript({target:{tabId,allFrames:true},injectImmediately:true,
    func:(nonce,wait)=>window.__BCM_CHECK__.announce(nonce,wait),args:[config.frameNonce,LIMITS.backlinkFrameHandshakeMs]});
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true },
    func: (cfg, wait) => wait ? window.__BCM_CHECK__.settled(cfg) : window.__BCM_CHECK__.read(cfg),
    args: [config, settled], injectImmediately: true });
  const frames = results.filter((r) => r.result?.ok);
  const top = frames.find((r) => r.frameId === 0);
  if (!top) throw new Error('无法读取主页面，保留上次检查结果');
  return { frames, top };
}
export function mergeFrameCheck({ frames, top }) {
  const links = frames.flatMap((f) => f.result.links.map((a) => ({ ...a, frameId: f.frameId, frameUrl: f.result.url })));
  // iframe 尚未加载或没有注入结果时，不把缺失的结果冒充 hidden。
  const missingFrame = frames.some((f) => (f.result.frameRefs || []).some((token) => !token || !frames.some((other) => other.result.frameToken === token)));
  if (!links.length && frames.some((f) => f.result.ready === false || f.result.settleTimedOut))
    throw new Error('页面或评论框架尚未加载完整，无法确认链接是否存在');
  if (!links.length && frames.some((f) => f.result.unavailable)) throw new Error('页面有登录、验证码或访问限制，无法确认链接是否存在');
  if (!links.length && missingFrame) throw new Error('部分评论框架尚未加载或无法读取，请人工展开后重查');
  return { status: links.length ? 'visible' : 'hidden', relType: relType(links.map((a) => a.rel)),
    pageIndexable: top.result.pageIndexable, links: links.slice(0, 50) };
}
export function ownsCheckTab(worker,tab,sessionToken) {
  return !!sessionToken && worker?.sessionToken===sessionToken && !!tab && sameBacklinkPage(tab.pendingUrl || tab.url,worker.url);
}
export class BacklinkChecks {
  constructor(notify) { this.notify = notify; this.queue = new Map(); this.running = false; this.disposed = false; }
  due() {
    if (this.disposed) return Promise.resolve();
    if (this.scanning) return this.scanTask;
    this.scanTask = this.scanDue();
    return this.scanTask;
  }
  async scanDue() {
    this.scanning = true;
    getState().backlinkScheduler = { startedAt: Date.now(), finishedAt: 0, error: '' };
    try {
      await save('backlinkScheduler');
      const rows = await idbGetAll('published');
      for (let r of rows) {
        if (this.disposed) break;
        if (r.backlinkCheck && r.backlinkCheck.scheduleVersion !== 2) {
          r = await idbUpdate('published', [r.url, r.targetUrl], (row) => row?.backlinkCheck ? { ...row, backlinkCheck: {
            ...row.backlinkCheck, ...nextBacklinkCheck(row.backlinkCheck, row.backlinkCheck.checkedAt || row.backlinkCheck.publishedAt),
            ...(row.backlinkCheck.manualRequested ? { nextCheckAt: Date.now() } : {}),
            everVisible: !!row.backlinkCheck.everVisible || row.backlinkCheck.status === 'visible' } } : row);
        }
        if (r?.backlinkCheck?.nextCheckAt && r.backlinkCheck.nextCheckAt <= Date.now()) this.enqueue(r.url, r.targetUrl, !r.backlinkCheck.manualRequested);
      }
      getState().backlinkScheduler.finishedAt = Date.now();
    } catch (e) {
      getState().backlinkScheduler.error = e.message;
      throw e;
    } finally {
      this.scanning = false;
      if (!this.disposed) await save('backlinkScheduler');
    }
  }
  enqueue(url, targetUrl, automatic = false) {
    if (this.disposed) return;
    const key = JSON.stringify([url, targetUrl]);
    if (!this.queue.has(key)) this.queue.set(key, { url, targetUrl, automatic });
    void this.drain();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      const abandoned = getState().backlinkWorker;
      if (abandoned) {
        await this.closeWorker(abandoned);
        getState().backlinkWorker = null; await save('backlinkWorker');
      }
      while (this.queue.size && !this.disposed) {
        const [key, job] = this.queue.entries().next().value;
        // 执行期间保留 key，连点重查合并，不创建重复记录。
        this.currentJob = job;
        try { this.currentTask = this.check(job); await this.currentTask; } catch { /* check 内保存错误，下一次到期重试 */ }
        this.currentJob = null;
        this.queue.delete(key);
      }
    } finally { this.running = false; }
  }
  async check({ url, targetUrl, automatic }) {
    const key = [url, targetUrl], record = await idbGet('published', key);
    if (!record?.backlinkCheck) return;
    let tab;
    try {
      // 防止人为存入 Google URL 后被后台加载；仅人工 site: 按钮可打开搜索页。
      const destination = new URL(url);
      if (/(^|\.)google\.[a-z.]+$/.test(destination.hostname)) throw new Error('不自动检查 Google 页面');
      if (!pageUrl(url)) throw new Error('资源网址无效');
      tab = await chrome.tabs.create({ url, active: false });
      getState().backlinkWorker = { tabId: tab.id, url, targetUrl, sessionToken: await this.sessionToken() }; await save('backlinkWorker');
      if (this.disposed) return;
      if (!await waitTabComplete(tab.id, LIMITS.navTimeoutMs)) throw new Error('回查页面加载超时');
      const result = await readFrames(tab.id, targetUrl, '', true);
      if (!sameBacklinkPage(result.top.result.url,url)) throw new Error('回查页面发生跳转，请人工核对原文章');
      const evidence = mergeFrameCheck(result), now = Date.now();
      if (this.disposed) return;
      await idbUpdate('published', key, (row) => {
        if (!row?.backlinkCheck) return row;
        return { ...row, backlinkCheck: applyBacklinkEvidence(row.backlinkCheck, evidence, now, automatic) };
      });
    } catch (e) {
      if (!this.disposed) await idbUpdate('published', key, (row) => row?.backlinkCheck ? { ...row, backlinkCheck: { ...row.backlinkCheck,
        error: e.message, lastAttemptAt: Date.now(), nextCheckAt: Date.now() + LIMITS.backlinkErrorRetryMs } } : row);
    } finally {
      if (tab && getState().backlinkWorker?.tabId===tab.id) await this.closeWorker(getState().backlinkWorker);
      if (getState().backlinkWorker?.tabId === tab?.id) { getState().backlinkWorker=null;await save('backlinkWorker'); }
      if (!this.disposed) await this.notify([]);
    }
  }
  async shutdown() {
    this.disposed = true; this.queue.clear();
    await this.scanTask?.catch(()=>{});
    const worker = getState().backlinkWorker;
    if (worker) await this.closeWorker(worker);
    await this.currentTask?.catch(()=>{});
  }
  async sessionToken() {
    const session = chrome.storage.session;
    if (!session) return 'test-session';
    const key='bcm-backlink-session', data=await session.get(key);
    if (data[key]) return data[key];
    const token=crypto.randomUUID();await session.set({[key]:token});return token;
  }
  async closeWorker(worker) {
    const token=await this.sessionToken();
    const tab=await chrome.tabs.get(worker.tabId).catch(()=>null);
    if (ownsCheckTab(worker,tab,token)) await chrome.tabs.remove(tab.id).catch(()=>{});
  }
}
