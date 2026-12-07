/** 每日计划的日期隔离、目标分配与历史计数，不模拟浏览器页面。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDay, normalizeDailyTargets, defaultDailyPlan, dailyProgress, belongsToProject } from '../extension/lib/daily-plan.js';
const home = 'https://mine.example', project = { id: home, targetUrl: home };
const now = new Date(2026, 11, 7, 12).getTime(), date = localDay(now);
const plan = (targets) => ({ projectId: home, date, targets });
const record = (url, targetUrl, submittedAt = now) => ({ url, targetUrl, projectId: home, submittedAt, status: 'submitted' });

test('当天首页18条、两个内页各1条，按真实目标分别累计', () => {
  const targets = normalizeDailyTargets([{ targetUrl:home+'/',count:18 },{ targetUrl:home+'/a',count:1 },{ targetUrl:home+'/b',count:1 }],home);
  const result = dailyProgress(project, plan(targets), [record('https://blog.example/1',home),record('https://blog.example/2',home+'/a')],now);
  assert.equal(result.total,20); assert.equal(result.done,2); assert.equal(result.remaining,18);
  assert.deepEqual(result.targets.map((r) => [r.done,r.remaining]), [[1,17],[1,0],[0,1]]);
});
test('日期和项目隔离；昨天未完成不滚存，其他旧内页项目不能被吞并', () => {
  const rows = [record('https://b.example/1',home,now-86400000),
    {url:'https://b.example/2',targetUrl:home+'/inner',submittedAt:now},
    {url:'https://b.example/3',targetUrl:home,projectId:'https://other.example',submittedAt:now}];
  assert.equal(dailyProgress(project,defaultDailyPlan(project,date),rows,now).done,0);
  assert.equal(dailyProgress(project,defaultDailyPlan(project,date),rows,now).remaining,10);
  assert.equal(belongsToProject(rows[1],home),false);
});
test('旧记录仍按原目标归属；回查变更、资源删除、重复尾斜杠均不增加日计数', () => {
  const rows = [{url:'https://b.example/1',targetUrl:home+'/',publishedAt:new Date(now).toISOString()},
    {url:'https://b.example/1',targetUrl:home,publishedAt:new Date(now).toISOString()},
    {...record('https://b.example/2',home),backlinkCheck:{checkedAt:now+86400000,status:'hidden'}}];
  assert.equal(dailyProgress(project,defaultDailyPlan(project,date),rows,now).done,2);
});
test('中途移除已用目标或降低计划，保留提交且剩余不能超过当天总额度', () => {
  const rows = [record('https://b.example/1',home+'/old'),record('https://b.example/2',home)];
  const result = dailyProgress(project,plan([{targetUrl:home,count:3}]),rows,now);
  assert.equal(result.otherDone,1); assert.equal(result.done,2); assert.equal(result.remaining,1);
  assert.equal(dailyProgress(project,plan([{targetUrl:home,count:0}]),rows,now).remaining,0);
});
test('拒绝无效、重复、跨站和非整数条数，首页可设0', () => {
  for (const rows of [[],[{targetUrl:'javascript:alert(1)',count:1}],
    [{targetUrl:home,count:1},{targetUrl:home+'/',count:1}],
    [{targetUrl:home,count:1},{targetUrl:'https://other.example/a',count:1}],
    [{targetUrl:home,count:1.5}],[{targetUrl:home,count:-1}],[{targetUrl:home,count:101}]])
    assert.throws(() => normalizeDailyTargets(rows,home));
  assert.deepEqual(normalizeDailyTargets([{targetUrl:home,count:0}],home),[{targetUrl:home,count:0}]);
});
