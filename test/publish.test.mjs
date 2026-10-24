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
  ({ PublishAssistant, selectPublishCandidates } = await import('../extension/background/publish.js'));
  ({ idbGet, idbGetAll, idbPutAll } = await import('../extension/lib/idb.js'));
  ({ getState } = await import('../extension/lib/storage.js'));
});

const assistant = () => new PublishAssistant(async () => {});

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
