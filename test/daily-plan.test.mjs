/** 每日计划的日期隔离、目标分配与历史计数，不模拟浏览器页面。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDay, normalizeDailyTargets, defaultDailyPlan, resolveDailyPlan, dailyProgress, belongsToProject } from '../extension/lib/daily-plan.js';
const home = 'https://mine.example', project = { id: home, targetUrl: home };
const now = new Date(2026, 11, 7, 12).getTime(), date = localDay(now);
const plan = (targets) => ({ projectId: home, date, targets });
const record = (url, targetUrl, submittedAt = now) => ({ url, targetUrl, projectId: home, submittedAt, status: 'submitted' });

test('未配置日期沿用本项目此前最近配置，未来计划不倒灌，每日进度独立', () => {
  const rows = [
    { ...plan([{targetUrl:home,count:3,anchors:['品牌']},{targetUrl:home+'/a',count:2,anchors:['内页']}]), date:'2026-12-07' },
    { ...plan([{targetUrl:home,count:9}]), date:'2026-12-10' },
    { ...plan([{targetUrl:home,count:99}]), projectId:'https://other.example', date:'2026-12-08' },
  ];
  const before = JSON.stringify(rows);
  const next = resolveDailyPlan(project,rows,'2026-12-08');
  assert.equal(next.date,'2026-12-08');
  assert.deepEqual(next.targets,rows[0].targets);
  assert.equal(dailyProgress(project,next,[record('https://blog.example/1',home)],now).done,0);
  next.targets[0].anchors.push('新增');
  assert.equal(JSON.stringify(rows),before);
  assert.equal(resolveDailyPlan(project,rows,'2026-12-10').targets[0].count,9);
  assert.equal(resolveDailyPlan(project,rows,'2026-12-06').targets[0].count,10);
  assert.equal(resolveDailyPlan(project,rows,'2026-12-11').targets[0].count,9);
});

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

test('3/3/2/2 计划按目标选词，每个目标只从自己的词组中随机选择', async () => {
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
    assert.ok(target.anchors.includes(anchorText));
    records.push({...record(`https://blog.example/${records.length}`,target.targetUrl),anchorText});
  }
  const progress = dailyProgress(project,plan(targets),records,now);
  assert.equal(progress.done,10); assert.equal(progress.remaining,0);
  assert.equal(progress.anchorCounts[anchorKey('spelling bee answers today')],2);
});

test('内页未配词时正文继承本项目首页，生成和校验一致，显式配置仍优先且不改写原配置',async()=>{
  const {effectiveDailyAnchors,selectDailyAnchor,validateDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const inner=home+'/empty',own=home+'/own';
  const targets=normalizeDailyTargets([{targetUrl:home,count:0,anchors:['Home One','Home Two']},
    {targetUrl:inner,count:1},{targetUrl:own,count:1,anchors:['Inner Only']}],home);
  const progress=dailyProgress(project,plan(targets),[],now);
  assert.deepEqual(effectiveDailyAnchors(progress,inner),['Home One','Home Two']);
  assert.equal(selectDailyAnchor(progress,inner,()=>0),'Home One');
  assert.equal(selectDailyAnchor(progress,inner,()=>0.99),'Home Two');
  assert.doesNotThrow(()=>validateDailyAnchor(progress,inner,'home one'));
  assert.throws(()=>validateDailyAnchor(progress,inner,'Other Brand'),/允许列表/);
  assert.equal(selectDailyAnchor(progress,own),'Inner Only');
  assert.throws(()=>validateDailyAnchor(progress,own,'Home One'),/允许列表/);
  assert.deepEqual(progress.targets.find((r)=>r.targetUrl===inner).anchors,[]);
  assert.equal(targets.find((r)=>r.targetUrl===inner).anchors,undefined);
  assert.deepEqual(effectiveDailyAnchors(progress,home+'/outside-plan'),[]);
  assert.deepEqual(effectiveDailyAnchors(progress,'https://other.example'),[]);
  assert.deepEqual(effectiveDailyAnchors(null,inner),[]);
  progress.targets.find((r)=>r.targetUrl===home).anchors=['Updated Home'];
  assert.equal(selectDailyAnchor(progress,inner),'Updated Home');
  assert.throws(()=>validateDailyAnchor(progress,inner,'Home One'),/允许列表/);
  progress.targets.find((r)=>r.targetUrl===home).anchors=[];
  assert.equal(selectDailyAnchor(progress,inner),'');
});

test('词频仅作记录，不限制重复选择；历史日期和项目隔离', async () => {
  const { selectDailyAnchor, validateDailyAnchor } = await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:2,anchors:['Shared Word']},{targetUrl:home+'/a',count:2,anchors:[' shared   word ','another']}],home);
  const records=[{...record('https://b/1',home),anchorText:'SHARED WORD'},
    {...record('https://b/2',home),anchorText:'Shared   Word'},
    {...record('https://b/3',home,now-86400000),anchorText:'another'},
    {...record('https://b/4',home),projectId:'https://other.example',anchorText:'another'}];
  const progress=dailyProgress(project,plan(targets),records,now);
  assert.equal(progress.anchorCounts['shared word'],2);
  assert.equal(selectDailyAnchor(progress,home+'/a',()=>0.99),'another');
  assert.doesNotThrow(()=>validateDailyAnchor(progress,home+'/a','shared word'));
  assert.equal(selectDailyAnchor(progress,home),'Shared Word');
});

test('重复生成可以选同一个词；普通评论和缺少锚文本的旧历史不冒充锚文本次数', async () => {
  const {selectDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:2,anchors:['word']}],home);
  const progress=dailyProgress(project,plan(targets),[record('https://b/1',home)],now);
  assert.equal(progress.done,1); assert.equal(progress.targets[0].anchorDone,0);
  assert.equal(selectDailyAnchor(progress,home),'word');
  assert.equal(selectDailyAnchor(progress,home),'word');
  assert.deepEqual(Object.keys(progress.anchorCounts),[]);
  assert.equal(selectDailyAnchor(dailyProgress(project,defaultDailyPlan(project,date),[],now),home),'');
});

test('拒绝非法锚文本配置，单个词可覆盖整日计划', () => {
  for (const extra of [{anchors:['<script>']},{anchors:['x'.repeat(201)]},{anchors:'text'}])
    assert.throws(()=>normalizeDailyTargets([{targetUrl:home,count:1,...extra}],home));
  const [row]=normalizeDailyTargets([{targetUrl:home,count:2,anchors:[' Word  One ','word one','','__proto__']}],home);
  assert.deepEqual(row.anchors,['Word One','__proto__']);
  assert.equal(normalizeDailyTargets([{targetUrl:home,count:100,anchors:['one']}],home)[0].count,100);
});

test('旧品牌词合并去重，占比不再约束随机选词与校验', async () => {
  const {selectDailyAnchor,validateDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:3,anchors:[home],brandAnchors:['hint answer','hintanswer'],brandPercent:51}],home);
  const progress=dailyProgress(project,plan(targets),[],now);
  assert.deepEqual(targets[0].anchors,[home,'hint answer','hintanswer']);
  assert.equal('brandPercent' in targets[0],false);
  assert.equal('brandAnchors' in targets[0],false);
  assert.equal(selectDailyAnchor(progress,home,()=>0),home);
  assert.equal(selectDailyAnchor(progress,home,()=>0.99),'hintanswer');
  assert.doesNotThrow(()=>validateDailyAnchor(progress,home,home));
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


test('随机选词覆盖各页自己的候选集合，重复次数不影响候选资格', async () => {
  const {selectDailyAnchor,validateDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const targets=normalizeDailyTargets([{targetUrl:home,count:10,anchors:['hint answer','hintanswer',home]},
    {targetUrl:home+'/hints',count:10,anchors:['spelling bee hints','hints for spelling bee']}],home);
  const records=Array.from({length:5},(_,i)=>({...record(`https://b/${i}`,home),anchorText:'hint answer'}));
  const progress=dailyProgress(project,plan(targets),records,now);
  assert.equal(selectDailyAnchor(progress,home,()=>0),'hint answer');
  assert.equal(selectDailyAnchor(progress,home,()=>0.5),'hintanswer');
  assert.equal(selectDailyAnchor(progress,home,()=>0.999),home);
  assert.doesNotThrow(()=>validateDailyAnchor(progress,home,'hint answer'));
  assert.equal(selectDailyAnchor(progress,home+'/hints',()=>0),'spelling bee hints');
  assert.equal(selectDailyAnchor(progress,home+'/hints',()=>0.999),'hints for spelling bee');
  assert.throws(()=>validateDailyAnchor(progress,home+'/hints','hintanswer'),/允许列表/);
  assert.throws(()=>validateDailyAnchor(progress,home,'spelling bee hints'),/允许列表/);
});

test('未重新保存的旧计划同样合并品牌词，纯品牌配置也能继续选词', async () => {
  const {selectDailyAnchor,validateDailyAnchor}=await import('../extension/lib/daily-plan.js');
  const legacy={targetUrl:home,count:10,anchors:['hintanswer'],brandAnchors:['HintAnswer','hint answer'],brandPercent:100};
  const before=structuredClone(legacy);
  const progress=dailyProgress(project,plan([legacy]),[],now);
  assert.deepEqual(progress.targets[0].anchors,['hintanswer','hint answer']);
  assert.equal('brandPercent' in progress.targets[0],false);
  assert.equal(selectDailyAnchor(progress,home,()=>0),'hintanswer');
  assert.equal(selectDailyAnchor(progress,home,()=>0.99),'hint answer');
  assert.doesNotThrow(()=>validateDailyAnchor(progress,home,'hintanswer'));
  assert.deepEqual(legacy,before);
  assert.deepEqual(normalizeDailyTargets([{targetUrl:home,count:10,brandAnchors:['brand'],brandPercent:51}],home)[0].anchors,['brand']);
});
