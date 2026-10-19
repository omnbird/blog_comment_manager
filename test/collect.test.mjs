/**
 * CollectController.statsBaseline 口径测试：与空闲时 refreshCollectStatsFromIdb 同口径——
 * 已发现=backlinks 条数；已分析=analysis 条数；队列中=backlinks 里未分析的；
 * 博客评论资源=analysis 中 ready/captcha 条数（与资源库筛选一致）。
 * 打内存版 indexedDB 最小桩，不启动浏览器。
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { installIdbStub } from './stubs.mjs';

installIdbStub();
// collect.js 经 storage.js 间接引用 chrome.storage：打最小桩让模块可加载
const storeData = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => (k in storeData ? { [k]: storeData[k] } : {}),
      set: async (obj) => { Object.assign(storeData, obj); },
      remove: async (k) => { delete storeData[k]; },
    },
  },
  runtime: { sendMessage: () => Promise.reject(new Error('no receiver')) },
};

let CollectController, idbPutAll, idbGetAll, idbGet, getState, mergeAnalyzeResults, decideAnalysis;

before(async () => {
  ({ CollectController, mergeAnalyzeResults, decideAnalysis } = await import('../extension/background/collect.js'));
  ({ idbPutAll, idbGetAll, idbGet } = await import('../extension/lib/idb.js'));
  ({ getState } = await import('../extension/lib/storage.js'));
  const bl = (url) => ({ targetDomain: 'example.com', url, domain: 'b.com' });
  await idbPutAll('backlinks', [
    bl('https://a.com/1'), bl('https://a.com/2'), bl('https://a.com/3'),
    bl('https://a.com/4'), bl('https://a.com/5'),
  ]);
  const an = (url, status) => ({ targetDomain: 'example.com', url, status });
  await idbPutAll('analysis', [
    an('https://a.com/1', 'ready'),
    an('https://a.com/2', 'captcha'),
    an('https://a.com/3', 'invalid'),
  ]);
});

test('statsBaseline：四项统计与 IndexedDB 存量口径一致', async () => {
  const c = new CollectController(async () => {});
  const base = await c.statsBaseline('example.com');
  assert.equal(base.discovered, 5); // backlinks 表该域名条数
  assert.equal(base.analyzed, 3);   // analysis 表条数
  assert.equal(base.queued, 2);     // backlinks 未分析（5 - 3）
  assert.equal(base.matched, 2);    // analysis 中 ready/captcha（与资源库筛选一致）
  assert.equal(base.links.length, 5);
  assert.equal(base.rows.length, 3);
});

test('statsBaseline：无数据域名四项全为 0', async () => {
  const c = new CollectController(async () => {});
  const base = await c.statsBaseline('nope.com');
  assert.deepEqual(
    [base.discovered, base.analyzed, base.queued, base.matched],
    [0, 0, 0, 0],
  );
});

// ---------------- 跨框架分析结果合并（P0-3a：评论表单可能在 iframe 里） ----------------

const okMain = { ok: true, url: 'https://x.com/a', title: '主框架标题', text: '主框架正文', hasForm: false, loginRequired: false, hasCaptcha: false };
const okFrame = { ok: true, url: 'https://x.com/a', title: '', text: '', hasForm: true, loginRequired: false, hasCaptcha: true };

test('mergeAnalyzeResults：主框架无表单、iframe 有表单 → 命中并带 frameId', () => {
  const r = mergeAnalyzeResults([
    { frameId: 0, result: okMain },
    { frameId: 3, result: okFrame },
  ]);
  assert.equal(r.data.hasForm, true);
  assert.equal(r.data.hasCaptcha, true);
  assert.equal(r.frameId, 3);              // 命中表单的框架
  assert.equal(r.data.title, '主框架标题'); // 标题/正文仍取主框架
  assert.equal(r.data.text, '主框架正文');
});

test('mergeAnalyzeResults：任一框架要求登录即算登录（并集）', () => {
  const loginFrame = { ...okMain, loginRequired: true };
  const r = mergeAnalyzeResults([
    { frameId: 0, result: okMain },
    { frameId: 5, result: loginFrame },
  ]);
  assert.equal(r.data.loginRequired, true);
  assert.equal(r.frameId, 0); // 无表单 → 回落主框架
});

test('mergeAnalyzeResults：全部失败 → data 为 null 且带错误；空数组同理', () => {
  const r = mergeAnalyzeResults([{ frameId: 0, result: { ok: false, error: 'boom' } }]);
  assert.equal(r.data, null);
  assert.equal(r.error, 'boom');
  assert.equal(mergeAnalyzeResults([]).data, null);
  assert.equal(mergeAnalyzeResults(null).data, null);
});

test('mergeAnalyzeResults：只有子框架有效时也能取值（主框架注入失败）', () => {
  const r = mergeAnalyzeResults([{ frameId: 2, result: okFrame }]);
  assert.equal(r.data.hasForm, true);
  assert.equal(r.frameId, 2);
});

// ---------------- 个人主页（profile）类页面：规则判定 ----------------

const profileMain = { ok: true, url: 'https://x.com/u/1', title: '资料页', text: '', hasForm: false, hasProfileForm: true, loginRequired: false, hasCaptcha: false };

test('mergeAnalyzeResults：hasProfileForm 跨框架取并集，命中资料页时 frameId 指向该框架', () => {
  const r = mergeAnalyzeResults([{ frameId: 0, result: okMain }, { frameId: 4, result: profileMain }]);
  assert.equal(r.data.hasForm, false);
  assert.equal(r.data.hasProfileForm, true);
  assert.equal(r.frameId, 4);
});

test('decideAnalysis：评论表单优先于资料页，验证码降级为 captcha', () => {
  assert.deepEqual(decideAnalysis({ ok: true, hasForm: true }).status, 'ready');
  assert.deepEqual(decideAnalysis({ ok: true, hasForm: true }).type, 'blog_comment');
  assert.equal(decideAnalysis({ ok: true, hasForm: true, hasCaptcha: true }).status, 'captcha');
  // 两者同时命中（合并结果）→ 算博客评论
  assert.equal(decideAnalysis({ ok: true, hasForm: true, hasProfileForm: true }).type, 'blog_comment');
});

test('decideAnalysis：资料页网址字段 → profile 资源', () => {
  const v = decideAnalysis({ ok: true, hasProfileForm: true });
  assert.equal(v.status, 'ready');
  assert.equal(v.type, 'profile');
  assert.equal(decideAnalysis({ ok: true, hasProfileForm: true, hasCaptcha: true }).status, 'captcha');
});

test('decideAnalysis：登录优先、无表单为 no_form、无返回为 invalid', () => {
  assert.equal(decideAnalysis({ ok: true, loginRequired: true, hasForm: true }).status, 'login');
  assert.equal(decideAnalysis({ ok: true }).status, 'no_form');
  assert.equal(decideAnalysis({ ok: true, loginRequired: true, hasProfileForm: true }).status, 'login');
  assert.equal(decideAnalysis(null).status, 'invalid');
  assert.equal(decideAnalysis({ ok: false, error: 'boom' }).status, 'invalid');
});

// ---------------- 滚雪球：种子入库、深度/去重、队列接续 ----------------

test('captureSeeds：排除页面/来源站与代理域名，按域名去重并排入深度 1 队列', async () => {
  const cs = getState().collectState;
  Object.assign(cs, { provider: 'semrush', targetDomain: 'example.com', domainQueue: [],
    snowball: { enabled: true, maxDepth: 1, currentDepth: 0, visited: ['example.com'] } });
  const c = new CollectController(async () => {});
  const data = { commenterLinks: ['https://www.newsite.org/a', 'https://newsite.org/b',
    'https://blog.com/other', 'https://example.com/home', 'https://semrush.com/', 'https://facebook.com/me'] };
  assert.equal(await c.captureSeeds('https://blog.com/post', data, 'example.com', 1), 1);
  assert.deepEqual(cs.domainQueue, [{ domain: 'newsite.org', depth: 1 }]);
  assert.equal((await idbGet('seeds', 'newsite.org')).fromUrl, 'https://blog.com/post');
  assert.equal(await c.captureSeeds('https://blog.com/post', data, 'example.com', 1), 0);
  assert.equal(cs.domainQueue.length, 1);
});

test('captureSeeds：深度超限只入库不排队；已有种子但未查过也可加入新一轮队列', async () => {
  const cs = getState().collectState;
  cs.domainQueue = [];
  cs.snowball = { enabled: true, maxDepth: 1, currentDepth: 1, visited: ['example.com'] };
  const c = new CollectController(async () => {});
  await c.captureSeeds('https://blog.com/p2', { commenterLinks: ['https://deeper.org/'] }, 'example.com', 2);
  assert.equal(cs.domainQueue.length, 0);
  assert.ok(await idbGet('seeds', 'deeper.org'));
  await c.captureSeeds('https://blog.com/p1', { commenterLinks: ['https://newsite.org/'] }, 'example.com', 1);
  assert.deepEqual(cs.domainQueue, [{ domain: 'newsite.org', depth: 1 }]);
});

test('startSeedScan：从已入库分析资源建立扫描队列，不自动提交且不改结论', async () => {
  const cs = getState().collectState;
  Object.assign(cs, { status: 'idle', domainQueue: [], snowball: { enabled: true, visited: [] } });
  const c = new CollectController(async () => {});
  c.loop = async () => {}; // 这里只测排队与状态落盘，不访问浏览器
  await c.startSeedScan();
  assert.equal(cs.mode, 'seeds');
  assert.equal(cs.snowball.enabled, false);
  assert.ok(cs.queue.some((r) => r.url === 'https://a.com/1'));
  assert.equal((await idbGetAll('analysis')).find((r) => r.url === 'https://a.com/1').status, 'ready');
  cs.status = 'idle';
});

test('finish：分析完成后按持久化域名队列接续，停止/失败则不继续', async () => {
  const cs = getState().collectState;
  Object.assign(cs, { status: 'running', mode: 'analyze', targetDomain: 'example.com', provider: 'semrush',
    domainQueue: [{ domain: 'newsite.org', depth: 1 }],
    snowball: { enabled: true, maxDepth: 2, currentDepth: 0, visited: ['example.com'] } });
  const calls = [];
  const c = new CollectController(async () => {});
  c.start = async (...args) => { calls.push(args); };
  await c.finish('analysisDone');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'newsite.org');
  assert.deepEqual(calls[0][2], { continueSnowball: true, depth: 1 });
  assert.equal(cs.domainQueue.length, 0);
  cs.status = 'running';
  cs.domainQueue = [{ domain: 'deeper.org', depth: 2 }];
  await c.stop();
  assert.equal(cs.snowball.enabled, false);
  assert.equal(calls.length, 1);
});

test('resumeCollect：SW 在数据源打开阶段回收，先重新确认数据源页再恢复抓取', async () => {
  const cs = getState().collectState;
  Object.assign(cs, { status: 'running', mode: 'collect', phase: 'phaseOpening',
    snowball: { enabled: false }, targetDomain: 'example.com', provider: 'semrush' });
  const c = new CollectController(async () => {});
  const calls = [];
  c.ensureProviderTab = async () => { calls.push('open'); };
  c.scrapeAllPages = async () => { calls.push('scrape'); };
  await c.resumeCollect();
  assert.deepEqual(calls, ['open', 'scrape']);
  assert.equal(cs.phase, 'phaseCapturing');
  assert.equal(c.opening, false);
  cs.status = 'idle';
});

test('continueSnowball：SW 在域名出队后回收，恢复 pendingDomain 不丢域名', async () => {
  const cs = getState().collectState;
  Object.assign(cs, { status: 'idle', mode: 'analyze', phase: 'analysisDone', targetDomain: 'example.com',
    provider: 'semrush', domainQueue: [], pendingDomain: { domain: 'newsite.org', depth: 1 },
    snowball: { enabled: true, maxDepth: 2, currentDepth: 0, visited: ['example.com'] } });
  const c = new CollectController(async () => {});
  const seen = [];
  c.start = async (...args) => { seen.push(args); };
  await c.continueSnowball();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'newsite.org');
  assert.equal(seen[0][2].depth, 1);
  cs.snowball.enabled = false;
});
