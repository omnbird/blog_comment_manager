/** 在同一文档内有限等待可编辑表单，不调用 AI，不接受新文档，不操作验证页。 */
import {abortable,sleep} from './util.js';

export async function waitForFormCandidate({probe,verify=async()=>{},onWait=async()=>{},signal,timeoutMs=0,pollMs=1000,now=Date.now,delay=sleep}) {
  const started=now();
  while(true) {
    await abortable(verify(),signal);
    const result=await abortable(probe(),signal);
    await abortable(verify(),signal);
    if(result.data?.hasCaptcha || result.data?.loginRequired)
      throw Object.assign(new Error('页面出现验证码或登录要求，已暂停。请在当前网页人工处理后重试。'),{code:'verification_required'});
    if(result.candidate && result.located?.ok)return result;
    const remaining=timeoutMs-(now()-started);
    if(remaining<=0)throw Object.assign(new Error('等待后仍未找到可填写的评论框。请确认评论区已展开，再重试检测；本次等待未调用 AI。'),{code:'form_unavailable'});
    await abortable(onWait(now()-started),signal);
    await abortable(delay(Math.min(pollMs,remaining)),signal);
  }
}
