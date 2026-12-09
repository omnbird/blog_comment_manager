/**
 * PublishAssistant 纯逻辑测试：Submit 成功后的落库行为 + 助手页手动补录。
 * 口径：markPublished 写 published 表（含 targetDomain 同行域名）；ensureAnalysisResource
 * 把不在资源库（analysis 表）的页面补录为 ready 资源（按同行域名归档），同 url 已有记录
 * （任意同行域名）或缺少同行域名时跳过；addCurrentResource（「将当前资源添加到资源库」按钮）
 * 同口径补录当前激活标签页，同行域名必填（取「定位同行网站」输入框），已在资源库则拒绝；
 * markAsPublished（「标注为已发过」按钮）直接往 published 表补记录，目标地址取当前任务
 * （缺省回落设置里的身份网址），同主键已有记录或目标地址为空时拒绝。
 * 打内存版 IndexedDB / chrome.storage / chrome.tabs 最小桩。
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { installIdbStub } from './stubs.mjs';
import {commentPromotionContext} from '../extension/lib/article-context.js';

installIdbStub();

// ---------- 内存版 chrome.storage 最小桩（addLog/save 不落到真实存储） ----------
const storeData = {};
// addCurrentResource 取当前激活标签页：用可变桩模拟（默认一个可注入网页）
let activeTabUrl = 'https://active-tab.com/post';
let openedTab = null;
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => (k in storeData ? { [k]: storeData[k] } : {}),
      set: async (obj) => { Object.assign(storeData, obj); },
      remove: async (k) => { delete storeData[k]; },
    },
  },
  tabs: {
    query: async () => (activeTabUrl ? [{ id: 1, url: activeTabUrl }] : []),
    create: async (args) => { openedTab = args; return { id: 2, ...args }; },
  },
};

let PublishAssistant, selectPublishCandidates, idbGet, idbGetAll, idbPutAll, getState;

before(async () => {
  const {LIMITS}=await import('../extension/lib/config.js');LIMITS.publishFormWaitMs=0;
  ({ PublishAssistant, selectPublishCandidates } = await import('../extension/background/publish.js'));
  ({ idbGet, idbGetAll, idbPutAll } = await import('../extension/lib/idb.js'));
  ({ getState } = await import('../extension/lib/storage.js'));
});

const assistant = () => { const a=new PublishAssistant(async()=>{});a.injectAll=async()=>{};return a; };

test('选择资源：即使当前是插件页面也在新标签打开，不覆盖原标签', async () => {
  activeTabUrl = '';
  openedTab = null;
  const a = assistant();
  assert.deepEqual(await a.openResource('chrome://settings', 'peer.com'), { ok: false, error: '资源网址无效' });
  assert.equal(openedTab, null);
  assert.deepEqual(await a.openResource('https://blog.example/post', 'peer.com'),
    { ok: true, url: 'https://blog.example/post', tabId: 2 });
  assert.deepEqual(openedTab, { url: 'https://blog.example/post', active: true });
  assert.deepEqual(a.pendingRef, { url: 'https://blog.example/post', domain: 'peer.com' });
  activeTabUrl = 'https://active-tab.com/post';
});

test('批量候选：按当前目标去重、只取启用且未发布资源、ready 优先', () => {
  const a = [
    { url: 'https://a.com/x', targetDomain: 'a.com', status: 'captcha', checkedAt: 30 },
    { url: 'https://b.com/x', targetDomain: 'b.com', status: 'ready', checkedAt: 1 },
    { url: 'https://b.com/x', targetDomain: 'c.com', status: 'ready', checkedAt: 5 },
    { url: 'https://c.com/x', status: 'ready', enabled: false },
    { url: 'https://d.com/x', status: 'no_form' },
  ];
  const pub = [{ url: 'https://b.com/x', targetUrl: 'https://mine.com' }];
  const originalOrder = a.map((r) => r.url);
  assert.deepEqual(selectPublishCandidates(a, pub, 'https://mine.com').map((r) => r.url), ['https://a.com/x']);
  assert.deepEqual(a.map((r) => r.url), originalOrder); // 纯筛选不能改 IDB 返回数组顺序
  assert.deepEqual(selectPublishCandidates(a, pub, 'https://another.com').map((r) => r.url),
    ['https://b.com/x', 'https://a.com/x']);
  assert.deepEqual(selectPublishCandidates(a, pub, ''), []);
});

test('批量候选：同一 URL 任一归档停用则全停用，重复归档取 ready 优先', () => {
  const a = [
    { url: 'https://dup.com/x', targetDomain: 'z.com', status: 'captcha', checkedAt: 5 },
    { url: 'https://dup.com/x', targetDomain: 'a.com', status: 'ready', checkedAt: 1 },
    { url: 'https://off.com/x', targetDomain: 'a.com', status: 'ready' },
    { url: 'https://off.com/x', targetDomain: 'z.com', status: 'ready', enabled: false },
  ];
  const out = selectPublishCandidates(a, [], 'https://mine.com');
  assert.deepEqual(out.map((r) => r.url), ['https://dup.com/x']);
  assert.equal(out[0].status, 'ready');
});

test('标记无效：当前标签页与确认的 URL 不同则拒绝；成功停用同 URL 所有归档', async () => {
  const url = 'https://invalid.example/post';
  await idbPutAll('analysis', [
    { targetDomain: 'peer-a.example', url, status: 'ready' },
    { targetDomain: 'peer-b.example', url, status: 'captcha' },
  ]);
  activeTabUrl = url;
  const a = assistant();
  assert.equal((await a.markInvalid(null, 'https://different.example/')).ok, false);
  assert.equal((await idbGet('analysis', ['peer-a.example', url])).enabled, undefined);
  const result = await a.markInvalid(null, url);
  assert.equal(result.ok, true);
  assert.equal(result.updated, 2);
  assert.ok((await idbGetAll('analysis')).filter((r) => r.url === url).every((r) => r.enabled === false));
  assert.equal((await a.markInvalid(null, url)).ok, false);
});

test('重开后连续候选按当前项目排除已跳过的 URL，不影响另一项目', async () => {
  await idbPutAll('analysis', [
    { targetDomain: 'test.example', url: 'https://resume.example/1', status: 'ready' },
    { targetDomain: 'test.example', url: 'https://resume.example/2', status: 'ready' },
  ]);
  await idbPutAll('projectSkips', [{ targetUrl: 'https://project-a.example',
    url: 'https://resume.example/1', skippedAt: Date.now() }]);
  getState().assistantTask = { targetUrl: 'https://project-a.example' };
  assert.deepEqual((await assistant().batchCandidates()).resources.filter((r) => r.url.includes('resume.example'))
    .map((r) => r.url), ['https://resume.example/2']);
  getState().assistantTask = { targetUrl: 'https://project-b.example' };
  assert.equal((await assistant().batchCandidates()).resources.filter((r) => r.url.includes('resume.example')).length, 2);
});

test('markPublished：写入 published 记录（含 targetDomain 同行域名）', async () => {
  const a = assistant();
  await a.markPublished('https://blog.com/p1', 'https://me.com', '任务A', 'peer.com');
  const row = await idbGet('published', ['https://blog.com/p1', 'https://me.com']);
  assert.equal(row.targetDomain, 'peer.com');
  assert.equal(row.taskName, '任务A');
  assert.ok(row.publishedAt);
});

test('ensureAnalysisResource：页面不在资源库且有同行域名 → 补录为 ready 资源', async () => {
  const a = assistant();
  await a.ensureAnalysisResource('https://new-blog.com/post', 'peer.com');
  const row = await idbGet('analysis', ['peer.com', 'https://new-blog.com/post']);
  assert.ok(row);
  assert.equal(row.status, 'ready');
  assert.notEqual(row.enabled, false); // 默认启用
});

test('ensureAnalysisResource：同 url 已有记录（任意同行域名）→ 不重复补录', async () => {
  const a = assistant();
  await idbPutAll('analysis', [
    { targetDomain: 'old-peer.com', url: 'https://dup.com/p', status: 'captcha', reason: '原结论', checkedAt: 1 },
  ]);
  await a.ensureAnalysisResource('https://dup.com/p', 'new-peer.com');
  const rows = (await idbGetAll('analysis')).filter((r) => r.url === 'https://dup.com/p');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].targetDomain, 'old-peer.com'); // 原记录不动
  assert.equal(rows[0].status, 'captcha');
});

test('ensureAnalysisResource：缺少同行域名 → 跳过（主键 [targetDomain, url] 无法归档）', async () => {
  const a = assistant();
  await a.ensureAnalysisResource('https://no-domain.com/p', '');
  const rows = (await idbGetAll('analysis')).filter((r) => r.url === 'https://no-domain.com/p');
  assert.equal(rows.length, 0);
});

test('addCurrentResource：当前标签页 + 输入框同行域名 → 补录为 ready 资源', async () => {
  const a = assistant();
  activeTabUrl = 'https://manual-add.com/post';
  const res = await a.addCurrentResource(' peer.com ');
  assert.equal(res.ok, true);
  const row = await idbGet('analysis', ['peer.com', 'https://manual-add.com/post']);
  assert.ok(row);
  assert.equal(row.status, 'ready');
  assert.notEqual(row.enabled, false); // 默认启用
});

test('addCurrentResource：输入框同行为空 → 拒绝（主键 [targetDomain, url] 无法归档）', async () => {
  const a = assistant();
  activeTabUrl = 'https://no-domain-add.com/p';
  const res = await a.addCurrentResource('  ');
  assert.equal(res.ok, false);
  const rows = (await idbGetAll('analysis')).filter((r) => r.url === 'https://no-domain-add.com/p');
  assert.equal(rows.length, 0);
});

test('addCurrentResource：同 url 已有记录（任意同行域名）→ 拒绝重复添加', async () => {
  const a = assistant();
  activeTabUrl = 'https://dup-add.com/p';
  await idbPutAll('analysis', [
    { targetDomain: 'old-peer.com', url: 'https://dup-add.com/p', status: 'captcha', reason: '原结论', checkedAt: 1 },
  ]);
  const res = await a.addCurrentResource('new-peer.com');
  assert.equal(res.ok, false);
  const rows = (await idbGetAll('analysis')).filter((r) => r.url === 'https://dup-add.com/p');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].targetDomain, 'old-peer.com'); // 原记录不动
});

test('markAsPublished：当前标签页 + 当前任务目标地址 → 写入 published 记录（含同行域名）', async () => {
  const a = assistant();
  activeTabUrl = 'https://marked.com/post';
  getState().assistantTask = { name: '任务B', targetUrl: 'https://me-b.com', siteIntro: '', mainKeyword: '' };
  const res = await a.markAsPublished(' peer-b.com ');
  assert.equal(res.ok, true);
  const row = await idbGet('published', ['https://marked.com/post', 'https://me-b.com']);
  assert.ok(row);
  assert.equal(row.targetDomain, 'peer-b.com');
  assert.equal(row.taskName, '任务B');
  assert.ok(row.publishedAt);
});

test('发布助手拒绝程序代点 Submit（跳过与人工记账单独处理）', async () => {
  const a = assistant();
  const res = await a.onDecision('submit', 'peer.example', 1);
  assert.equal(res.ok, false);
  assert.match(res.error, /不代替用户点击/);
});

test('人工核对：结果页按原资源 URL 记账，项目与标签必须一致，不重复提交', async () => {
  const a = assistant();
  const st = getState();
  activeTabUrl = 'https://result.example/done';
  st.assistantTask = { name: '项目C', targetUrl: 'https://project-c.example' };
  st.publishRuntime = { resourceUrl: 'https://blog.example/post', stage: 'awaiting_review', tabId: 1,
    manual: { comment: 'test' }, refDomain: 'peer.example' };
  const args = { resourceUrl: 'https://blog.example/post', expectedTabId: 1,
    expectedTargetUrl: 'https://project-c.example', requirePrepared: true };
  assert.equal((await a.markAsPublished('', { ...args, expectedTabId: 9 })).ok, false);
  assert.equal((await a.markAsPublished('', { ...args, expectedTargetUrl: 'https://another.example' })).ok, false);
  assert.equal((await a.markAsPublished('', { ...args, resourceUrl: 'https://wrong.example' })).ok, false);
  assert.equal((await idbGetAll('published')).some((r) => r.url === 'https://blog.example/post'), false);
  assert.equal((await a.markAsPublished('', args)).ok, true);
  const row = await idbGet('published', ['https://blog.example/post', 'https://project-c.example']);
  assert.equal(row.status, 'manual');
  assert.equal(row.targetDomain, 'peer.example');
  assert.equal(st.lastPublish.url, 'https://blog.example/post');
  assert.equal(st.publishRuntime.stage, 'awaiting_steps');
  assert.equal(st.publishRuntime.manual.comment, null);
  assert.equal((await a.markAsPublished('', args)).ok, false); // 不能在同一待确认条目重复登记
  st.publishRuntime = null;
});

test('人工核对：结果页由其他标签打开时，不可冒充原资源会话', async () => {
  const a = assistant();
  activeTabUrl = 'https://result.example/another';
  getState().assistantTask = { name: '项目E', targetUrl: 'https://project-e.example' };
  getState().publishRuntime = { resourceUrl: 'https://blog.example/post-e', tabId: 2, stage: 'awaiting_review' };
  const result = await a.markAsPublished('', { resourceUrl: 'https://blog.example/post-e', expectedTabId: 1,
    expectedTargetUrl: 'https://project-e.example', requirePrepared: true });
  assert.equal(result.ok, false);
  assert.equal(await idbGet('published', ['https://blog.example/post-e', 'https://project-e.example']), undefined);
  getState().publishRuntime = null;
});

test('人工核对：未填表或会话不匹配时不可替连续队列记账', async () => {
  const a = assistant();
  activeTabUrl = 'https://blog.example/other';
  getState().assistantTask = { name: '项目D', targetUrl: 'https://project-d.example' };
  getState().publishRuntime = { resourceUrl: 'https://blog.example/post', stage: 'awaiting_steps' };
  const res = await a.markAsPublished('', { resourceUrl: 'https://blog.example/post', expectedTabId: 1,
    expectedTargetUrl: 'https://project-d.example', requirePrepared: true });
  assert.equal(res.ok, false);
  assert.equal(await idbGet('published', ['https://blog.example/post', 'https://project-d.example']), undefined);
  getState().publishRuntime = null;
});

test('markAsPublished：同主键已有记录 → 拒绝覆盖', async () => {
  const a = assistant();
  activeTabUrl = 'https://marked.com/post'; // 上一个用例已落库
  getState().assistantTask = { name: '任务B', targetUrl: 'https://me-b.com', siteIntro: '', mainKeyword: '' };
  const res = await a.markAsPublished('other-peer.com');
  assert.equal(res.ok, false);
  const row = await idbGet('published', ['https://marked.com/post', 'https://me-b.com']);
  assert.equal(row.targetDomain, 'peer-b.com'); // 原记录不动
});

test('markAsPublished：目标地址为空（任务与身份网址都缺）→ 拒绝', async () => {
  const a = assistant();
  activeTabUrl = 'https://no-target.com/p';
  getState().assistantTask = { name: '', targetUrl: '', siteIntro: '', mainKeyword: '' };
  getState().settings.identity.website = '';
  const res = await a.markAsPublished('peer.com');
  assert.equal(res.ok, false);
  const rows = (await idbGetAll('published')).filter((r) => r.url === 'https://no-target.com/p');
  assert.equal(rows.length, 0);
});

test('项目重开后优先恢复上次未完成资源，已记录的自动跳过', async () => {
  const target = 'https://resume-project.example';
  const url = 'https://resume-blog.example/unfinished';
  const newer = 'https://resume-blog.example/newer';
  getState().assistantTask = { name: '恢复项目', targetUrl: target };
  await idbPutAll('projects', [{ id: target, targetUrl: target, name: '恢复项目', lastResourceUrl: url }]);
  await idbPutAll('analysis', [
    { targetDomain: 'peer.example', url, status: 'ready', checkedAt: 1 },
    { targetDomain: 'peer.example', url: newer, status: 'ready', checkedAt: 999 },
  ]);
  assert.equal((await assistant().batchCandidates()).resources[0].url, url);
  await idbPutAll('published', [{ url, targetUrl: target, status: 'pending' }]);
  assert.equal((await assistant().batchCandidates()).resources.some((r) => r.url === url), false);
});

test('人工登记待审核结果：跳转后仍记录准备时的文章地址及备注', async () => {
  activeTabUrl = 'https://blog-result.example/thank-you';
  const targetUrl = 'https://result-project.example';
  const original = 'https://blog-result.example/post';
  getState().assistantTask = { targetUrl };
  getState().publishRuntime = { tabId: 1, resourceUrl: original, stage: 'awaiting_review', manual: {} };
  const result = await assistant().markAsPublished('peer.example', { resourceUrl: original,
    expectedTabId: 1, expectedTargetUrl: targetUrl, requirePrepared: true, status: 'pending', note: '等待站长审核' });
  assert.equal(result.ok, true);
  const row = await idbGet('published', [original, targetUrl]);
  assert.equal(row.status, 'pending');
  assert.equal(row.comment, '等待站长审核');
  assert.equal(await idbGet('published', [activeTabUrl, targetUrl]), undefined);
});

test('加载卡住时取消：立即返回取消，迟到绑定不会启动 AI', async () => {
  activeTabUrl = 'https://slow.example/post';
  const a = assistant();
  let release, called = false;
  a.bind = () => new Promise((resolve) => { release = resolve; });
  a.summarize = async () => { called = true; return { title: '迟到', summary: '旧摘要' }; };
  const pending = a.onStep('summarize', 1, 'cancel-loading', activeTabUrl);
  while (!release) await Promise.resolve();
  await a.cancelOperation('cancel-loading');
  const result = await pending;
  assert.equal(result.cancelled, true);
  release({ manual: {} });
  await Promise.resolve();
  assert.equal(called, false);
  assert.equal(a.stepBusy.size, 0);
});

test('AI 处理中跳过：迟到摘要不会覆盖当前内容，取消的后续步骤也被拒绝', async () => {
  activeTabUrl = 'https://slow-ai.example/post';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  const rt = { resourceUrl: activeTabUrl, tabId: 1, stage: 'awaiting_steps', manual: { title: '原始标题', formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'} } };
  st.publishRuntime = rt;
  const a = assistant();
  a.bind = async () => rt;
  let release;
  a.summarize = () => new Promise((resolve) => { release = resolve; });
  const pending = a.onStep('summarize', 1, 'cancel-ai', activeTabUrl);
  while (!release) await Promise.resolve();
  await a.cancelOperation('cancel-ai', activeTabUrl, 1);
  assert.equal((await pending).cancelled, true);
  release({ title: '迟到标题', summary: '不应该写入' });
  await Promise.resolve();
  assert.equal(rt.manual.title, '原始标题');
  assert.equal(rt.manual.summary, undefined);
  assert.equal((await a.onStep('fill', 1, 'cancel-ai', activeTabUrl)).cancelled, true);
});

test('准备请求校验项目和页面，拒绝迟到请求操作新项目或新页面', async () => {
  activeTabUrl = 'https://new-page.example/post';
  getState().assistantTask = { targetUrl: 'https://new-target.example' };
  const a = assistant();
  assert.equal((await a.onStep('fill', 1, 'old-page', 'https://old-page.example/post')).ok, false);
  assert.equal((await a.onStep('fill', 1, 'old-target', activeTabUrl, '', 'https://old-target.example')).ok, false);
});

test('手动发布未用 AI：重定向后依靠项目保存的原始资源与专用标签登记', async () => {
  const targetUrl = 'https://manual-project.example', url = 'https://manual-blog.example/post';
  activeTabUrl = 'https://manual-blog.example/thanks';
  getState().assistantTask = { targetUrl };
  getState().publishRuntime = null;
  await idbPutAll('projects', [{ id: targetUrl, targetUrl, lastResourceUrl: url, lastTabId: 1 }]);
  const a = assistant();
  assert.equal((await a.markAsPublished('', { resourceUrl: url, expectedTabId: 1, expectedTargetUrl: targetUrl })).ok, true);
  assert.equal((await idbGet('published', [url, targetUrl])).status, 'manual');
  assert.equal((await a.markAsPublished('', { resourceUrl: 'https://unrelated.example/post', expectedTabId: 1 })).ok, false);
});

test('同标签 URL 改变与真正切标签使用不同错误，不再把跳转报为切页', async () => {
  activeTabUrl = 'https://new.example/post';
  const a = assistant();
  assert.equal((await a.onStep('summarize', 1, 'redirect', 'https://old.example/post')).code, 'page_changed');
  assert.equal((await a.onStep('summarize', 2, 'different-tab', activeTabUrl)).code, 'tab_changed');
});

test('同 URL 刷新生成新文档时，不复用上一文档的摘要和评论', async () => {
  activeTabUrl = 'https://reload.example/post';
  const st = getState();
  st.publishRuntime = { resourceUrl: activeTabUrl, tabId: 1, pageDocumentId: 'before-reload',
    manual: { summary: '旧摘要', comment: '旧评论' } };
  const a = assistant();
  a.injectAll = async () => {};
  a.detectAll = async () => ({ title: '新文章', excerpt: '新正文', forms: [] });
  const rt = await a.bind({ id: 1, url: activeTabUrl }, undefined, 'after-reload');
  assert.equal(rt.pageDocumentId, 'after-reload');
  assert.equal(rt.manual.summary, null);
  assert.equal(rt.manual.comment, null);
  assert.equal(rt.manual.title, '新文章');
});

test('AI 处理期间网页重定向：丢弃旧内容，不把旧摘要带到新文档', async () => {
  activeTabUrl = 'https://redirect.example/post';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  const rt = { resourceUrl: activeTabUrl, tabId: 1, pageDocumentId: 'doc-a', manual: { formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'} } };
  st.publishRuntime = rt;
  const a = assistant();
  let documentId = 'doc-a', release;
  a.pageState = async () => ({ documentId, url: activeTabUrl });
  a.bind = async () => rt;
  a.summarize = () => new Promise((resolve) => { release = resolve; });
  const pending = a.onStep('summarize', 1, 'doc-change', activeTabUrl, activeTabUrl, 'https://target.example', 'doc-a');
  while (!release) await Promise.resolve();
  documentId = 'doc-b';
  release({ title: '旧文章标题', summary: '旧正文摘要' });
  const result = await pending;
  assert.equal(result.code, 'page_changed');
  assert.equal(st.publishRuntime, null);
});

test('同文档仅 hash 变化不误判为跳转，不丢弃已准备内容', async () => {
  activeTabUrl = 'https://hash.example/post#comment';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  const rt = { resourceUrl: 'https://hash.example/post', tabId: 1, pageDocumentId: 'same-document', manual: { formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'} } };
  st.publishRuntime = rt;
  const a = assistant();
  a.pageState = async () => ({ documentId: 'same-document', url: activeTabUrl });
  a.bind = async () => rt;
  a.summarize = async () => ({ title: '当前文章', summary: '当前摘要' });
  const result = await a.onStep('summarize', 1, 'hash-only', 'https://hash.example/post', '', '', 'same-document');
  assert.equal(result.ok, true);
  assert.equal(rt.manual.summary, '当前摘要');
});

test('激活标签查询 URL 短暂滞后时，使用验证过的新文档 URL 绑定，避免假报切页', async () => {
  activeTabUrl = 'https://old-query.example/recipe';
  const actual = 'https://new-document.example/profile';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  const a = assistant();
  a.pageState = async () => ({ documentId: 'new-document', url: actual });
  let boundUrl;
  a.bind = async (tab) => {
    boundUrl = tab.url;
    return st.publishRuntime = { resourceUrl: actual, pageDocumentId: 'new-document', manual: { formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'} } };
  };
  a.summarize = async () => ({ title: '新页面', summary: '新正文' });
  const result = await a.onStep('summarize', 1, 'fresh-document', actual, actual, '', 'new-document');
  assert.equal(result.ok, true);
  assert.equal(boundUrl, actual);
  assert.equal(st.publishRuntime.manual.sumTitle, '新页面');
});

test('AI 期间用户真的切换标签页仍会暂停，不放宽活动标签保护', async () => {
  const url = 'https://real-tab-switch.example/post';
  getState().assistantTask = { targetUrl: 'https://target.example' };
  const rt = { resourceUrl: url, tabId: 1, manual: { formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'} } };
  getState().publishRuntime = rt;
  const a = assistant();
  let selectedTabId = 1, release;
  a.activeTab = async () => ({ id: selectedTabId, url });
  a.pageState = async () => ({ documentId: 'original-document', url });
  a.bind = async () => rt;
  a.summarize = () => new Promise((resolve) => { release = resolve; });
  const pending = a.onStep('summarize', 1, 'user-switch', url, url, '', 'original-document');
  while (!release) await Promise.resolve();
  selectedTabId = 2;
  release({ title: '原文章', summary: '原摘要' });
  assert.equal((await pending).code, 'tab_changed');
  assert.notEqual(rt.stage, 'awaiting_review');
});

test('没有展开的表单时，检测与字段识别均在 AI 调用前停止', async () => {
  activeTabUrl = 'https://closed-form.example/post';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {} };
  st.publishRuntime = rt;
  const a = assistant();
  a.bind = async () => rt;
  a.detectAll = async () => ({ forms: [] });
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error('不应调用 AI'); };
  try {
    for (const step of ['checkForm', 'detectForm', 'summarize', 'genComment']) {
      const result = await a.onStep(step, 1, `hidden-${step}`, activeTabUrl);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'form_unavailable');
    }
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('纯规则检测先定位候选，不调用 AI，且不能直接进入摘要', async () => {
  activeTabUrl = 'https://opened-form.example/post';
  const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {} };
  getState().publishRuntime = rt;
  const a = assistant();
  a.bind = async () => rt;
  a.detectAll = async () => ({ title: '文章', excerpt: '正文', forms: [
    { visible: true, candidateId: 2, frameId: 4, documentId: 'frame-doc', kind: 'blog_comment' },
  ] });
  const calls = [];
  a.frameCall = async (...args) => { calls.push(args); return { ok: true }; };
  assert.equal((await a.onStep('checkForm', 1, 'rule-check', activeTabUrl)).ok, true);
  assert.deepEqual(calls, [[1, 4, 'markCandidate', 2, 'frame-doc']]);
  assert.equal(rt.manual.formValidated, false);
  assert.equal((await a.onStep('summarize', 1, 'not-validated', activeTabUrl)).code, 'form_unavailable');
});

test('候选已被收起时停止；字段识别后实际校验失败不会放行摘要', async () => {
  activeTabUrl = 'https://changing-form.example/post';
  const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {} };
  getState().publishRuntime = rt;
  const a = assistant();
  a.bind = async () => rt;
  a.detectAll = async () => ({ articleVerified:true,excerpt:'Verified article content',forms: [{ visible: true, candidateId: 0, html: '<form></form>' }] });
  a.frameCall = async () => ({ ok: false });
  assert.equal((await a.onStep('checkForm', 1, 'collapsed', activeTabUrl)).code, 'form_unavailable');
  getState().settings.openrouterKey = 'test-key';
  const { LIMITS } = await import('../extension/lib/config.js');
  const delay = LIMITS.aiDelayMs;
  LIMITS.aiDelayMs = 0;
  const originalFetch = globalThis.fetch;
  let aiCalls = 0;
  globalThis.fetch = async () => { aiCalls++; return { ok: true, json: async () => ({ choices: [
    { message: { content: '{"comment":"#wrong","submit":"#submit"}' } },
  ] }) }; };
  a.frameCall = async (_tab, _frame, fn) => ({ ok: fn === 'markCandidate' });
  try {
    assert.equal((await a.onStep('detectForm', 1, 'wrong-fields', activeTabUrl)).code, 'form_unavailable');
    assert.equal(aiCalls, 1);
    assert.equal(rt.manual.formValidated, false);
    assert.equal((await a.onStep('summarize', 1, 'blocked-summary', activeTabUrl)).code, 'form_unavailable');
    assert.equal(aiCalls, 1);
  } finally { globalThis.fetch = originalFetch; LIMITS.aiDelayMs = delay; }
});

test('富文本候选使用规则已定位的可见编辑区，覆盖 AI 选中的隐藏 textarea', async () => {
  activeTabUrl = 'https://rich-editor.example/post';
  const st = getState();
  st.assistantTask = { targetUrl: 'https://target.example' };
  st.settings.openrouterKey = 'test-key';
  const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {} };
  st.publishRuntime = rt;
  const a = assistant();
  a.reviewComments = async (rt) => { rt.manual.commentReview = {status:'brand_found'}; };
  a.prepareIdentity = async () => ({name:'固定身份',email:'reader@example.com'});
  a.bind = async () => rt;
  a.detectAll = async () => ({ articleVerified:true,excerpt:'Verified article content',forms: [{ visible: true, candidateId: 0,
    kind: 'blog_comment', commentSelector: '.fr-element', html: '<form>editor</form>' }] });
  let checkedForm;
  a.frameCall = async (_tab, _frame, fn, arg) => {
    if (fn === 'validateForm') checkedForm = arg.form;
    return { ok: true, hasWebsite: false, profileOnly: false };
  };
  const originalFetch = globalThis.fetch;
  const { LIMITS } = await import('../extension/lib/config.js');
  const delay = LIMITS.aiDelayMs;
  LIMITS.aiDelayMs = 0;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: {
    content: '{"comment":"#hidden-textarea","submit":"input[type=submit]","url":"#hidden-url"}',
  } }] }) });
  try {
    assert.equal((await a.onStep('detectForm', 1, 'rich-editor', activeTabUrl)).ok, true);
    assert.equal(checkedForm.comment, '.fr-element');
    assert.equal(rt.manual.formValidated, true);
    assert.equal(rt.manual.formKind, 'blog_comment');
    assert.equal(rt.manual.form.linkMethod, 'plain_text');
  } finally { globalThis.fetch = originalFetch; LIMITS.aiDelayMs = delay; }
});

test('只有评论框在关联判断为否时仍按原文和当前内页锚文本生成填表，关闭链接后重检仍保留',async()=>{
  const {idbPut}=await import('../extension/lib/idb.js');
  const {localDay}=await import('../extension/lib/daily-plan.js');
  const {LIMITS}=await import('../extension/lib/config.js');
  const st=getState(),a=assistant(),fetch=globalThis.fetch,get=chrome.tabs.get,delay=LIMITS.aiDelayMs;
  const home='https://comment-only.example',inner=home+'/tool';
  activeTabUrl='https://signed-in-blog.example/post';
  st.assistantTask={projectId:home,targetUrl:inner};st.settings.openrouterKey='test-key';st.settings.summaryLang='zh';
  await idbPut('projects',{id:home,targetUrl:home});
  await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[
    {targetUrl:home,count:1,anchors:['Homepage Brand']},{targetUrl:inner,count:1,anchors:['Exact Inner Anchor']} ]});
  const rt={tabId:1,resourceUrl:activeTabUrl,manual:{}};st.publishRuntime=rt;a.bind=async()=>rt;
  a.identityName=async()=>{throw new Error('不应准备昵称');};
  a.detectAll=async()=>({articleVerified:true,title:'原文',excerpt:'文章的具体细节',commentLinks:{found:false},
    commentExamples:[{name:'普通用户',text:'样例不能作为原文'}],forms:[{kind:'blog_comment',visible:true,candidateId:0,commentSelector:'#message',html:'<form>只有评论框</form>'}]});
  a.summarize=async(_url,_title,text)=>{
    assert.equal(text,'文章的具体细节');
    return {title:'原文标题',summary:'根据原文得到的具体摘要',language:'中文',promotionAllowed:false,promotionBridge:''};
  };
  let fills=0,comments=0,forms=0,expectedAnchor='Exact Inner Anchor';
  a.frameCall=async(_tab,_frame,fn,arg)=>{
    if(fn==='fill') {
      fills++;assert.equal(arg.identity,null);
      assert.deepEqual(arg.formFields,{author:false,email:false,website:false,other:false});
      assert.equal(arg.form.author,'');assert.equal(arg.form.email,'');assert.equal(arg.form.url,'');
      assert.equal(arg.comment.includes('<a href='),rt.manual.includeBodyLink!==false);
      if(rt.manual.includeBodyLink!==false) {
        assert.ok(arg.comment.includes(`>${expectedAnchor}</a>`));assert.ok(arg.comment.includes(inner));
      }
      return {ok:true,filled:{comment:true}};
    }
    return {ok:true,hasAuthor:false,hasEmail:false,hasWebsite:false,hasOtherInputs:false,fields:{author:'',email:'',url:''}};
  };
  chrome.tabs.get=async()=>({id:1,url:activeTabUrl});LIMITS.aiDelayMs=0;
  globalThis.fetch=async(_url,init)=>{
    const request=JSON.parse(init.body),prompt=request.messages[0].content;
    let content;
    if(prompt.includes('表单识别助手')) { forms++;content='{"comment":"#message","author":"#invented","email":"#invented","url":"#invented","submit":"#send"}'; }
    else {
      comments++;assert.ok(prompt.includes('真实的博客读者'),'不能调用身份生成或品牌检查');
      assert.ok(request.messages[1].content.includes('根据原文得到的具体摘要'));
      assert.ok(prompt.includes(`配置的锚文本候选：["${expectedAnchor}"]`),'写作提及限制也必须使用同一组有效词');
      content=prompt.includes('本条未启用正文链接') ? '针对文章细节的普通评论。' : '文章中的细节可以结合 {{LINK:模型改写的词}} 继续讨论。';
    }
    return {ok:true,json:async()=>({choices:[{message:{content}}]})};
  };
  try {
    for(const step of ['checkForm','detectForm','summarize','genComment','fill']) {
      const result=await a.onStep(step,1,'comment-only',activeTabUrl);
      assert.equal(result.ok,true,`${step}: ${result.error}`);
    }
    assert.equal(rt.manual.commentReview,undefined);assert.equal(rt.manual.identity,null);
    assert.equal(rt.manual.promotionAllowed,false,'保留原关联判断，不能把强制带链接伪记成主题相关');
    assert.equal(rt.stage,'awaiting_review');assert.equal(fills,1);
    rt.manual.includeBodyLink=false;
    for(const step of ['checkForm','detectForm','genComment','fill'])
      assert.equal((await a.onStep(step,1,'comment-only-no-link',activeTabUrl)).ok,true,step);
    assert.equal(rt.manual.includeBodyLink,false);assert.equal(fills,2);
    assert.equal(forms,2);assert.equal(comments,2);
    // 内页留空时继承首页，但链接实际地址仍为内页。
    await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[
      {targetUrl:home,count:1,anchors:['Homepage Brand']},{targetUrl:inner,count:1}]});
    rt.manual.includeBodyLink=true;expectedAnchor='Homepage Brand';
    assert.equal((await a.onStep('genComment',1,'inherited-anchor',activeTabUrl)).ok,true);
    assert.equal(rt.manual.anchorText,'Homepage Brand');
    assert.equal((await a.onStep('fill',1,'inherited-fill',activeTabUrl)).ok,true);
    assert.equal(comments,3);assert.equal(fills,3);
    await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[
      {targetUrl:home,count:1,anchors:['Updated Home']},{targetUrl:inner,count:1}]});
    const stale=await a.onStep('fill',1,'stale-inherited-anchor',activeTabUrl);
    assert.equal(stale.ok,false);assert.match(stale.error,/允许列表/);
    // 两处都没词才提示补充，不能由模型自由选词。
    await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[{targetUrl:home,count:1},{targetUrl:inner,count:1}]});
    const missing=await a.onStep('genComment',1,'missing-anchor',activeTabUrl);
    assert.equal(missing.ok,false);assert.match(missing.error,/当前目标页或项目首页添加.*锚文本/);
    assert.equal(comments,3);
  } finally {globalThis.fetch=fetch;chrome.tabs.get=get;LIMITS.aiDelayMs=delay;}
});

test('评论正文外链证据全局保存，不改人工标注和启停状态', async () => {
  const url = 'https://evidence.example/article';
  await idbPutAll('analysis', [
    { targetDomain: 'peer1', url, status: 'ready', enabled: false, annotations: { note: '保留备注' } },
    { targetDomain: 'peer2', url, status: 'ready' },
  ]);
  const evidence = await assistant().saveCommentLinkEvidence(url, { found: true, exampleUrl: 'https://external.example' });
  assert.equal(evidence.found, true);
  for (const row of (await idbGetAll('analysis')).filter((r) => r.url === url)) assert.deepEqual(row.commentLinks, evidence);
  assert.equal((await idbGet('analysis', ['peer1', url])).enabled, false);
  assert.equal((await idbGet('analysis', ['peer1', url])).annotations.note, '保留备注');
});

test('独立评论页仅从已打开且文档稳定的关联原文取摘要输入，保留评论页表单',async()=>{
  const a=assistant(),query=chrome.tabs.query;
  const originalUrl='https://source.example/2026/12/article.html';
  const form={visible:true,candidateId:0,frameId:0,documentId:'comment-doc'};
  a.injectAll=async()=>{};
  a.frameCall=async()=>({ok:true});
  a.detectAll=async(id)=>id===1 ? {forms:[form],articleVerified:false,excerpt:'',articleUrl:originalUrl}
    : {forms:[],title:'原文章',articleVerified:true,excerpt:'真实正文',articleDocumentId:'article-doc'};
  chrome.tabs.query=async()=>[{id:2,url:originalUrl}];
  let documentId='article-doc';
  a.pageState=async()=>({url:originalUrl,documentId});
  try {
    let result=await a.preflightForm(1);
    assert.equal(result.data.excerpt,'真实正文');assert.equal(result.data.title,'原文章');
    assert.equal(result.candidate,form);assert.equal(result.data.forms[0],form);
    documentId='changed-document';
    result=await a.preflightForm(1);
    assert.equal(result.data.articleVerified,false);assert.equal(result.data.excerpt,'');
  }finally{chrome.tabs.query=query;}
});

test('旧会话只有评论区文字时不得生成正文或请求身份',async()=>{
  const st=getState(),a=assistant();
  activeTabUrl='https://www.blogger.com/comment/fullpage/post/123/456';
  st.assistantTask={targetUrl:'https://target.example'};
  const rt={tabId:1,resourceUrl:activeTabUrl,manual:{formValidated:true,commentReview:{status:'brand_found'},excerpt:'只有评论区文字',summary:'旧评论区摘要'}};
  st.publishRuntime=rt;a.bind=async()=>rt;
  let identityRequested=false;
  a.prepareIdentity=async()=>{identityRequested=true;};
  const result=await a.onStep('genComment',1,'missing-article',activeTabUrl);
  assert.equal(result.code,'article_unavailable');assert.equal(identityRequested,false);
  assert.equal(rt.manual.summary,null);assert.equal(rt.manual.comment,null);
});

test('缺少原文仍可填写昵称邮箱网址，不向网页写入评论正文',async()=>{
  const st=getState(),a=assistant(),get=chrome.tabs.get;
  activeTabUrl='https://manual-comment.example/post';
  const targetUrl='https://target.example',identity={name:'Brand',email:'brand@example.com',website:targetUrl};
  st.assistantTask={targetUrl};
  const rt={tabId:1,resourceUrl:activeTabUrl,manual:{formValidated:true,formKind:'blog_comment',articleVerified:false,
    commentReview:{status:'brand_found'},form:{comment:'#comment',author:'#author',email:'#email',url:'#url'},comment:null,
    identity,identityTarget:targetUrl,identityResource:activeTabUrl}};
  st.publishRuntime=rt;a.bind=async()=>rt;
  chrome.tabs.get=async()=>({id:1,url:activeTabUrl});
  let args;
  a.frameCall=async(_tab,_frame,fn,arg)=>{assert.equal(fn,'fill');args=arg;return {ok:true,filled:{comment:false,author:true,email:true,website:true}};};
  try {
    assert.equal((await a.onStep('fill',1,'manual-body',activeTabUrl)).ok,true);
    assert.equal(args.comment,null);assert.deepEqual(args.identity,identity);
    assert.equal(rt.stage,'awaiting_review');assert.equal(rt.uiStatus.key,'identityFilledManualComment');
  }finally{chrome.tabs.get=get;}
});

test('重新检查评论外链证据变化时清除旧草稿，摘要继续复用', async () => {
  activeTabUrl = 'https://policy.example/article';
  const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {
    articleVerified:true,excerpt:'Verified article content',
    comment: '<a href="https://target.example">旧链接</a>', translation: '旧译文', commentPolicy: 'linked', summary: '缓存摘要',
  } };
  getState().publishRuntime = rt;
  const a = assistant();
  a.bind = async () => rt;
  a.detectAll = async () => ({ articleVerified:true,excerpt:'Verified article content',forms: [{ visible: true, candidateId: 0 }], commentLinks: { found: false } });
  a.frameCall = async () => ({ ok: true });
  assert.equal((await a.onStep('checkForm', 1, 'policy-change', activeTabUrl)).ok, true);
  assert.equal(rt.manual.comment, null);
  assert.equal(rt.manual.translation, '');
  assert.equal(rt.manual.commentPolicy, 'plain');
  assert.equal(rt.manual.summary, '缓存摘要');
});

test('评论生成只按正文外链证据决定带链接，有网址栏也不能替代这个判断', async () => {
  activeTabUrl = 'https://generation-policy.example/article';
  const st = getState();
  st.settings.openrouterKey = 'test-key';
  st.settings.summaryLang = 'zh';
  st.assistantTask = { targetUrl: 'https://target.example' };
  const {idbPut} = await import('../extension/lib/idb.js');
  const {localDay} = await import('../extension/lib/daily-plan.js');
  await idbPut('projects',{id:'https://target.example',targetUrl:'https://target.example'});
  await idbPut('dailyPlans',{projectId:'https://target.example',date:localDay(),targets:[{targetUrl:'https://target.example',count:10,anchors:['My Brand']}]});
  const { LIMITS } = await import('../extension/lib/config.js');
  const delay = LIMITS.aiDelayMs, originalFetch = globalThis.fetch;
  LIMITS.aiDelayMs = 0;
  try {
    for (const [found,includeBodyLink,promotionAllowed] of [[true,true,true],[false,true,true],[true,false,true],[true,true,false],[true,undefined,true]]) {
      const rt = { tabId: 1, resourceUrl: activeTabUrl, manual: {
        formValidated: true, articleVerified:true, excerpt:'Verified article content', commentReview: {status:'brand_found'}, formKind: 'blog_comment', form: { linkMethod: 'website_field' },
        sumTitle: '缓存标题', summary: '缓存摘要', artLang: '中文', promotionContext:commentPromotionContext({targetUrl:'https://target.example'}), commentLinks: { found }, includeBodyLink, promotionAllowed,
      } };
      st.publishRuntime = rt;
      const a = assistant();
      a.bind = async () => rt;
      let identityCalls = 0;
      globalThis.fetch = async (_url, init) => {
        const prompt = JSON.parse(init.body).messages[0].content;
        if (prompt.includes('读者身份')) identityCalls++;
        const content = prompt.includes('读者身份') ? '{"name":"Reader","email":"reader@example.com"}'
          : found && promotionAllowed ? '这里的例子让我想到 {{LINK:相关工具}}。' : '例子解释了这个取舍。';
        return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
      };
      assert.equal((await a.onStep('genComment', 1, `generate-${found}`, activeTabUrl)).ok, true);
      assert.equal(rt.manual.identity.name,'My Brand');
      assert.equal(rt.manual.identityTarget,'https://target.example');
      assert.equal(rt.manual.comment.includes('<a href='), found && includeBodyLink === true && promotionAllowed);
      assert.equal(rt.manual.comment.includes('https://target.example'), found && includeBodyLink === true && promotionAllowed);
      const firstIdentity = {...rt.manual.identity};
      rt.manual.comment = null;
      rt.manual.translation = '';
      assert.equal((await a.onStep('genComment',1,`regenerate-${found}`,activeTabUrl)).ok,true);
      assert.deepEqual(rt.manual.identity,firstIdentity);
      assert.equal(identityCalls,1,'重写正文只复用身份，不重复请求邮箱或随机选名');
    }
  } finally { LIMITS.aiDelayMs = delay; globalThis.fetch = originalFetch; }
});

test('品牌人工确认后直接恢复身份、摘要、正文和填表，不重新扫描或再次暂停',async()=>{
  const {resumePublishSteps}=await import('../extension/lib/workflow.js');
  const {idbPut}=await import('../extension/lib/idb.js');
  const {localDay}=await import('../extension/lib/daily-plan.js');
  const {LIMITS}=await import('../extension/lib/config.js');
  const st=getState(),a=assistant(),get=chrome.tabs.get,fetch=globalThis.fetch,delay=LIMITS.aiDelayMs;
  activeTabUrl='https://resume-review.example/post';
  const home='https://resume-brand.example';st.assistantTask={projectId:home,targetUrl:home};
  st.settings.openrouterKey='test-key';st.settings.summaryLang='zh';LIMITS.aiDelayMs=0;
  await idbPut('projects',{id:home,targetUrl:home});
  await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[{targetUrl:home,count:10,anchors:['Brand']}]});
  const rt={tabId:1,resourceUrl:activeTabUrl,manual:{formValidated:true,formKind:'blog_comment',articleVerified:true,
    excerpt:'真实文章正文',title:'原文',form:{comment:'#comment'},candidateId:0,
    commentReview:{status:'insufficient',accepted:true,fingerprint:'already-confirmed'}}};
  st.publishRuntime=rt;a.bind=async()=>rt;
  let scans=0,identities=0,filled=false;
  a.detectAll=async()=>{scans++;throw new Error('不应重新扫描');};
  a.summarize=async()=>({title:'原文',summary:'真实摘要',language:'中文',promotionAllowed:false});
  a.frameCall=async(_tab,_frame,fn)=>{if(fn==='fill')filled=true;return {ok:true,filled:{comment:true,author:true,email:true,website:true}};};
  chrome.tabs.get=async()=>({id:1,url:activeTabUrl});
  globalThis.fetch=async(_url,init)=>{
    const identity=JSON.parse(init.body).messages[0].content.includes('读者身份');if(identity)identities++;
    return {ok:true,json:async()=>({choices:[{message:{content:identity ? '{"name":"Brand","email":"brand@example.com"}' : '文章的具体建议值得讨论。'}}]})};
  };
  try{
    for(const step of resumePublishSteps(rt.manual))assert.equal((await a.onStep(step,1,'resume-confirmed',activeTabUrl)).ok,true,step);
    assert.equal(scans,0);assert.equal(identities,1);assert.equal(filled,true);
    assert.equal(rt.stage,'awaiting_review');assert.equal(rt.manual.commentReview.accepted,true);
    assert.equal(rt.manual.comment,'文章的具体建议值得讨论。');
  }finally{chrome.tabs.get=get;globalThis.fetch=fetch;LIMITS.aiDelayMs=delay;}
});

test('无品牌证据在身份准备前暂停，重复检测保留确认，文档变化重新确认', async () => {
  const st = getState(), a = assistant();
  st.assistantTask = {targetUrl:'https://brand-review.example'};
  const rt = {resourceUrl:'https://review-resource.example/post',manual:{formKind:'blog_comment',documentId:'doc-one'}};
  st.publishRuntime = rt;
  let identityCalls = 0;
  a.identityName = async () => { identityCalls++;return '品牌'; };
  await a.reviewComments(rt,a.taskConfig(),[]);
  assert.equal(rt.manual.commentReview.status,'insufficient');
  await assert.rejects(a.prepareIdentity(rt,a.taskConfig()),{code:'comment_review_required'});
  assert.equal(identityCalls,0);
  rt.manual.commentReview.accepted = true;
  await a.reviewComments(rt,a.taskConfig(),[]);
  assert.equal(rt.manual.commentReview.accepted,true);
  rt.manual.documentId = 'doc-two';
  await a.reviewComments(rt,a.taskConfig(),[]);
  assert.equal(rt.manual.commentReview.accepted,undefined);
  await assert.rejects(a.prepareIdentity(rt,a.taskConfig()),{code:'comment_review_required'});
});

test('身份按资源和目标复用，资料页使用设置邮箱，切换资源或目标重新选名', async () => {
  const st = getState(), a = assistant();
  st.assistantTask = {targetUrl:'https://identity.example'};
  st.settings.identity.email = 'configured@example.com';
  const cfg = a.taskConfig(), rt = {resourceUrl:'https://resource.example/one',manual:{formKind:'profile'}};
  st.publishRuntime = rt;
  let names = 0;
  a.identityName = async () => `名字${++names}`;
  const first = await a.prepareIdentity(rt,cfg);
  assert.equal(first.email,'configured@example.com');
  rt.manual.comment = null;
  rt.manual.includeBodyLink = true;
  assert.deepEqual(await a.prepareIdentity(rt,cfg),first);
  assert.equal(names,1);
  rt.resourceUrl = 'https://resource.example/two';
  assert.equal((await a.prepareIdentity(rt,cfg)).name,'名字2');
  st.assistantTask.targetUrl = 'https://identity.example/inner';
  assert.equal((await a.prepareIdentity(rt,a.taskConfig())).name,'名字3');
  assert.equal(rt.manual.identity.website,'https://identity.example/inner');
});

test('网页检测需登录时同步所有来源，不覆盖人工备注或启停状态', async () => {
  const url = 'https://observed-login.example/post';
  await idbPutAll('analysis', [
    { targetDomain: 'a', url, status: 'ready', annotations: { note: '原备注' } },
    { targetDomain: 'b', url, status: 'ready', enabled: false },
  ]);
  await assistant().markLoginRequired(url);
  const rows = (await idbGetAll('analysis')).filter((r) => r.url === url);
  assert.ok(rows.every((r) => r.loginRequired === true));
  assert.equal(rows.find((r) => r.targetDomain === 'a').annotations.note, '原备注');
  assert.equal(rows.find((r) => r.targetDomain === 'b').enabled, false);
});

test('记录成功或待审核后同步验证资源，保留所有来源备注和失效状态', async () => {
  const st = getState();
  st.assistantTask = { targetUrl: 'https://result-project.example' };
  for (const status of ['ok', 'pending']) {
    const url = `https://resource-result.example/${status}`;
    activeTabUrl = url;
    const annotations = { verification: 'unverified', login: 'yes', captcha: 'yes', moderation: 'unknown', note: '共享备注', updatedAt: 1 };
    await idbPutAll('analysis', [
      { targetDomain: 'a', url, status: 'ready', annotations },
      { targetDomain: 'b', url, status: 'ready', enabled: false },
    ]);
    assert.equal((await assistant().markAsPublished('', { status })).ok, true);
    const rows = (await idbGetAll('analysis')).filter((r) => r.url === url);
    for (const row of rows) {
      assert.equal(row.annotations.verification, 'verified');
      assert.equal(row.annotations.note, '共享备注');
      assert.equal(row.annotations.login, 'yes');
      assert.equal(row.annotations.captcha, 'yes');
      assert.equal(row.annotations.moderation, status === 'pending' ? 'yes' : 'unknown');
    }
    assert.equal(rows.find((r) => r.targetDomain === 'b').enabled, false);
    assert.equal((await idbGet('published', [url, st.assistantTask.targetUrl])).status, status);
    assert.equal(await idbGet('published', [url, 'https://another-project.example']), undefined);
  }
});

test('失败、跳过不自动验证；后续成功不清除资源已有审核要求', async () => {
  const a = assistant(), url = 'https://resource-result.example/keep-moderation';
  await idbPutAll('analysis', [{ targetDomain: 'a', url, status: 'ready', annotations: {
    verification: 'unverified', moderation: 'yes', captcha: 'unknown', note: '需要审核', updatedAt: 1,
  } }]);
  for (const status of ['failed', 'skipped']) {
    await a.verifyResourceFromResult(url, status);
    assert.equal((await idbGet('analysis', ['a', url])).annotations.verification, 'unverified');
  }
  await a.verifyResourceFromResult(url, 'ok');
  const row = await idbGet('analysis', ['a', url]);
  assert.equal(row.annotations.verification, 'verified');
  assert.equal(row.annotations.moderation, 'yes');
});


test('发布昵称优先当前页词组，空白内页继承首页；两处均无配置时提示设置',async()=>{
  const {idbPut}=await import('../extension/lib/idb.js');
  const {localDay}=await import('../extension/lib/daily-plan.js');
  const home='https://identity-brand.example',inner=home+'/solver';
  await idbPut('projects',{id:home,targetUrl:home});
  await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[{targetUrl:home,count:10,anchors:['Home Brand']},{targetUrl:inner,count:10,anchors:['Solver Brand']}]});
  const a=assistant();
  assert.equal(await a.identityName({projectId:home,targetUrl:home}),'Home Brand');
  assert.equal(await a.identityName({projectId:home,targetUrl:inner}),'Solver Brand');
  await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[{targetUrl:home,count:10,anchors:['Home Brand']},{targetUrl:inner,count:10,anchors:[]}]});
  assert.equal(await a.identityName({projectId:home,targetUrl:inner}),'Home Brand');
  await assert.rejects(a.identityName({projectId:home,targetUrl:home+'/missing'}),/添加锚文本/);
  await idbPut('dailyPlans',{projectId:home,date:localDay(),targets:[{targetUrl:home,count:10},{targetUrl:inner,count:10}]});
  await assert.rejects(a.identityName({projectId:home,targetUrl:inner}),/添加锚文本/);
  await assert.rejects(a.identityName({projectId:home,targetUrl:home}),/添加锚文本/);
});
