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

let CollectController, idbPutAll, mergeAnalyzeResults;

before(async () => {
  ({ CollectController, mergeAnalyzeResults } = await import('../extension/background/collect.js'));
  ({ idbPutAll } = await import('../extension/lib/idb.js'));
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
