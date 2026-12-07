/** 提交持久状态与批次计数测试，只使用存储桩，不模拟页面。 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installIdbStub } from './stubs.mjs';
installIdbStub();
const local={};
globalThis.chrome={storage:{local:{get:async(k)=>({[k]:local[k]}),set:async(v)=>Object.assign(local,v)}}};
const {Submissions}=await import('../extension/background/submissions.js');
const {idbGet,idbPut,idbGetAll,idbClear,idbUpdate}=await import('../extension/lib/idb.js');
const {getState}=await import('../extension/lib/storage.js');
const targetUrl='https://hintanswer.com';
let controller, calls;
beforeEach(async()=>{
  await Promise.all(['published','publishAttempts'].map(idbClear));
  const st=getState();st.publishBatch=null;st.publishRuntime=null;
  calls=[];
  controller=new Submissions({taskConfig:()=>({targetUrl,name:'项目'}),verifyResourceFromResult:async()=>{},
    frameCall:async(...args)=>{calls.push(args);return {ok:true};}}, {due:async()=>{}},async()=>{});
});
const attempt=(id='a')=>({id,url:'https://blog.example/post',targetUrl,taskName:'项目',targetDomain:'peer.org',
  clickedAt:Date.now()-1000,tabId:4,frameId:2,documentId:'doc',operationId:'operation',
  batchId:getState().publishBatch.id,state:'submitting'});
test('默认本轮十条，显式选模式；无效范围拒绝',async()=>{
  await controller.start('auto',10);assert.equal(getState().publishBatch.limit,10);
  assert.equal(getState().publishBatch.mode,'auto');
  await assert.rejects(controller.start('auto',0),/无效/);
  await assert.rejects(controller.start('auto',101),/无效/);
  await assert.rejects(controller.start('invalid',10),/无效/);
});
test('提交不区分成功或待审核，达到上限停住，迟到的同一结果不重复入库或计数',async()=>{
  await controller.start('manual',1);const a=attempt();await idbPut('publishAttempts',a);
  await controller.finish(a,'pending','等待审核');
  const st=getState(),row=await idbGet('published',[a.url,targetUrl]);
  assert.equal(st.publishBatch.completed,1);assert.equal(st.publishBatch.active,false);
  assert.equal(row.status,'submitted');assert.equal(row.backlinkCheck.publishedAt,a.clickedAt);
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'confirmed');
  await controller.finish(a,'ok','迟到');
  assert.equal(st.publishBatch.completed,1);assert.equal((await idbGetAll('published')).length,1);
  assert.equal((await idbGet('published',[a.url,targetUrl])).status,'submitted');
});
test('结果未知或失败只保存尝试，不冒充成功发布；本轮暂停',async()=>{
  for(const status of ['unknown','failed']){
    await controller.start('auto',10);const a=attempt(status);await idbPut('publishAttempts',a);
    await controller.finish(a,status,'请人工确认');
    assert.equal((await idbGetAll('published')).length,0);
    assert.equal(getState().publishBatch.completed,0);assert.equal(getState().publishBatch.active,false);
  }
});
test('停止后当前提交仍可落库，但不能重新激活本轮',async()=>{
  await controller.start('auto',10);const a=attempt();await idbPut('publishAttempts',a);
  await controller.stop();await controller.finish(a,'ok','成功');
  assert.equal(getState().publishBatch.active,false);assert.equal(getState().publishBatch.completed,1);
});
test('重启只恢复已有提交的探测，取消未点击的监听，不调用提交',async()=>{
  await controller.start('auto',10);const a=attempt();await idbPut('publishAttempts',a);
  await idbPut('publishAttempts',{...a,id:'armed',url:a.url+'/2',state:'armed'});
  const recovered=[];controller.monitor=async(job)=>{recovered.push(job.id);};
  await controller.recover();assert.deepEqual(recovered,['a']);
  assert.equal(getState().publishBatch.active,false);
  assert.ok(calls.every((c)=>c[2]==='disarmSubmission'));
  assert.equal((await idbGet('publishAttempts',[a.url+'/2',targetUrl])).state,'cancelled');
});
test('点击通知必须来自本条标签、框架和文档；重复通知只保留一个尝试',async()=>{
  await controller.start('manual',10);const a={...attempt(),state:'armed'};await idbPut('publishAttempts',a);
  controller.monitor=async()=>{};
  assert.equal((await controller.clicked({id:a.id},{tab:{id:99},frameId:2,documentId:'doc'})).ok,false);
  assert.equal((await controller.clicked({id:a.id},{tab:{id:4},frameId:2,documentId:'old'})).ok,false);
  const sender={tab:{id:4},frameId:2,documentId:'doc'};
  await controller.clicked({id:a.id},sender);const row=await idbGet('publishAttempts',[a.url,targetUrl]);
  await controller.clicked({id:a.id},sender);
  assert.equal((await idbGetAll('publishAttempts')).length,1);
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).clickedAt,row.clickedAt);
});
test('回查原子更新保留用户备注，更新时间不增加行数',async()=>{
  const key=['https://blog.example/post',targetUrl];
  await idbPut('published',{url:key[0],targetUrl,comment:'原备注',backlinkCheck:{checkedAt:1,publishedAt:1}});
  await idbUpdate('published',key,(r)=>({...r,comment:'刚改的中文备注'}));
  for(const checkedAt of [2,3])await idbUpdate('published',key,(r)=>({...r,backlinkCheck:{...r.backlinkCheck,checkedAt}}));
  const r=await idbGet('published',key);assert.equal(r.comment,'刚改的中文备注');assert.equal(r.backlinkCheck.checkedAt,3);
  assert.equal(r.backlinkCheck.publishedAt,1);assert.equal((await idbGetAll('published')).length,1);
});
test('人工点击与停止/取消同时发生时，持久状态必须保留 submitting',async()=>{
  for(const cancel of [()=>controller.stop(),()=>controller.cancelArmed(4,'operation')]){
    await controller.start('manual',10);const a={...attempt(),state:'armed',armedAt:Date.now()-100};await idbPut('publishAttempts',a);
    controller.monitor=async()=>{};
    await Promise.all([controller.clicked({id:a.id,clickedAt:Date.now()},{tab:{id:4},frameId:2,documentId:'doc'}),cancel()]);
    assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'submitting');
    await idbClear('publishAttempts');
  }
});
test('取消监听前已发生的迟到点击仍接管，不能被当成可以重投',async()=>{
  await controller.start('manual',10);const a={...attempt(),state:'armed',armedAt:Date.now()-100};await idbPut('publishAttempts',a);
  controller.monitor=async()=>{};await controller.stop();
  await controller.clicked({id:a.id,clickedAt:Date.now()-20},{tab:{id:4},frameId:2,documentId:'doc'});
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'submitting');
  await assert.rejects(controller.start('auto',10),/仍在提交/);
});
test('清理先等待已经进入收尾的写入，之后迟到finish不会恢复数据',async()=>{
  await controller.start('auto',10);const a=attempt();await idbPut('publishAttempts',a);
  let release,entered;const gate=new Promise(r=>{release=r;});const ready=new Promise(r=>{entered=r;});
  controller.publish.verifyResourceFromResult=async()=>{entered();await gate;};
  const finish=controller.finish(a,'ok','成功');await ready;
  const stop=controller.shutdown();release();await Promise.all([finish,stop]);
  await Promise.all(['published','publishAttempts'].map(idbClear));getState().lastPublish=null;
  await controller.finish(a,'ok','迟到');
  assert.deepEqual(await idbGetAll('published'),[]);assert.deepEqual(await idbGetAll('publishAttempts'),[]);assert.equal(getState().lastPublish,null);
});
test('人工修改网页中的正文后，点击通知更新探测正文和基线，重复通知不覆盖',async()=>{
  await controller.start('manual',10);const a={...attempt(),state:'armed',armedAt:Date.now()-1000,commentText:'旧正文',baselineMatches:9,baselineOtherFrames:2};
  await idbPut('publishAttempts',a);controller.monitor=async()=>{};
  const sender={tab:{id:4},frameId:2,documentId:'doc'};
  await controller.clicked({id:a.id,commentText:'用户修改的新正文',baselineMatches:0,clickedAt:Date.now()},sender);
  await controller.clicked({id:a.id,commentText:'重复迟到旧通知',baselineMatches:20,clickedAt:Date.now()},sender);
  const row=await idbGet('publishAttempts',[a.url,targetUrl]);assert.equal(row.commentText,'用户修改的新正文');assert.equal(row.baselineMatches,2);
});
test('重启前未人工确认的点击转未知，不计数、不重投，也不留下永久提交锁',async()=>{
  await controller.start('manual',10);
  const a={...attempt(),mode:'manual'}; await idbPut('publishAttempts',a);
  await controller.recover();
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'unknown');
  assert.equal((await idbGetAll('published')).length,0);
  assert.equal(getState().publishBatch.completed,0);
  await controller.start('manual',10);
  assert.ok(calls.every((c)=>c[2]!=='submitPrepared'));
});
test('提交历史已落盘但尝试状态未收尾，重启恢复确认且不重复计数',async()=>{
  await controller.start('manual',10);
  const a={...attempt(),mode:'manual'}; await idbPut('publishAttempts',a);
  await idbPut('published',{url:a.url,targetUrl,projectId:targetUrl,status:'submitted',submittedAt:a.clickedAt,comment:'原备注'});
  await controller.recover();
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'confirmed');
  assert.equal((await idbGetAll('published')).length,1);
  assert.equal((await idbGet('published',[a.url,targetUrl])).comment,'原备注');
  assert.equal(getState().publishBatch.completed,1);
});

test('提交收尾使用持久化的实际正文记锚文本，重启旧快照不能覆盖点击证据',async()=>{
  await controller.start('manual',10);
  const old={...attempt(),commentText:`<a href="${targetUrl}">old</a>`};
  await idbPut('publishAttempts',{...old,commentText:`<a href="${targetUrl}\n">hint &amp; answer</a>`});
  await controller.finish(old,'submitted','人工确认');
  assert.equal((await idbGet('published',[old.url,targetUrl])).anchorText,'hint & answer');
  await controller.finish(old,'submitted','重复确认');
  assert.equal((await idbGetAll('published')).length,1);
});

test('网页锚文本校验失败只接受本条框架通知，暂停而不记提交',async()=>{
  await controller.start('manual',10);
  const a={...attempt(),state:'armed'}; await idbPut('publishAttempts',a);
  getState().publishRuntime={operationId:a.operationId,stage:'awaiting_review'};
  assert.equal((await controller.invalid({id:a.id},{tab:{id:99},frameId:2,documentId:'doc'})).ok,false);
  assert.equal(getState().publishBatch.active,true);
  assert.equal((await controller.invalid({id:a.id},{tab:{id:4},frameId:2,documentId:'doc'})).ok,true);
  assert.equal(getState().publishBatch.active,false);
  assert.equal((await idbGet('publishAttempts',[a.url,targetUrl])).state,'cancelled');
  assert.equal((await idbGetAll('published')).length,0);
});
