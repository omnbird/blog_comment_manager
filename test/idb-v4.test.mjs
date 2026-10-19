/**
 * IDB v3 → v4 最小升级契约：新增 seeds，旧资源/模板/发布记录均保留。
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
  assert.equal(version, 4);
  return open(name, version);
};

const { idbGetAll, idbPut, idbGet } = await import('../extension/lib/idb.js');

test('v3 → v4：只增加 seeds 表，旧 analysis 不丢失，种子按域名主键可读写', async () => {
  assert.deepEqual(await idbGetAll('analysis'), [old]);
  assert.ok(stores.has('seeds'));
  assert.deepEqual(await idbGetAll('seeds'), []);
  await idbPut('seeds', { domain: 'author.org', fromUrl: old.url, seenAt: 1 });
  assert.equal((await idbGet('seeds', 'author.org')).fromUrl, old.url);
  assert.deepEqual([...stores.keys()].sort(), ['analysis', 'backlinks', 'published', 'seeds', 'templates']);
});
