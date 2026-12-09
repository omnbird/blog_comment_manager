/**
 * service-worker 集成测试：getSnapshot 时从 IndexedDB 刷新收集统计。
 * 口径：已发现=backlinks 表条数；已分析=analysis 表条数；
 *      队列中=backlinks 未分析的；博客评论资源=analysis 中 ready/captcha 条数（与资源库筛选一致）。
 * 打内存版 chrome.* / indexedDB 最小桩，不启动浏览器。
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { installIdbStub } from './stubs.mjs';

installIdbStub();

// ---------- 内存版 chrome.* 最小桩 ----------
const storeData = {};
const listeners = {};
const capture = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => (k in storeData ? { [k]: storeData[k] } : {}),
      set: async (obj) => { Object.assign(storeData, obj); },
      remove: async (k) => { delete storeData[k]; },
    },
  },
  runtime: {
    onMessage: capture('onMessage'),
    onInstalled: capture('onInstalled'),
    onStartup: capture('onStartup'),
    // 广播推送（stateChanged）：测试环境无接收方，模拟拒绝以覆盖 broadcast 的 catch
    sendMessage: () => Promise.reject(new Error('no receiver')),
  },
  sidePanel: { setPanelBehavior: async () => {} },
  alarms: { create: () => {}, clear: () => {}, onAlarm: capture('onAlarm') },
  tabs: { onRemoved: capture('onRemoved'), onUpdated: capture('onUpdated') },
};

let idbPutAll, idbGetAll, getState, resetStatsRefreshDebounce;
const sendMsg = (msg) => new Promise((resolve) => listeners.onMessage(msg, {}, resolve));


before(async () => {
  ({ resetStatsRefreshDebounce } = await import('../extension/background/service-worker.js'));
  ({ idbPutAll, idbGetAll } = await import('../extension/lib/idb.js'));
  ({ getState } = await import('../extension/lib/storage.js'));

  storeData.bcm_store = {
    collectState: {
      status: 'idle', mode: 'collect', targetDomain: 'example.com',
      discovered: 0, analyzed: 0, matched: 0, queued: 0,
      queue: [], seeds: [], seen: [],
    },
  };
  const bl = (url) => ({ targetDomain: 'example.com', url, domain: 'b.com', addedAt: 2 });
  await idbPutAll('backlinks', [
    bl('https://a.com/1'), bl('https://a.com/2'), bl('https://a.com/3'),
    bl('https://a.com/4'), bl('https://a.com/5'),
    { targetDomain: 'other.com', url: 'https://x.com/9', domain: 'x.com', addedAt: 1 }, // 其它域名不计入
  ]);
  const an = (url, status, reason) => ({ targetDomain: 'example.com', url, status, reason, checkedAt: 1 });
  await idbPutAll('analysis', [
    an('https://a.com/1', 'ready', '命中，可发布'),
    an('https://a.com/2', 'captcha', '命中，有验证码'),
    an('https://a.com/3', 'invalid', '页面加载超时，已强制中断加载'),
  ]);
});

test('AI 设置：切换智谱后快照只暴露是否有当前 Key，旧 OpenRouter 配置保留', async () => {
  const st = getState();
  let res = await sendMsg({ type: 'setSettings', patch: { aiProvider: 'zhipu', openrouterKey: 'or-key', zhipuKey: '',
    zhipuModels: { classify: 'glm-5.3-flash' } } });
  assert.equal(res.snapshot.settings.hasKey, false);
  assert.equal(res.snapshot.settings.aiProvider, 'zhipu');
  assert.equal(JSON.stringify(res.snapshot).includes('or-key'), false);
  res = await sendMsg({ type: 'setSettings', patch: { zhipuKey: 'zhipu-secret' } });
  assert.equal(res.snapshot.settings.hasKey, true);
  assert.equal(JSON.stringify(res.snapshot).includes('zhipu-secret'), false);
  res = await sendMsg({ type: 'setSettings', patch: { aiProvider: 'openrouter' } });
  assert.equal(res.snapshot.settings.hasKey, true);
  assert.equal(st.settings.openrouterKey, 'or-key');
  assert.equal(st.settings.zhipuKey, 'zhipu-secret');
  st.settings.openrouterKey = '';
  st.settings.zhipuKey = '';
});

test('后台禁止扩展代点网页 Submit（仅人工核对记账或跳过）', async () => {
  const res = await sendMsg({ type: 'pub:decision', decision: 'submit' });
  assert.equal(res.ok, false);
  assert.match(res.error, /不代替用户点击/);
});

test('getSnapshot：空闲时按 IndexedDB 口径刷新四个统计', async () => {
  const res = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res.ok, true);
  const c = res.snapshot.collect;
  assert.equal(c.discovered, 5); // backlinks 表该域名条数
  assert.equal(c.analyzed, 3);   // analysis 表条数
  assert.equal(c.queued, 2);     // backlinks 未分析（5 - 3）
  assert.equal(c.matched, 2);    // analysis 中 ready/captcha（与资源库筛选一致）
});

test('getSnapshot/getSeeds：种子数量来自 IDB，列表按发现时间倒序', async () => {
  await idbPutAll('seeds', [
    { domain: 'old.org', fromUrl: 'https://a.com/1', seenAt: 1 },
    { domain: 'new.org', fromUrl: 'https://a.com/2', seenAt: 2 },
  ]);
  resetStatsRefreshDebounce();
  const snap = await sendMsg({ type: 'getSnapshot' });
  assert.equal(snap.snapshot.collect.seeds, 2);
  const list = await sendMsg({ type: 'getSeeds' });
  assert.deepEqual(list.seeds.map((r) => r.domain), ['new.org', 'old.org']);
});

test('getSnapshot：运行中不刷新，保持运行态计数', async () => {
  const cs = getState().collectState;
  cs.status = 'running';
  cs.discovered = 99;
  const res = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res.snapshot.collect.discovered, 99);
  cs.status = 'idle';
});

test('getSnapshot：targetDomain 丢失时从 IndexedDB 恢复最近收集的域名', async () => {
  resetStatsRefreshDebounce();
  const cs = getState().collectState;
  cs.targetDomain = '';
  const res = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res.snapshot.collect.targetDomain, 'example.com'); // addedAt 最新的域名
  assert.equal(res.snapshot.collect.discovered, 5);
  assert.equal(res.snapshot.collect.analyzed, 3);
  assert.equal(res.snapshot.collect.queued, 2);
  assert.equal(res.snapshot.collect.matched, 2);
  assert.equal(cs.targetDomain, 'example.com'); // 已写回状态
});

test('getSnapshot：短时间内重复触发去抖，只刷新一次', async () => {
  resetStatsRefreshDebounce();
  const cs = getState().collectState;
  const first = await sendMsg({ type: 'getSnapshot' });
  assert.equal(first.snapshot.collect.discovered, 5); // 第一次正常刷新
  cs.discovered = 77; // 若再次刷新会被覆盖回 5
  const second = await sendMsg({ type: 'getSnapshot' });
  assert.equal(second.snapshot.collect.discovered, 77); // 第二次被去抖跳过，保持原值
  resetStatsRefreshDebounce();
});

test('getSnapshot：resources 由 analysis 命中记录派生（不经内存态），含 enabled/published 标记', async () => {
  const res = await sendMsg({ type: 'getSnapshot' });
  const urls = res.snapshot.resources.map((r) => r.url).sort();
  assert.deepEqual(urls, ['https://a.com/1', 'https://a.com/2']); // invalid 不入选
  assert.ok(res.snapshot.resources.every((r) => r.enabled === true && r.published === false));
  assert.equal('resources' in getState(), false); // 内存态不存资源
});

test('getSnapshot：published 标记按当前任务目标地址判定', async () => {
  await idbPutAll('published', [
    { url: 'https://a.com/1', targetUrl: 'https://me.com', taskName: 't1', publishedAt: 10 },
    { url: 'https://a.com/2', targetUrl: 'https://other.com', taskName: 't2', publishedAt: 10 },
  ]);
  getState().assistantTask.targetUrl = 'https://me.com';
  const res = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res.snapshot.resources.find((r) => r.url === 'https://a.com/1').published, true);  // 当前任务目标发布过
  assert.equal(res.snapshot.resources.find((r) => r.url === 'https://a.com/2').published, false); // 只给别的目标发布过
});

test('getLibraryResources：取 analysis 表中命中结论（ready/captcha）的记录', async () => {
  const res = await sendMsg({ type: 'getLibraryResources' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.resources.map((r) => r.url), ['https://a.com/1', 'https://a.com/2']); // invalid 不入选，captcha 也算命中
  const row = res.resources[0];
  assert.equal(row.domain, 'a.com');
  assert.equal(row.targetDomain, 'example.com');
  assert.equal(row.type, 'blog_comment');
  assert.equal(row.status, 'ready');
  assert.equal(row.enabled, true); // 旧数据无 enabled 字段，默认启用
  assert.equal(row.published, true); // 上个用例已把 a.com/1 按当前任务目标 me.com 写入 published 表
  assert.equal(res.resources[1].published, false); // a.com/2 只给别的目标发布过，对当前任务算未发布
});

test('setLibraryEnabled：停用只改标记不删数据，快照资源同步停用', async () => {
  const res = await sendMsg({ type: 'setLibraryEnabled', keys: [['example.com', 'https://a.com/1']], enabled: false });
  assert.equal(res.ok, true);
  const lib = await sendMsg({ type: 'getLibraryResources' });
  assert.equal(lib.resources.length, 2); // 数据保留，两条命中记录都还在
  assert.equal(lib.resources.find((r) => r.url === 'https://a.com/1').enabled, false);
  assert.equal(lib.resources.find((r) => r.url === 'https://a.com/2').enabled, true);
  // 快照里的资源（建任务过滤用）同步为停用
  assert.equal(res.snapshot.resources.find((r) => r.url === 'https://a.com/1').enabled, false);
  assert.equal(res.snapshot.resources.find((r) => r.url === 'https://a.com/2').enabled, true);
});

test('setLibraryEnabled：批量启停（总开关）', async () => {
  const keys = [['example.com', 'https://a.com/1'], ['example.com', 'https://a.com/2']];
  await sendMsg({ type: 'setLibraryEnabled', keys, enabled: false });
  let lib = await sendMsg({ type: 'getLibraryResources' });
  assert.ok(lib.resources.every((r) => r.enabled === false));
  await sendMsg({ type: 'setLibraryEnabled', keys, enabled: true });
  lib = await sendMsg({ type: 'getLibraryResources' });
  assert.ok(lib.resources.every((r) => r.enabled === true));
});

test('alarm：SW 回收后卡住的 stopping 状态被收尾为 idle', async () => {
  const cs = getState().collectState;
  cs.status = 'stopping';
  cs.phase = 'phaseStopping';
  listeners.onAlarm({ name: 'bcm-tick' });
  // alarm 处理器是异步 IIFE，轮询等待收尾完成
  for (let i = 0; i < 100 && getState().collectState.status !== 'idle'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(getState().collectState.status, 'idle');
  assert.equal(getState().collectState.phase, 'stopCollect');
});

test('getSnapshot：publish 携带助手页所需的扩展字段（refDomain/uiStatus/manual），settings 含 aiTimeoutMs', async () => {
  const st = getState();
  st.publishRuntime = {
    resourceUrl: 'https://a.com/1', stage: 'awaiting_review', tabId: 7,
    refDomain: 'example.com', uiStatus: { key: 'asstReady' },
    manual: {
      sumTitle: '标题', summary: '摘要', artLang: '中文',
      comment: '评论内容', translation: '译文',
      identity: { name: 'Nick', email: 'nick@x.com', website: '' },
    },
  };
  const res = await sendMsg({ type: 'getSnapshot' });
  const p = res.snapshot.publish;
  assert.equal(p.resourceUrl, 'https://a.com/1');
  assert.equal(p.stage, 'awaiting_review');
  assert.equal(p.refDomain, 'example.com');
  assert.deepEqual(p.uiStatus, { key: 'asstReady' });
  assert.deepEqual(p.manual, {
    sumTitle: '标题', summary: '摘要', artLang: '中文',
    comment: '评论内容', translation: '译文',
    formDetected: false, formKind: '', commentPolicy: '', bodyLinkAvailable:false, includeBodyLink:false, name: 'Nick', email: 'nick@x.com',
  });
  assert.equal(typeof res.snapshot.settings.aiTimeoutMs, 'number'); // 助手页步骤按钮看门狗用
  // publishRuntime 为 null 时 publish 为 null（现有行为）
  st.publishRuntime = null;
  const res2 = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res2.snapshot.publish, null);
});

test('setAssistantTask：保存助手页「当前任务」配置并随快照下发', async () => {
  const res = await sendMsg({
    type: 'setAssistantTask',
    name: 'Canva', targetUrl: ' https://www.canva.com/ ', siteIntro: '在线设计工具', mainKeyword: 'canva',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.snapshot.assistantTask, {
    name: 'Canva', targetUrl: 'https://www.canva.com/', siteIntro: '在线设计工具', mainKeyword: 'canva',
  });
  // 持久化：重新 getSnapshot 仍在
  const res2 = await sendMsg({ type: 'getSnapshot' });
  assert.equal(res2.snapshot.assistantTask.targetUrl, 'https://www.canva.com/');
});

test('项目：保存两站并跨天切换，进度来自 published 历史，切换不清空已发记录', async () => {
  assert.equal((await sendMsg({ type: 'saveProject', name: '站点A', targetUrl: 'https://a.example/' })).ok, true);
  assert.equal((await sendMsg({ type: 'saveProject', name: '站点B', targetUrl: 'https://b.example/' })).ok, true);
  await idbPutAll('published', [{ url: 'https://a.com/1', targetUrl: 'https://a.example/', status: 'ok' },
    { url: 'https://a.com/2', targetUrl: 'https://b.example', status: 'pending' }]);
  assert.equal((await sendMsg({ type: 'setProjectMode', id: 'https://a.example', mode: 'sequence' })).ok, true);
  const selected = await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  assert.equal(selected.snapshot.projects.find((p) => p.id === 'https://a.example').mode, 'sequence');
  assert.equal(selected.snapshot.assistantTask.targetUrl, 'https://a.example');
  assert.equal(selected.snapshot.resources.find((r) => r.url === 'https://a.com/1').published, true);
  assert.equal(selected.snapshot.resources.find((r) => r.url === 'https://a.com/2').published, false);
  assert.deepEqual(selected.snapshot.projects.map((p) => [p.name, p.confirmed]), [['站点A', 1], ['站点B', 1]]);
  const other = await sendMsg({ type: 'selectProject', id: 'https://b.example' });
  assert.equal(other.snapshot.resources.find((r) => r.url === 'https://a.com/2').published, true);
  assert.equal(other.snapshot.resources.find((r) => r.url === 'https://a.com/1').published, false);
  assert.equal((await idbGetAll('published')).length >= 2, true);
});

test('重新打开项目：跳过只记本项目进度，重取快照仍保留，且不伪造已发', async () => {
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const skipped = await sendMsg({ type: 'project:skip', targetUrl: 'https://a.example/', url: 'https://a.com/2' });
  assert.equal(skipped.ok, true);
  assert.equal((await sendMsg({ type: 'project:skip', targetUrl: 'https://b.example', url: 'https://a.com/1' })).ok, false);
  const again = await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const row = again.snapshot.projects.find((p) => p.id === 'https://a.example');
  assert.equal(row.skipped, 1);
  assert.equal(row.confirmed, 1);
  assert.equal((await idbGetAll('projectSkips')).length, 1);
  assert.equal((await idbGetAll('published')).some((p) => p.url === 'https://a.com/2' && p.targetUrl === 'https://a.example'), false);
});

test('修改项目：同目标网址可更新介绍；换目标网址被拒绝，历史不迁移', async () => {
  const updated = await sendMsg({ type: 'updateProject', id: 'https://a.example',
    name: '改名后的 A', targetUrl: 'https://a.example/', siteIntro: '新版介绍', mainKeyword: 'new' });
  assert.equal(updated.ok, true);
  assert.equal(updated.snapshot.projects.find((p) => p.id === 'https://a.example').siteIntro, '新版介绍');
  const rejected = await sendMsg({ type: 'updateProject', id: 'https://a.example',
    name: '误改网址', targetUrl: 'https://b.example' });
  assert.equal(rejected.ok, false);
  assert.equal((await sendMsg({ type: 'selectProject', id: 'https://a.example' })).snapshot.assistantTask.name, '改名后的 A');
});

test('deleteLibraryResource：同时删除 analysis 与 backlinks 记录，资源库剔除该资源', async () => {
  const res = await sendMsg({ type: 'deleteLibraryResource', targetDomain: 'example.com', url: 'https://a.com/2' });
  assert.equal(res.ok, true);
  // 资源库只剩 a.com/1（a.com/3 本来就是 invalid 不入选）
  const lib = await sendMsg({ type: 'getLibraryResources' });
  assert.deepEqual(lib.resources.map((r) => r.url), ['https://a.com/1']);
  // backlinks 同步删除：不会回到「队列中」被下次分析重跑回库
  const links = await idbGetAll('backlinks');
  assert.equal(links.some((r) => r.url === 'https://a.com/2'), false);
  assert.equal(links.some((r) => r.url === 'https://a.com/1'), true); // 其它记录不受影响
  // 快照资源同步剔除
  assert.deepEqual(res.snapshot.resources.map((r) => r.url), ['https://a.com/1']);
});

test('deleteLibraryResource：缺少 URL 拒绝', async () => {
  const res = await sendMsg({ type: 'deleteLibraryResource', targetDomain: 'example.com', url: '' });
  assert.equal(res.ok, false);
});

test('切换项目清除旧项目待确认内容；重复选择同项目保留会话', async () => {
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const st = getState();
  st.publishRuntime = { resourceUrl: 'https://blog.example/switch', tabId: 5,
    stage: 'awaiting_review', manual: { comment: '<a href="https://a.example">A</a>' } };
  const same = await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  assert.equal(same.snapshot.publish.stage, 'awaiting_review');
  const other = await sendMsg({ type: 'selectProject', id: 'https://b.example' });
  assert.equal(other.snapshot.publish, null);
  assert.equal(st.publishRuntime, null);
});

test('失败记录、备注和重试按项目隔离；失败不冒充发布成功', async () => {
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const url = 'https://retry.example/post';
  await idbPutAll('analysis', [{ targetDomain: 'peer.example', url, status: 'ready' }]);
  const result = await sendMsg({ type: 'project:skip', targetUrl: 'https://a.example', url,
    status: 'failed', note: '站点拒绝链接' });
  assert.equal(result.ok, true);
  const row = result.snapshot.projectHistory.find((r) => r.url === url);
  assert.equal(row.status, 'failed');
  assert.equal(row.comment, '站点拒绝链接');
  assert.equal((await sendMsg({ type: 'getBatchQueue' })).resources.some((r) => r.url === url), false);
  const other = await sendMsg({ type: 'selectProject', id: 'https://b.example' });
  assert.equal(other.snapshot.projectHistory.some((r) => r.url === url), false);
  assert.equal((await sendMsg({ type: 'getBatchQueue' })).resources.some((r) => r.url === url), true);
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  await sendMsg({ type: 'project:retry', targetUrl: 'https://a.example', url });
  assert.equal((await sendMsg({ type: 'getBatchQueue' })).resources.some((r) => r.url === url), true);
});

test('资源失效跨项目同步，恢复可用也同步，发布历史保持原样', async () => {
  const url = 'https://shared.example/post';
  const keys = [['peer-one.example', url], ['peer-two.example', url]];
  await idbPutAll('analysis', keys.map(([targetDomain, url]) => ({ targetDomain, url, status: 'ready' })));
  await sendMsg({ type: 'setLibraryEnabled', keys, enabled: false });
  for (const id of ['https://a.example', 'https://b.example']) {
    await sendMsg({ type: 'selectProject', id });
    assert.equal((await sendMsg({ type: 'getBatchQueue' })).resources.some((r) => r.url === url), false);
  }
  await sendMsg({ type: 'setLibraryEnabled', keys, enabled: true });
  for (const id of ['https://a.example', 'https://b.example']) {
    await sendMsg({ type: 'selectProject', id });
    assert.equal((await sendMsg({ type: 'getBatchQueue' })).resources.some((r) => r.url === url), true);
  }
});

test('资源标注按 URL 全局共用，不改变项目结果或启停状态', async () => {
  const url = 'https://annotated.example/post';
  await idbPutAll('analysis', [
    { targetDomain: 'source-a.example', url, status: 'ready', enabled: true },
    { targetDomain: 'source-b.example', url, status: 'ready', enabled: false },
  ]);
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const before = (await idbGetAll('published')).length;
  const saved = await sendMsg({ type: 'setResourceAnnotations', url, annotations: {
    verification: 'verified', captcha: 'yes', moderation: 'yes', note: '通常两天审核',
  } });
  assert.equal(saved.ok, true);
  const stored = (await idbGetAll('analysis')).filter((r) => r.url === url);
  assert.deepEqual(stored.map((r) => r.enabled), [true, false]);
  assert.deepEqual(stored[0].annotations, stored[1].annotations);
  assert.equal((await idbGetAll('published')).length, before);
  await sendMsg({ type: 'selectProject', id: 'https://b.example' });
  const resources = (await sendMsg({ type: 'getLibraryResources' })).resources.filter((r) => r.url === url);
  assert.equal(resources[0].annotations.verification, 'verified');
  assert.equal(resources[0].annotations.captcha, 'yes');
  assert.equal(resources[0].annotations.moderation, 'yes');
  assert.equal(resources[0].annotations.note, '通常两天审核');
  assert.equal(resources[0].projectStatus, 'unprocessed');
});

test('资源本身需审核与某项目待审核分别显示，项目切换不带走结果', async () => {
  const url = 'https://separate-status.example/post';
  await idbPutAll('analysis', [{ targetDomain: 'source.example', url, status: 'captcha' }]);
  await idbPutAll('published', [{ url, targetUrl: 'https://a.example', status: 'pending', comment: '昨天已提交' }]);
  await sendMsg({ type: 'selectProject', id: 'https://a.example' });
  const first = (await sendMsg({ type: 'getLibraryResources' })).resources.find((r) => r.url === url);
  assert.equal(first.annotations.verification, 'unverified');
  assert.equal(first.annotations.captcha, 'yes');
  assert.equal(first.annotations.moderation, 'unknown');
  assert.equal(first.projectStatus, 'pending');
  assert.equal(first.projectNote, '昨天已提交');
  await sendMsg({ type: 'selectProject', id: 'https://b.example' });
  const other = (await sendMsg({ type: 'getLibraryResources' })).resources.find((r) => r.url === url);
  assert.equal(other.projectStatus, 'unprocessed');
  assert.equal(other.annotations.moderation, 'unknown');
});

test('重复导入或从新来源导入同 URL 保留人工标注，新资源默认待验证', async () => {
  const url = 'https://annotated.example/post';
  const response = await sendMsg({ type: 'importResources', rows: [
    { targetDomain: 'source-c.example', url, status: 'ready' },
    { targetDomain: 'source-new.example', url: 'https://new-unverified.example/post', status: 'ready' },
  ] });
  assert.equal(response.ok, true);
  const rows = (await sendMsg({ type: 'getLibraryResources' })).resources;
  const same = rows.find((r) => r.url === url && r.targetDomain === 'source-c.example');
  assert.equal(same.annotations.verification, 'verified');
  assert.equal(same.annotations.moderation, 'yes');
  assert.equal(same.annotations.note, '通常两天审核');
  const added = rows.find((r) => r.url === 'https://new-unverified.example/post');
  assert.equal(added.annotations.verification, 'unverified');
  assert.equal(added.annotations.captcha, 'unknown');
});

test('资源标注拒绝不存在的 URL 和非法选项', async () => {
  assert.equal((await sendMsg({ type: 'setResourceAnnotations', url: 'https://missing-resource.example',
    annotations: { verification: 'verified', captcha: 'no', moderation: 'no' } })).ok, false);
  assert.equal((await sendMsg({ type: 'setResourceAnnotations', url: 'https://annotated.example/post',
    annotations: { verification: 'verified', captcha: 'maybe', moderation: 'yes' } })).ok, false);
});

test('正文外链证据在资源库、工作台快照及重复导入中保持一致', async () => {
  const url = 'https://shared-evidence.example/post';
  const evidence = { found: true, exampleUrl: 'https://external.example/guide', checkedAt: 100 };
  await idbPutAll('analysis', [{ targetDomain: 'source-a', url, status: 'ready', commentLinks: evidence }]);
  assert.equal((await sendMsg({ type: 'importResources', rows: [{ targetDomain: 'source-b', url }] })).ok, true);
  const rows = (await sendMsg({ type: 'getLibraryResources' })).resources.filter((r) => r.url === url);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.deepEqual(row.commentLinks, evidence);
  const snapshot = (await sendMsg({ type: 'getSnapshot' })).snapshot;
  assert.deepEqual(snapshot.resources.find((r) => r.url === url).commentLinks, evidence);
});

test('登录要求与完整共享备注跨来源、跨项目展示，重复导入保持人工标签', async () => {
  const url = 'https://login-note.example/post';
  await idbPutAll('analysis', [
    { targetDomain: 'first', url, status: 'ready' }, { targetDomain: 'second', url, status: 'ready' },
  ]);
  const annotations = { verification: 'verified', login: 'yes', captcha: 'unknown', moderation: 'yes', note: '需登录\n使用团队帐号，提交后等待审核' };
  assert.equal((await sendMsg({ type: 'setResourceAnnotations', url, annotations })).ok, true);
  await sendMsg({ type: 'importResources', rows: [{ targetDomain: 'third', url }] });
  for (const id of ['https://a.example', 'https://b.example']) {
    await sendMsg({ type: 'selectProject', id });
    const snap = (await sendMsg({ type: 'getSnapshot' })).snapshot;
    assert.equal(snap.resources.find((r) => r.url === url).annotations.login, 'yes');
    assert.equal(snap.resources.find((r) => r.url === url).annotations.note, annotations.note);
  }
  for (const row of (await sendMsg({ type: 'getLibraryResources' })).resources.filter((r) => r.url === url)) {
    assert.equal(row.annotations.login, 'yes'); assert.equal(row.annotations.note, annotations.note);
  }
  assert.equal((await sendMsg({ type: 'setResourceAnnotations', url, annotations: { ...annotations, login: 'maybe' } })).ok, false);
});

test('全新导入资源初始待验证，即使 Excel 带验证码或链接策略', async () => {
  const url = 'https://fresh-unverified.example/post';
  await sendMsg({ type: 'importResources', rows: [{ url, targetDomain: 'import', status: 'captcha', linkStrategy: 'both', linkFormat: 'html' }] });
  const row = (await sendMsg({ type: 'getLibraryResources' })).resources.find((r) => r.url === url);
  assert.equal(row.annotations.verification, 'unverified');
  assert.equal(row.annotations.captcha, 'yes');
  assert.equal(row.enabled, true);
});

test('DR 跨来源共享、重复导入保留，新的有效值覆盖旧值，快照一致', async () => {
  const url = 'https://dr-resource.example/post';
  await sendMsg({ type: 'importResources', rows: [{ url, targetDomain: 'peer-a', domainRating: 45 }] });
  await sendMsg({ type: 'setResourceAnnotations', url, annotations: { verification: 'verified', login: 'yes', captcha: 'unknown', moderation: 'unknown', note: '需要账号' } });
  await sendMsg({ type: 'importResources', rows: [{ url, targetDomain: 'peer-b' }] });
  await sendMsg({ type: 'importResources', rows: [{ url, targetDomain: 'peer-a', domainRating: 0 }] });
  await sendMsg({ type: 'importResources', rows: [{ url, targetDomain: 'peer-b', domainRating: null }] });
  const rows = (await sendMsg({ type: 'getLibraryResources' })).resources.filter((r) => r.url === url);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.domainRating, 0);
    assert.equal(row.annotations.verification, 'verified');
    assert.equal(row.annotations.note, '需要账号');
  }
  const snap = (await sendMsg({ type: 'getSnapshot' })).snapshot;
  assert.equal(snap.resources.find((r) => r.url === url).domainRating, 0);
});

test('手动新增 URL 默认待验证并加入项目队列，保留原失效链接且拒绝重复', async () => {
  const oldUrl='https://manual-add.example/old',url='https://manual-add.example/new?a=1';
  await idbPutAll('analysis',[{targetDomain:'peer',url:oldUrl,status:'ready',enabled:false}]);
  const added=await sendMsg({type:'addResourceUrl',url:'  '+url+'#comment  '});
  assert.equal(added.ok,true);
  const resource=added.snapshot.resources.find(r=>r.url===url);
  assert.equal(resource.annotations.verification,'unverified');
  assert.equal(resource.enabled,true);
  assert.equal(added.snapshot.resources.find(r=>r.url===oldUrl).enabled,false);
  const queue=await sendMsg({type:'getBatchQueue'});
  assert.ok(queue.resources.some(r=>r.url===url));
  assert.equal((await sendMsg({type:'addResourceUrl',url:url+'#other'})).code,'resourceUrlExists');
  assert.equal((await sendMsg({type:'addResourceUrl',url:oldUrl})).code,'resourceUrlExists');
  for(const invalid of ['','example.com','javascript:alert(1)','https://user:pass@example.com']) {
    assert.equal((await sendMsg({type:'addResourceUrl',url:invalid})).code,'resourceUrlInvalid');
  }
});

test('每日计划与已提交：多内页归同一项目，人工确认不等待链接，也不自动验证资源', async () => {
  const { localDay } = await import('../extension/lib/daily-plan.js');
  const { idbGet, idbPut } = await import('../extension/lib/idb.js');
  const home='https://daily-plan.example', inner=home+'/tool', url='https://daily-resource.example/article', date=localDay();
  let r=await sendMsg({type:'saveProject',name:'每日计划测试',targetUrl:home});
  assert.equal(r.ok,true); assert.equal(r.snapshot.dailyPlan.total,10);
  r=await sendMsg({type:'dailyPlan:save',projectId:home,date,targets:[{targetUrl:home,count:18},{targetUrl:inner,count:1},{targetUrl:home+'/other',count:1}]});
  assert.equal(r.ok,true); assert.equal(r.snapshot.dailyPlan.total,20);
  assert.equal((await sendMsg({type:'dailyPlan:get',date:'2026-02-30'})).ok,false);
  await idbPutAll('analysis',[{targetDomain:'peer-a',url,status:'ready',annotations:{verification:'unverified'}},
    {targetDomain:'peer-b',url,status:'ready'},{targetDomain:'peer-a',url:url+'/keep',status:'ready'}]);
  await idbPutAll('backlinks',[{targetDomain:'peer-a',url},{targetDomain:'peer-b',url}]);
  r=await sendMsg({type:'dailyPlan:selectTarget',projectId:home,targetUrl:inner,url});
  assert.equal(r.ok,true); assert.equal(r.snapshot.assistantTask.projectId,home);
  assert.equal(r.snapshot.assistantTask.targetUrl,inner);
  // 模拟持久化的人工点击状态，不读取或模拟网页 DOM。
  await idbPut('publishAttempts',{id:'daily-manual',url,targetUrl:inner,projectId:home,mode:'manual',state:'submitting',tabId:12});
  getState().publishRuntime={sourceUrl:url,resourceUrl:url,tabId:12,stage:'awaiting_review',manual:{comment:'准备的评论'}};
  const query=chrome.tabs.query;
  chrome.tabs.query=async()=>[{id:12,url:url+'/thanks'}];
  try {
    r=await sendMsg({type:'pub:markSubmitted',resourceUrl:url,expectedTabId:12,expectedTargetUrl:inner,note:'人工提交'});
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.equal(r.snapshot.dailyPlan.done,1);
    assert.equal(r.snapshot.dailyPlan.targets.find((t)=>t.targetUrl===inner).remaining,0);
    const row=await idbGet('published',[url,inner]);
    assert.equal(row.status,'submitted'); assert.equal(row.projectId,home);
    assert.equal(row.backlinkCheck.status,'pending');
    assert.equal(row.backlinkCheck.nextCheckAt-row.submittedAt,86400000);
    assert.equal((await idbGet('analysis',['peer-a',url])).annotations.verification,'unverified');
    assert.equal((await idbGet('publishAttempts',[url,inner])).state,'confirmed');
    assert.equal((await sendMsg({type:'pub:markSubmitted',resourceUrl:url,expectedTabId:12,expectedTargetUrl:inner})).ok,false);
  } finally { chrome.tabs.query=query; }
  r=await sendMsg({type:'selectProject',id:home});
  assert.equal(r.snapshot.projectHistory.some((p)=>p.url===url && p.targetUrl===inner),true);
  assert.equal(r.snapshot.dailyPlan.done,1);
  assert.equal((await sendMsg({type:'getBatchQueue'})).resources.some((row)=>row.url===url),false,'换目标后不能再次评论同一来源页');
  // 只删除这个来源页面的全部归档，保留同域其他页面和提交历史。
  r=await sendMsg({type:'deleteLibraryResource',url}); assert.equal(r.ok,true);
  assert.equal((await idbGetAll('analysis')).some((row)=>row.url===url),false);
  assert.equal((await idbGetAll('backlinks')).some((row)=>row.url===url),false);
  assert.equal((await idbGetAll('analysis')).some((row)=>row.url===url+'/keep'),true);
  assert.ok(await idbGet('published',[url,inner])); assert.equal(r.snapshot.dailyPlan.done,1);
  r=await sendMsg({type:'dailyPlan:save',projectId:home,date,targets:[{targetUrl:home,count:3}]});
  assert.equal(r.ok,true); assert.equal(r.snapshot.dailyPlan.done,1); assert.equal(r.snapshot.dailyPlan.remaining,2);
  const tomorrow=localDay(Date.now()+86400000);
  const nextDay = await sendMsg({type:'dailyPlan:get',date:tomorrow});
  assert.equal(nextDay.plan.targets[0].count,3);
  assert.equal(nextDay.progress.done,0);
  assert.equal(nextDay.progress.remaining,3);
});
test('昨天失败后重新加入，今天未开始批次的人工提交按今天计数并排24小时回查', async () => {
  const { idbPut, idbGet } = await import('../extension/lib/idb.js');
  const home='https://retry-date.example',url='https://retry-resource.example/post',oldTime=Date.now()-86400000;
  await sendMsg({type:'saveProject',name:'跨日重试',targetUrl:home});
  await idbPut('projectSkips',{projectId:home,targetUrl:home,url,status:'failed',skippedAt:oldTime});
  await idbPut('publishAttempts',{id:'old-failed',url,projectId:home,targetUrl:home,state:'failed',mode:'manual',
    operationId:'yesterday',clickedAt:oldTime,tabId:31,batchId:'old-batch'});
  assert.equal((await sendMsg({type:'project:retry',targetUrl:home,url})).ok,true);
  assert.equal((await idbGet('publishAttempts',[url,home])).state,'cancelled');
  getState().publishRuntime={sourceUrl:url,resourceUrl:url,tabId:31,operationId:'today',stage:'awaiting_review',manual:{}};
  const query=chrome.tabs.query;chrome.tabs.query=async()=>[{id:31,url}];
  const before=Date.now();
  try {
    const r=await sendMsg({type:'pub:markSubmitted',resourceUrl:url,expectedTabId:31,expectedTargetUrl:home,expectedProjectId:home});
    assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.snapshot.dailyPlan.done,1);
    const row=await idbGet('published',[url,home]);
    assert.ok(row.submittedAt>=before);assert.equal(row.backlinkCheck.nextCheckAt,row.submittedAt+86400000);
    assert.equal((await idbGet('publishAttempts',[url,home])).clickedAt,row.submittedAt);
  } finally {chrome.tabs.query=query;}
});

test('每日锚文本配置通过消息保存并回读，人工提交沿用实际点击词且累计到快照', async () => {
  const {localDay}=await import('../extension/lib/daily-plan.js');
  const {idbPut,idbGet}=await import('../extension/lib/idb.js');
  const home='https://anchors-plan.example',inner=home+'/answers',date=localDay(),url='https://anchors-blog.example/post';
  let r=await sendMsg({type:'saveProject',name:'锚文本计划',targetUrl:home});
  assert.equal(r.ok,true);
  const targets=[{targetUrl:home,count:3,anchors:[home],brandAnchors:['hint answer','hintanswer'],brandPercent:51},
    {targetUrl:inner,count:2,anchors:['spelling bee answers today']}];
  r=await sendMsg({type:'dailyPlan:save',projectId:home,date,targets});
  assert.equal(r.ok,true,JSON.stringify(r));
  const saved=await sendMsg({type:'dailyPlan:get',date});
  assert.deepEqual(saved.plan.targets[0].anchors,[home,'hint answer','hintanswer']);
  assert.equal('brandPercent' in saved.plan.targets[0],false);
  await sendMsg({type:'dailyPlan:selectTarget',projectId:home,targetUrl:inner,url});
  await idbPut('publishAttempts',{id:'anchor-click',url,targetUrl:inner,projectId:home,mode:'manual',state:'submitting',
    tabId:12,clickedAt:Date.now(),commentText:`<a href="${inner}\n">spelling bee answers today</a>`});
  getState().publishRuntime={sourceUrl:url,resourceUrl:url,tabId:12,stage:'awaiting_review',manual:{comment:'旧生成内容'}};
  const query=chrome.tabs.query;
  chrome.tabs.query=async()=>[{id:12,url:url+'/thanks'}];
  try {
    r=await sendMsg({type:'pub:markSubmitted',resourceUrl:url,expectedTabId:12,expectedTargetUrl:inner});
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.equal((await idbGet('published',[url,inner])).anchorText,'spelling bee answers today');
    assert.equal(r.snapshot.dailyPlan.anchorCounts['spelling bee answers today'],1);
    assert.equal(r.snapshot.dailyPlan.targets.find((t)=>t.targetUrl===inner).anchorDone,1);
  } finally { chrome.tabs.query=query; }
});

test('定时任务入口读取真实 Chrome alarm 和持久排期，展示全项目且不触发执行',async()=>{
  const {idbPut}=await import('../extension/lib/idb.js');
  const home='https://scheduled.example',targetUrl=home+'/page',url='https://scheduled-blog.example/post';
  const at=Date.now()+86400000;
  await idbPut('projects',{id:home,name:'定时项目',targetUrl:home});
  await idbPut('published',{url,targetUrl,projectId:home,backlinkCheck:{publishedAt:Date.now(),nextCheckAt:at,firstChecked:false,error:''}});
  const get=chrome.alarms.get,create=chrome.alarms.create;let created=0;
  chrome.alarms.create=()=>{created++;};
  chrome.alarms.get=async(name)=>{assert.equal(name,'bcm-backlink-checks');return {scheduledTime:at-1000};};
  try {
    let result=await sendMsg({type:'scheduledTasks:get'});
    assert.equal(result.ok,true);assert.equal(result.scheduler.registered,true);assert.equal(result.scheduler.nextWakeAt,at-1000);
    const task=result.tasks.find((r)=>r.url===url);
    assert.equal(task.targetUrl,targetUrl);assert.equal(task.projectName,'定时项目');assert.equal(task.state,'waiting');
    chrome.alarms.get=async()=>undefined;
    result=await sendMsg({type:'scheduledTasks:get'});assert.equal(result.scheduler.registered,false);
    chrome.alarms.get=async()=>{throw new Error('不可读取');};
    result=await sendMsg({type:'scheduledTasks:get'});assert.equal(result.scheduler.registered,null);
    assert.equal(created,0);
  } finally {chrome.alarms.get=get;chrome.alarms.create=create;}
});


test('品牌昵称人工确认绑定当前页面和样例，提交中拒绝，保留身份并清除旧正文',async()=>{
  const {idbClear,idbPut} = await import('../extension/lib/idb.js');
  const {PublishAssistant} = await import('../extension/background/publish.js');
  await idbClear('publishAttempts');
  const st=getState(),home='https://review-home.example',url='https://review-page.example/post';
  st.assistantTask={projectId:home,targetUrl:home};
  const identity={name:'品牌',email:'brand@example.com'};
  const rt={tabId:35,resourceUrl:url,manual:{commentReview:{status:'insufficient',fingerprint:'evidence-one',samples:[],authorBrands:[],bodyBrands:[],oldCount:0},identity,comment:'旧正文'}};
  st.publishRuntime=rt;
  const pageState=PublishAssistant.prototype.pageState;
  let documentId='doc-one';
  PublishAssistant.prototype.pageState=async()=>({url,documentId});
  const message={type:'pub:acceptCommentReview',expectedTabId:35,resourceUrl:url,targetUrl:home,expectedDocumentId:'doc-one',fingerprint:'evidence-one'};
  try {
    assert.equal((await sendMsg({...message,fingerprint:'old-evidence'})).ok,false);
    assert.equal((await sendMsg({...message,expectedTabId:36})).ok,false);
    documentId='doc-two';assert.equal((await sendMsg(message)).ok,false);
    documentId='doc-one';
    await idbPut('publishAttempts',{url,targetUrl:home,state:'submitting'});
    assert.equal((await sendMsg(message)).ok,false);
    await idbClear('publishAttempts');
    const result=await sendMsg(message);
    assert.equal(result.ok,true);assert.equal(rt.manual.commentReview.accepted,true);
    assert.equal(result.snapshot.publish.manual.commentReview.accepted,true);
    assert.deepEqual(rt.manual.identity,identity);assert.equal(rt.manual.comment,null);
  } finally {PublishAssistant.prototype.pageState=pageState;st.publishRuntime=null;await idbClear('publishAttempts');}
});

test('正文链接开关要求页面匹配与评论证据，清除旧草稿并阻止修改正在提交的内容',async()=>{
  const {idbClear,idbPut}=await import('../extension/lib/idb.js');
  await idbClear('publishAttempts');
  const st=getState(),home='https://body-toggle.example',url='https://body-blog.example/post';
  st.assistantTask={projectId:home,targetUrl:home};
  const rt={tabId:25,resourceUrl:url,stage:'awaiting_review',manual:{formKind:'blog_comment',commentLinks:{found:false},comment:'old',translation:'旧译文'}};
  st.publishRuntime=rt;
  const message={type:'pub:setBodyLink',enabled:true,expectedTabId:25,resourceUrl:url,targetUrl:home};
  assert.equal((await sendMsg(message)).ok,false);
  rt.manual.commentLinks.found=true;
  assert.equal((await sendMsg({...message,expectedTabId:26})).ok,false);
  let result=await sendMsg({...message,enabled:false});
  assert.equal(result.ok,true);assert.equal(rt.manual.includeBodyLink,false);assert.equal(rt.manual.comment,null);
  assert.equal(result.snapshot.publish.manual.bodyLinkAvailable,true);assert.equal(result.snapshot.publish.manual.includeBodyLink,false);
  assert.equal(rt.stage,'awaiting_steps');
  result=await sendMsg(message);assert.equal(result.ok,true);assert.equal(rt.manual.includeBodyLink,true);
  await idbPut('publishAttempts',{url,targetUrl:home,state:'submitting'});
  assert.equal((await sendMsg({...message,enabled:false})).ok,false);
  assert.equal(rt.manual.includeBodyLink,true);
  await idbClear('publishAttempts');st.publishRuntime=null;
});

test('每日锚文本保存后重载小状态仍从 IDB 恢复，次日沿用并保持内页词组',async()=>{
  const {localDay}=await import('../extension/lib/daily-plan.js');
  const {load}=await import('../extension/lib/storage.js');
  const home='https://anchor-reload.example',inner=home+'/hints',date=localDay();
  await sendMsg({type:'saveProject',name:'重载词组',targetUrl:home});
  const targets=[{targetUrl:home,count:3,anchors:['Home Brand','Other Brand']},{targetUrl:inner,count:2,anchors:['Inner Anchor']}];
  assert.equal((await sendMsg({type:'dailyPlan:save',projectId:home,date,targets})).ok,true);
  const st=getState();st.loaded=false;st.assistantTask={};st.publishRuntime=null;
  await load();
  assert.deepEqual((await sendMsg({type:'dailyPlan:get',date})).plan.targets,targets);
  const tomorrow=localDay(Date.now()+86400000);
  assert.deepEqual((await sendMsg({type:'dailyPlan:get',date:tomorrow})).plan.targets,targets);
});

test('只有评论框时快照默认开启正文链接，无外链样例也可关闭和重开，失去验证后不放行',async()=>{
  const {idbClear}=await import('../extension/lib/idb.js');
  await idbClear('publishAttempts');
  const st=getState(),home='https://comment-only-target.example',url='https://comment-only-resource.example/post';
  st.assistantTask={projectId:home,targetUrl:home};
  const rt={tabId:25,resourceUrl:url,manual:{formKind:'blog_comment',formValidated:true,
    formFields:{author:false,email:false,website:false,other:false},commentLinks:{found:false},comment:'旧评论'}};
  st.publishRuntime=rt;
  const message={type:'pub:setBodyLink',expectedTabId:25,resourceUrl:url,targetUrl:home};
  try {
    let result=await sendMsg({type:'getSnapshot'});
    assert.equal(result.snapshot.publish.manual.commentOnly,true);
    assert.equal(result.snapshot.publish.manual.bodyLinkAvailable,true);
    assert.equal(result.snapshot.publish.manual.includeBodyLink,true);
    result=await sendMsg({...message,enabled:false});
    assert.equal(result.ok,true);assert.equal(rt.manual.comment,null);
    assert.equal(result.snapshot.publish.manual.includeBodyLink,false);
    assert.equal((await sendMsg({...message,enabled:true})).ok,true);
    rt.manual.formValidated=false;
    assert.equal((await sendMsg({...message,enabled:true})).ok,false);
  } finally {st.publishRuntime=null;}
});

test('删除资源真实移除全部来源归档，重新读取和重载后仍不存在，历史和同域其他页保留',async()=>{
  const {idbPut,idbGet}=await import('../extension/lib/idb.js');
  const {load}=await import('../extension/lib/storage.js');
  const home='https://delete-proof-project.example',url='https://delete-proof-resource.example/post',other=url+'/other';
  await sendMsg({type:'saveProject',name:'删除检查',targetUrl:home});
  for(const store of ['analysis','backlinks'])await idbPutAll(store,[
    {targetDomain:'peer-one.example',url,status:'ready'},
    {targetDomain:'peer-two.example',url,status:'ready'},
    {targetDomain:'peer-one.example',url:other,status:'ready'},
  ]);
  await idbPut('published',{url,targetUrl:home,projectId:home,submittedAt:Date.now(),status:'submitted'});
  await idbPut('publishAttempts',{url,targetUrl:home,state:'submitting'});
  assert.equal((await sendMsg({type:'deleteLibraryResource',url})).ok,false);
  assert.ok(await idbGet('analysis',['peer-one.example',url]));
  await idbPut('publishAttempts',{url,targetUrl:home,state:'confirmed'});
  const removed=await sendMsg({type:'deleteLibraryResource',url});assert.equal(removed.ok,true);
  for(const store of ['analysis','backlinks']){
    assert.equal((await idbGetAll(store)).some((r)=>r.url===url),false);
    assert.ok(await idbGet(store,['peer-one.example',other]));
  }
  assert.equal((await sendMsg({type:'getLibraryResources'})).resources.some((r)=>r.url===url),false);
  const st=getState();st.loaded=false;await load();
  const refreshed=await sendMsg({type:'getSnapshot'});
  assert.equal(refreshed.snapshot.resources.some((r)=>r.url===url),false);
  assert.equal(refreshed.snapshot.dailyPlan.done,1);
  assert.ok(await idbGet('published',[url,home]));assert.ok(await idbGet('publishAttempts',[url,home]));
});
