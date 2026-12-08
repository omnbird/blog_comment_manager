/**
 * IDB v3 → v8 最小升级契约：新增 seeds / projects / projectSkips / publishAttempts，旧记录均保留。
 * 使用内存版 IndexedDB 最小桩，不模拟 Chrome 浏览器。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installIdbStub } from './stubs.mjs';

const stores = installIdbStub();
const old = { targetDomain: 'example.com', url: 'https://blog.com/p', status: 'ready' };
for (const [name, keyPath] of [
  ['backlinks', ['targetDomain', 'url']], ['analysis', ['targetDomain', 'url']],
  ['published', ['url', 'targetUrl']], ['templates', 'name'],
]) stores.set(name, { keyPath, rows: new Map() });
stores.get('analysis').rows.set('old', { key: [old.targetDomain, old.url], value: old });
const open = indexedDB.open;
indexedDB.open = (name, version) => {
  assert.equal(name, 'bcm-idb');
  assert.equal(version, 8);
  return open(name, version);
};

const { idbGetAll, idbPut, idbGet } = await import('../extension/lib/idb.js');

test('v3 → v8：增加 seeds/projects/projectSkips/publishAttempts/dailyPlans，旧 analysis 不丢失', async () => {
  assert.deepEqual(await idbGetAll('analysis'), [old]);
  assert.ok(stores.has('seeds'));
  assert.deepEqual(await idbGetAll('seeds'), []);
  await idbPut('seeds', { domain: 'author.org', fromUrl: old.url, seenAt: 1 });
  assert.equal((await idbGet('seeds', 'author.org')).fromUrl, old.url);
  await idbPut('projects', { id: 'https://mine.example', targetUrl: 'https://mine.example' });
  assert.equal((await idbGet('projects', 'https://mine.example')).targetUrl, 'https://mine.example');
  await idbPut('projectSkips', { targetUrl: 'https://mine.example', url: old.url, skippedAt: 2 });
  assert.equal((await idbGet('projectSkips', ['https://mine.example', old.url])).skippedAt, 2);
  await idbPut('dailyPlans', { projectId: 'https://mine.example', date: '2026-12-07', targets: [] });
  assert.equal((await idbGet('dailyPlans', ['https://mine.example', '2026-12-07'])).date, '2026-12-07');
  assert.deepEqual([...stores.keys()].sort(), ['analysis', 'backlinks', 'dailyPlans', 'projectSkips', 'projects', 'publishAttempts', 'published', 'seeds', 'templates']);
});
