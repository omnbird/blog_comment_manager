/** 多网站发布项目：独立配置，历史按目标网址归档，计数来自真实 published 记录。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectId, projectProgress } from '../extension/lib/projects.js';

test('项目网址规范化尾斜杠和 hash，拒绝非 http(s)', () => {
  assert.equal(projectId(' https://mine.example/#top '), 'https://mine.example');
  assert.equal(projectId('https://mine.example/'), 'https://mine.example');
  assert.equal(projectId('chrome://settings'), '');
});

test('两个网站的发布记录隔离；重复发布和重复归档不重复计数', () => {
  const projects = [{ id: 'https://site-a.example', name: 'A' }, { id: 'https://site-b.example', name: 'B' }];
  const published = [{ url: 'https://blog.example/1', targetUrl: 'https://site-a.example/' },
    { url: 'https://blog.example/1', targetUrl: 'https://site-a.example' },
    { url: 'https://blog.example/2', targetUrl: 'https://site-b.example' }];
  const analysis = [{ url: 'https://blog.example/1', status: 'ready' },
    { url: 'https://blog.example/1', status: 'ready' },
    { url: 'https://blog.example/2', status: 'captcha' },
    { url: 'https://blog.example/3', status: 'ready', enabled: false },
    { url: 'https://blog.example/3', status: 'ready' }];
  const progress = projectProgress(projects, published, analysis);
  assert.deepEqual(progress.map((p) => [p.confirmed, p.remaining]), [[1, 1], [1, 1]]);
});

test('跳过按项目单独保存进度，不计作已发；之后人工确认以已发为准', () => {
  const projects = [{ id: 'https://a.example' }, { id: 'https://b.example' }];
  const analysis = [{ url: 'https://blog.example/1', status: 'ready' },
    { url: 'https://blog.example/2', status: 'captcha' }];
  const skips = [{ targetUrl: 'https://a.example', url: 'https://blog.example/1' }];
  const first = projectProgress(projects, [], analysis, skips);
  assert.deepEqual(first.map((p) => [p.confirmed, p.skipped, p.remaining]), [[0, 1, 1], [0, 0, 2]]);
  const confirmed = projectProgress(projects,
    [{ targetUrl: 'https://a.example', url: 'https://blog.example/1' }], analysis, skips);
  assert.deepEqual(confirmed.map((p) => [p.confirmed, p.skipped, p.remaining]), [[1, 0, 1], [0, 0, 2]]);
});
