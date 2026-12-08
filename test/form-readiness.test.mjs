/** 慢加载表单等待的时间、验证页和取消边界，不模拟 DOM。 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {waitForFormCandidate} from '../extension/lib/form-readiness.js';

const ready=()=>({data:{forms:[{}]},candidate:{candidateId:0},located:{ok:true}});
function clock() {
  let time=0;return {now:()=>time,delay:async(ms)=>{time+=ms;}};
}
test('正文先到而表单晚到时，持续规则检查直到可编辑，不以第一次空结果结束',async()=>{
  let polls=0,verified=0;
  const result=await waitForFormCandidate({...clock(),timeoutMs:60000,pollMs:1000,verify:async()=>{verified++;},
    probe:async()=>++polls<18 ? {data:{forms:[]}} : ready()});
  assert.equal(polls,18);assert.equal(verified,36);assert.equal(result.candidate.candidateId,0);
});
test('只有输入框仍未展开或未通过定位时继续等待，到上限明确提示',async()=>{
  let polls=0;
  await assert.rejects(waitForFormCandidate({...clock(),timeoutMs:3000,pollMs:1000,
    probe:async()=>{polls++;return {...ready(),located:{ok:false}};}}),{code:'form_unavailable'});
  assert.equal(polls,4);
});
test('验证码或登录出现就暂停，不继续轮询',async()=>{
  for(const flag of ['hasCaptcha','loginRequired']){
    let polls=0;
    await assert.rejects(waitForFormCandidate({...clock(),timeoutMs:60000,
      probe:async()=>{polls++;return {data:{[flag]:true}};}}),{code:'verification_required'});
    assert.equal(polls,1);
  }
});
test('取消等待或切换文档后，不重试也不接受迟到表单',async()=>{
  const controller=new AbortController();let polls=0;
  await assert.rejects(waitForFormCandidate({signal:controller.signal,timeoutMs:60000,
    probe:async()=>{polls++;controller.abort();return ready();}}),{name:'AbortError'});
  assert.equal(polls,1);
  let verified=0;
  await assert.rejects(waitForFormCandidate({timeoutMs:60000,probe:async()=>ready(),verify:async()=>{
    if(++verified===2)throw Object.assign(new Error('文档已改变'),{code:'page_changed'});
  }}),{code:'page_changed'});
});
