/** 连续准备暂停后恢复：仅显式操作才能导航，不能在激活其它标签时覆盖其内容。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sequenceResumeAction } from '../extension/lib/sequence.js';

const run = { tabId: 42, index: 1, error: '页面跳转', waiting: false,
  queue: [{ url: 'https://blog.example/a' }, { url: 'https://blog.example/b' }] };

test('切到别的标签或批量标签关闭时，应先要求激活或重新打开专用标签', () => {
  assert.equal(sequenceResumeAction(run, { id: 7, url: 'https://mine.example' }), 'activate');
  assert.equal(sequenceResumeAction(run, null), 'activate');
});

test('专用标签跳到别的网站后，只能由用户明确点击恢复才允许导航回目标页', () => {
  assert.equal(sequenceResumeAction(run, { id: 42, url: 'https://mine.example' }), 'navigate');
  assert.equal(sequenceResumeAction(run, { id: 42, url: 'https://blog.example/b' }), 'retry');
});

test('未暂停或待人工确认时不能恢复，避免重复填表及提交', () => {
  assert.equal(sequenceResumeAction({ ...run, error: '' }, { id: 42, url: 'https://blog.example/b' }), 'unavailable');
  assert.equal(sequenceResumeAction({ ...run, waiting: true }, { id: 42, url: 'https://blog.example/b' }), 'unavailable');
});
