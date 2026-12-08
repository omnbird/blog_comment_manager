/** 定时任务可见性只测排期派生和持久扫描状态，不模拟页面 DOM。 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scheduledChecks} from '../extension/lib/scheduled-checks.js';
import {newBacklinkCheck} from '../extension/lib/backlink-log.js';
const now=1800000000000,home='https://mine.example';
const row=(url,extra={})=>({url:`https://blog.example/${url}`,targetUrl:home,backlinkCheck:{...newBacklinkCheck(now),...extra}});

test('全项目只读任务视图显示等待、到期、重试和完成；同资源不同目标分别保留',()=>{
  const records=[row('future'),row('due',{nextCheckAt:now-1}),row('error',{nextCheckAt:now+100,error:'验证码',lastAttemptAt:now-100}),
    row('complete',{nextCheckAt:0,weekChecked:true,checkedAt:now-200}),
    {...row('future'),projectId:home,targetUrl:home+'/inner'},
    {...row('other'),targetUrl:'https://other.example'},
    {url:'https://old.example',targetUrl:home}];
  const before=structuredClone(records);
  const result=scheduledChecks(records,[{id:home,name:'我的项目'}],{now});
  assert.equal(result.total,6); assert.equal(result.scheduled,5); assert.equal(result.overdue,1); assert.equal(result.errors,1);
  assert.equal(result.nextTaskAt,now-1);
  assert.deepEqual(result.tasks.map((r)=>r.state),['overdue','retry','waiting','waiting','waiting','completed']);
  assert.equal(result.tasks.find((r)=>r.targetUrl===home+'/inner').projectName,'我的项目');
  assert.equal(result.tasks.find((r)=>r.error).lastAttemptAt,now-100);
  assert.equal(result.tasks.at(-1).stage,'complete');
  assert.deepEqual(records,before);
});

test('仅当前执行项标执行中，内存排队和重启遗留标签各有独立状态',()=>{
  const records=['run','queue','recover'].map((v)=>row(v,{nextCheckAt:now-10}));
  const result=scheduledChecks(records,[],{now,current:records[0],queued:records.slice(0,2),worker:records[2]});
  assert.deepEqual(result.tasks.map((r)=>r.state),['running','recovering','queued']);
  assert.equal(result.running,1); assert.equal(result.overdue,2);
  const restarted=scheduledChecks(records,[],{now,worker:records[0]});
  assert.equal(restarted.running,0); assert.equal(restarted.tasks[0].state,'recovering');
});

test('首次、第七天和手工重查阶段取真实排期；空任务不伪造下次时间',()=>{
  const result=scheduledChecks([row('first'),row('week',{firstChecked:true}),row('manual',{manualRequested:true})],[],{now});
  assert.deepEqual(new Set(result.tasks.map((r)=>r.stage)),new Set(['first','week','manual']));
  assert.equal(scheduledChecks([],[],{now}).nextTaskAt,0);
});

test('到期扫描开始与完成时间持久化，重复扫描合并，关闭后不再写入',async()=>{
  const {installIdbStub}=await import('./stubs.mjs');installIdbStub();
  const local={};
  globalThis.chrome={storage:{local:{get:async(k)=>({[k]:local[k]}),set:async(v)=>Object.assign(local,v)}}};
  const {BacklinkChecks}=await import('../extension/background/backlink-checks.js');
  const {getState}=await import('../extension/lib/storage.js');
  const checks=new BacklinkChecks(async()=>{});
  const first=checks.due(),second=checks.due();
  assert.equal(first,second); assert.equal(checks.scanning,true);
  await first;
  assert.equal(checks.scanning,false);
  const state=getState().backlinkScheduler;
  assert.ok(state.startedAt>0);assert.ok(state.finishedAt>=state.startedAt);assert.equal(state.error,'');
  assert.deepEqual(local.bcm_store.backlinkScheduler,state);
  await checks.shutdown();const before=structuredClone(local);
  await checks.due();assert.deepEqual(local,before);
});
