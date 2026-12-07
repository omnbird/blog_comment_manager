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

test('3/3/2/2 计划按目标选词，首页品牌词过半且全日每词不超过两次', async () => {
  const { selectDailyAnchor, validateDailyAnchor, anchorKey } = await import('../extension/lib/daily-plan.js');
  const targets = normalizeDailyTargets([
    {targetUrl:home,count:3,anchors:[home],brandAnchors:['hint answer','hintanswer'],brandPercent:51},
    {targetUrl:home+'/hints',count:3,anchors:['spelling bee hints','hints for spelling bee']},
    {targetUrl:home+'/answers',count:2,anchors:['spelling bee answers today']},
    {targetUrl:home+'/solver',count:2,anchors:['spelling bee solver']},
  ],home);
  const records = [];
  for (const target of targets) for (let i=0;i<target.count;i++) {
    const progress = dailyProgress(project,plan(targets),records,now);
    const anchorText = selectDailyAnchor(progress,target.targetUrl);
    validateDailyAnchor(progress,target.targetUrl,anchorText);
    assert.ok([...target.anchors,...target.brandAnchors].includes(anchorText));
    records.push({...record(`https://blog.example/${records.length}`,target.targetUrl),anchorText});
  }
  const progress = dailyProgress(project,plan(targets),records,now);
  assert.equal(progress.done,10); assert.equal(progress.remaining,0);
  assert.equal(progress.targets[0].brandDone,2);
  assert.ok(Object.values(progress.anchorCounts).every((n)=>n<=2));
  assert.equal(progress.anchorCounts[anchorKey('spelling bee answers today')],2);
});

test('跨目标共用额度；大小写空白合并，跨日和跨项目隔离', async () => {
  const { selectDailyAnchor, validateDailyAnchor } = await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:2,anchors:['Shared Word']},{targetUrl:home+'/a',count:2,anchors:[' shared   word ','another']}],home);
  const records=[{...record('https://b/1',home),anchorText:'SHARED WORD'},
    {...record('https://b/2',home),anchorText:'Shared   Word'},
    {...record('https://b/3',home,now-86400000),anchorText:'another'},
    {...record('https://b/4',home),projectId:'https://other.example',anchorText:'another'}];
  const progress=dailyProgress(project,plan(targets),records,now);
  assert.equal(progress.anchorCounts['shared word'],2);
  assert.equal(selectDailyAnchor(progress,home+'/a'),'another');
  assert.throws(()=>validateDailyAnchor(progress,home+'/a','shared word'),/两次/);
  assert.throws(()=>selectDailyAnchor(progress,home),/用尽/);
});

test('重试生成不消耗额度；普通评论和缺少锚文本的旧历史不冒充锚文本次数', async () => {
  const {selectDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:2,anchors:['word']}],home);
  const progress=dailyProgress(project,plan(targets),[record('https://b/1',home)],now);
  assert.equal(progress.done,1); assert.equal(progress.targets[0].anchorDone,0);
  assert.equal(selectDailyAnchor(progress,home),'word');
  assert.equal(selectDailyAnchor(progress,home),'word');
  assert.deepEqual(Object.keys(progress.anchorCounts),[]);
  assert.equal(selectDailyAnchor(dailyProgress(project,defaultDailyPlan(project,date),[],now),home),'');
});

test('拒绝不可能满足的词数、品牌占比及非法锚文本配置', () => {
  for (const extra of [{anchors:['one'],count:3},{brandAnchors:['brand'],brandPercent:101},
    {brandPercent:51},{brandAnchors:['brand'],anchors:['url'],brandPercent:80,count:3},
    {anchors:['<script>']},{anchors:['x'.repeat(201)]},{anchors:'text'}])
    assert.throws(()=>normalizeDailyTargets([{targetUrl:home,count:1,...extra}],home));
  const [row]=normalizeDailyTargets([{targetUrl:home,count:2,anchors:[' Word  One ','word one','','__proto__']}],home);
  assert.deepEqual(row.anchors,['Word One','__proto__']);
});

test('品牌占比不足时只选品牌；手工改成别页词或普通词须拒绝', async () => {
  const {selectDailyAnchor,validateDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:3,anchors:[home],brandAnchors:['hint answer','hintanswer'],brandPercent:51}],home);
  const progress=dailyProgress(project,plan(targets),[],now);
  assert.equal(selectDailyAnchor(progress,home),'hint answer');
  assert.throws(()=>validateDailyAnchor(progress,home,home),/占比/);
  assert.throws(()=>validateDailyAnchor(progress,home,'spelling bee solver'),/允许列表/);
});

test('从实际正文提取目标链接，解码实体；重复链接或网址栏不算正文锚文本', async () => {
  const {commentAnchor}=await import('../extension/lib/daily-plan.js');
  assert.equal(commentAnchor(`<a href="${home}\n"><b>hint</b> &amp; &#97;nswer</a>`,home),'hint & answer');
  assert.equal(commentAnchor(`<a href='${home}/'>hintanswer</a>`,home),'hintanswer');
  assert.equal(commentAnchor(`<a href="${home}">one</a><a href="${home}">two</a>`,home),'');
  assert.equal(commentAnchor(`<a href="https://other.example">other</a>`,home),'');
  assert.equal(commentAnchor(`Plain comment ${home}`,home),'');
});
