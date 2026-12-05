/** 回查归并、CSV、调度和提交判断的纯逻辑，不模拟 DOM。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageUrl, backlinkDomain, localMinute, relType, newBacklinkCheck, nextBacklinkCheck,
  backlinkRow, backlinkStats, backlinkCsv, BACKLINK_COLUMNS, siteQuery, canSubmit, countSubmission, sameBacklinkPage } from '../extension/lib/backlink-log.js';
import { mergeFrameCheck, ownsCheckTab } from '../extension/background/backlink-checks.js';
import { receiptResult } from '../extension/background/submissions.js';
import { LIMITS } from '../extension/lib/config.js';
import { parseDelimited } from '../extension/lib/util.js';

test('回查网址只去片段，域名只去 www，时间保留本地时区到分钟', () => {
  assert.equal(pageUrl('https://www.blog.com/post?a=1#comment-2'), 'https://www.blog.com/post?a=1');
  assert.equal(pageUrl('javascript:alert(1)'), '');
  assert.equal(backlinkDomain('https://www.blog.com/a'), 'blog.com');
  assert.equal(backlinkDomain('https://news.blog.com/a'), 'news.blog.com');
  const value = new Date(2026,11,5,14,23,59).getTime();
  assert.match(localMinute(value), /^2026-12-05T14:23[+-]\d{2}:\d{2}$/);
});
test('rel 空或仅安全辅助属性为 dofollow；多种受限属性为 mixed', () => {
  assert.equal(relType([]), '');
  assert.equal(relType(['', 'noopener noreferrer external']), 'dofollow');
  assert.equal(relType(['NOFOLLOW noopener']), 'nofollow');
  assert.equal(relType(['ugc', 'ugc']), 'ugc');
  assert.equal(relType(['sponsored']), 'sponsored');
  assert.equal(relType(['ugc nofollow']), 'mixed');
  assert.equal(relType(['nofollow', '']), 'mixed');
  assert.equal(relType(['notnofollow']), 'dofollow');
});
test('回查允许同页规范跳转，路径大小写、查询参数、端口和其他文章不能混淆',()=>{
  assert.equal(sameBacklinkPage('http://www.a.com/Post#x','https://a.com/Post/'),true);
  for(const other of ['https://a.com/post','https://a.com/Post?q=1','https://a.com:8443/Post','https://a.com/Other'])
    assert.equal(sameBacklinkPage('https://a.com/Post',other),false);
});
test('hidden 十二小时重查三次后仍安排第七天，visible 也安排第七天', () => {
  const at=1_800_000_000_000, week=at+LIMITS.backlinkWeekMs;
  let c={...newBacklinkCheck(at),status:'hidden'};
  let now=at;
  for (let index=0;index<=3;index++) {
    const schedule=nextBacklinkCheck(c,now,true);
    assert.equal(schedule.retryCount,index);
    assert.equal(schedule.nextCheckAt,index<3?now+LIMITS.backlinkRetryMs:week);
    c={...c,...schedule,checkedAt:now};now+=LIMITS.backlinkRetryMs;
  }
  assert.equal(nextBacklinkCheck({...c,status:'visible'},now).nextCheckAt,week);
  assert.equal(nextBacklinkCheck(c,week,true).nextCheckAt,0);
  assert.equal(nextBacklinkCheck(c,week,true).weekChecked,true);
});
test('手动重查不消耗自动重试配额，成功检查不修改发布时间或备注', () => {
  const c={...newBacklinkCheck(100),checkedAt:200,status:'hidden',retryCount:1};
  assert.equal(nextBacklinkCheck(c,300,false).retryCount,1);
  const r={url:'https://a.org/x#old',targetUrl:'https://hintanswer.com',comment:'中文，"备注"\n第二行',backlinkCheck:c};
  assert.equal(backlinkRow(r).page_url,'https://a.org/x');
  assert.equal(backlinkRow(r).note,r.comment);
});
test('九列 CSV 带 BOM，中文、逗号、引号和换行完整往返', () => {
  const r={url:'https://a.org/?a=1&b=2',targetUrl:'https://hintanswer.com',comment:'中文，"备注"\n第二行',backlinkCheck:newBacklinkCheck()};
  const csv=backlinkCsv([r]);assert.ok(csv.startsWith('\uFEFF'));
  const rows=parseDelimited(csv);assert.deepEqual(rows[0],BACKLINK_COLUMNS);
  assert.equal(rows[1][8],r.comment);assert.equal(rows[1][6],'unknown');
});
test('统计按域名去重，日计数不因回查时间改变；项目数据由调用方隔离', () => {
  const at=new Date(2026,11,5,13,0).getTime();
  const make=(url,age,status='visible',rel='dofollow')=>({url,targetUrl:'https://hintanswer.com',backlinkCheck:{...newBacklinkCheck(at-age),status,relType:rel,checkedAt:at}});
  const stats=backlinkStats([make('https://www.a.com/1',0),make('https://a.com/2',0,'hidden',''),make('https://b.com/1',86400000)],at);
  assert.deepEqual(stats,{total:3,domains:2,dofollow:2,hidden:1,today:2,todayDomains:['a.com']});
  assert.equal(new URL(siteQuery('https://a.com/path?q=private#x')).searchParams.get('q'),'site:a.com/path');
});
const frame=(id,links=[],messages=[],matches=[])=>({frameId:id,result:{url:id?'https://comments.example/embed':'https://blog.example/post',links,messages,matches,frameToken:'token'+id,frameRefs:[],pageIndexable:'unknown'}});
test('跨框架汇总链接，主框架 noindex 独立于评论 iframe', () => {
  const top=frame(0), child=frame(4,[{href:'https://hintanswer.com',rel:''}]);top.result.pageIndexable=false;
  const result=mergeFrameCheck({frames:[top,child],top});
  assert.equal(result.status,'visible');assert.equal(result.relType,'dofollow');assert.equal(result.pageIndexable,false);assert.equal(result.links[0].frameId,4);
  assert.equal(mergeFrameCheck({frames:[top],top}).status,'hidden');
  top.result.frameRefs=['token4'];
  assert.throws(()=>mergeFrameCheck({frames:[top],top}),/框架/);
  child.result.url='https://comments.example/redirected';child.result.links=[];
  assert.equal(mergeFrameCheck({frames:[top,child],top}).status,'hidden');
});
test('提交只认新增评论或新增结果提示，刷新和已有链接不是成功证据', () => {
  const a={baselineMessages:['comment posted'],baselineMatches:1};
  assert.equal(receiptResult([frame(0,[],['comment posted'],['old'])],a),null);
  assert.equal(receiptResult([frame(0,[{href:'https://hintanswer.com',rel:''}])],a),null);
  assert.equal(receiptResult([frame(0,[],['awaiting moderation'])],a).status,'pending');
  assert.equal(receiptResult([frame(0,[],['comment posted','duplicate comment'])],a).status,'failed');
  assert.equal(receiptResult([frame(0,[],[],['old','new'])],a).status,'ok');
});
test('本轮达到上限即停止，重复结果不重复计数，其他批次不能串计数', () => {
  let b={id:'batch',active:true,targetUrl:'https://hintanswer.com',limit:2,completed:0,counted:[]};
  assert.equal(canSubmit(b,b.targetUrl),true);assert.equal(canSubmit(b,'https://other.com'),false);
  b=countSubmission(b,{id:'1',batchId:'batch'});assert.equal(b.completed,1);
  b=countSubmission(b,{id:'1',batchId:'batch'});assert.equal(b.completed,1);
  b=countSubmission(b,{id:'other',batchId:'old'});assert.equal(b.completed,1);
  b=countSubmission(b,{id:'2',batchId:'batch'});assert.equal(b.completed,2);assert.equal(b.active,false);
  assert.equal(canSubmit(b,b.targetUrl),false);
  assert.equal(countSubmission({...b,active:false},{id:'3',batchId:'batch'}).active,false);
});
test('回查只能关闭同浏览器会话且仍在原文章的专用标签',()=>{
  const w={sessionToken:'current',url:'http://www.a.org/post'};
  assert.equal(ownsCheckTab(w,{url:'https://a.org/post/'},'current'),true);
  assert.equal(ownsCheckTab(w,{url:'https://a.org/post'},'new-session'),false);
  assert.equal(ownsCheckTab(w,{url:'https://mine.example/work'},'current'),false);
  assert.equal(ownsCheckTab(w,null,'current'),false);
});
