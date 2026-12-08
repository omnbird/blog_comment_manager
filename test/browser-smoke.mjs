/** 独立 Chrome 冒烟验证：临时配置和扩展副本，仅向本地 HTTP 测试页提交，不调用 AI 或真实博客。
 * 手动执行 node test/browser-smoke.mjs；可用 BCM_CHROME 指定 Chrome 可执行文件。
 * 不属于 node --test 的纯逻辑单测，要求支持 Extensions.loadUnpacked 的近期 Chrome。 */
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, cp, appendFile} from 'node:fs/promises';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url)).replace(/\/$/,'');
const profile=await mkdtemp('/tmp/bcm-chrome-');
const extensionDir=await mkdtemp('/tmp/bcm-test-extension-');await cp(root+'/extension',extensionDir,{recursive:true});await appendFile(extensionDir+'/background/service-worker.js',"\nimport {PUBLISH_SELECTORS as TEST_SELECTORS} from '../lib/config.js';globalThis.__testModules={getState,LIMITS,PUBLISH_SELECTORS:TEST_SELECTORS,idbPut,idbGet,idbGetAll,newBacklinkCheck};\n");
const child=spawn(process.env.BCM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless=new',`--user-data-dir=${profile}`,'--remote-debugging-port=0','--enable-unsafe-extension-debugging','--no-first-run','--no-default-browser-check','--disable-background-networking'],{stdio:['ignore','ignore','pipe']});
const endpoint=await new Promise((resolve,reject)=>{let buf='';const timeout=setTimeout(()=>reject(new Error('Chrome启动超时')),15000);child.stderr.on('data',(data)=>{buf+=data;const match=buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(match){clearTimeout(timeout);resolve(match[1]);}});child.on('exit',(code)=>reject(new Error('Chrome退出 '+code)));});
const ws=new WebSocket(endpoint);await new Promise(r=>ws.addEventListener('open',r));
let nextId=1;const callbacks=new Map();ws.addEventListener('message',({data})=>{const m=JSON.parse(data);if(m.id){const p=callbacks.get(m.id);callbacks.delete(m.id);if(m.error)p.reject(new Error(JSON.stringify(m.error)));else p.resolve(m.result);}});
const cdp=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=nextId++;callbacks.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params,...sessionId?{sessionId}:{}}));});
const evaluate=async(sessionId,expression)=>{const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId);if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
const attach=async(targetId)=>(await cdp('Target.attachToTarget',{targetId,flatten:true})).sessionId;
const pause=(ms)=>new Promise(r=>setTimeout(r,ms));
let server;
const posted=[];
let presence=true;
const text='A thoughtful comment about this useful article and its central argument.';
const editor=(kind)=>`<form id="commentform" method="post" action="/submitted"><textarea name="comment" id="comment" required></textarea><input id="author" name="author"><input id="email" name="email"><input id="url" name="url"><button id="submit" type="submit">Post Comment</button></form>${kind==='spa'||kind==='unknown'||kind==='custom'?`<script>document.querySelector('form').onsubmit=async(e)=>{e.preventDefault();await fetch('/accept?kind=${kind}');${kind==='custom'?`document.querySelector('#comments').innerHTML='<div class=\"comment-content\"></div>';document.querySelector('.comment-content').textContent=document.querySelector('#comment').value;`:kind==='spa'?`document.querySelector('#comments').innerHTML='<div class="notice">comment posted</div><div class="comment-content">${text} <a href="https://hintanswer.com">网站</a></div>';`:''}}</script>`:''}`;
const html=(body)=>`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>本地评论测试</title><main><p>Local article with enough readable text for extension readiness checks. This is only a local fixture, not a real blog or service.</p>${body}</main>`;
server=http.createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');
 if(req.method==='POST') {let body='';for await(const chunk of req)body+=chunk;posted.push({route:'reload',at:Date.now(),target:new URLSearchParams(body).get('url'),source:req.headers.referer});await pause(900);res.writeHead(303,{Location:'/result'});res.end();return;}
 if(url.pathname==='/accept'){posted.push({route:url.searchParams.get('kind'),at:Date.now()});await pause(900);res.end('accepted');return;}
 if(url.pathname==='/canonical'){res.writeHead(302,{Location:'/canonical/'});res.end();return;}
 if(url.pathname==='/comment-entry'){res.writeHead(302,{Location:'/comment-empty'});res.end();return;}
 res.setHeader('Content-Type','text/html;charset=utf-8');
 if(url.pathname==='/blocked'){res.statusCode=403;res.end(html('<h1>403 Forbidden</h1><p>Access denied</p>'));return;}
 if(url.pathname==='/presence')res.end(html('<section id="comments">'+(presence?'<div class="comment-content"><a href="https://hintanswer.com" rel="nofollow ugc">网站</a></div>':'')+'</section>'));
 else if(url.pathname==='/canonical/')res.end(html('<div class="comment-content"><a href="//hintanswer.com" rel="nofollow">网站</a></div>'));
 else if(url.pathname==='/redirect-iframe')res.end(html(`<section id="comments"><iframe src="http://localhost:${server.address().port}/comment-entry"></iframe></section>`));
 else if(url.pathname==='/comment-empty')res.end(html('<section id="comments">No comments yet</section>'));
 else if(url.pathname==='/result')res.end(html(`<div class="notice">comment posted</div><div class="comment-content">${text} <a href="https://hintanswer.com" rel="">网站</a></div>`));
 else if(url.pathname==='/iframe')res.end(html(`<section id="comments"><iframe style="width:700px;height:500px" src="http://localhost:${server.address().port}/comment-frame"></iframe></section>`));
 else if(url.pathname==='/comment-frame')res.end(html('<div id="comments"></div>'+editor('spa')));
 else res.end(html('<div id="comments">'+(url.pathname==='/spa'&&posted.some(p=>p.route==='spa')?'<div class="comment-content">'+text+' <a href="https://hintanswer.com">网站</a></div>':'')+'</div>'+editor(url.pathname.slice(1))));
});await new Promise(r=>server.listen(0,'0.0.0.0',r));
const origin=`http://127.0.0.1:${server.address().port}`;
try{
 const ext=await cdp('Extensions.loadUnpacked',{path:extensionDir});
 const panelTarget=(await cdp('Target.createTarget',{url:`chrome-extension://${ext.id}/sidepanel/panel.html`})).targetId;
 const panel=await attach(panelTarget);await cdp('Runtime.enable',{},panel);await pause(1000);
 let workerInfo;
 for(let i=0;i<30;i++){workerInfo=(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.startsWith(`chrome-extension://${ext.id}/`));if(workerInfo)break;await pause(100);}
 assert.ok(workerInfo,'扩展后台启动');const worker=await attach(workerInfo.targetId);
 const rpc=async(msg)=>{const r=await evaluate(panel,`chrome.runtime.sendMessage(${JSON.stringify(msg)})`);return r;};
 let r=await rpc({type:'saveProject',name:'本地测试',targetUrl:'https://hintanswer.com'});
 assert.equal(r.ok,true,JSON.stringify(r));
 const prepare=async(path,frame=false)=>{
  const r=await rpc({type:'pub:openResource',url:origin+path,refDomain:'peer.example'});assert.equal(r.ok,true,JSON.stringify(r));
  await pause(600);const tabId=r.tabId;const op=crypto.randomUUID();
  const prepared=await evaluate(worker,`(async()=>{
   const {getState,PUBLISH_SELECTORS,LIMITS}=globalThis.__testModules;
   await chrome.scripting.executeScript({target:{tabId:${tabId},allFrames:true},files:['content/publisher.js']});
   const found=await chrome.scripting.executeScript({target:{tabId:${tabId},allFrames:true},func:(selectors,limits)=>window.__BCM_PUB__.detect({selectors,limits,pageUrl:location.href}),args:[PUBLISH_SELECTORS,LIMITS]});
   const f=found.find(x=>x.result?.forms?.length);if(!f)throw new Error('没有候选表单 '+JSON.stringify(found));
   const form={comment:'#comment',author:'#author',email:'#email',url:'#url',submit:'#submit'};
   const [filled]=await chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[f.frameId]},func:(form,text)=>window.__BCM_PUB__.fill({form,candidateId:0,comment:text,identity:{name:'Local Test',email:'test@example.org',website:'https://hintanswer.com'}}),args:[form,${JSON.stringify(text)}]});
   if(!filled.result.ok)throw new Error(JSON.stringify(filled.result));
   const [top]=found.filter(x=>x.frameId===0);const tab=await chrome.tabs.get(${tabId});
   getState().publishRuntime={resourceUrl:tab.url,sourceUrl:${JSON.stringify(origin+path)},tabId:${tabId},stage:'awaiting_review',operationId:${JSON.stringify(op)},pageDocumentId:top.documentId,refDomain:'peer.example',manual:{form,formValidated:true,frameId:f.frameId,documentId:f.documentId,comment:${JSON.stringify(text)}}};
   return {frameId:f.frameId};
  })()`);
  assert.equal(prepared.frameId>0,frame);
  return {tabId,op,url:origin+path};
 };
 const run=async(path,mode,frame=false)=>{
  const job=await prepare(path,frame);
  let start=await rpc({type:'pub:startBatch',mode,limit:1});assert.equal(start.ok,true,JSON.stringify(start));const batchId=start.snapshot.publishBatch.id;
  const count=posted.length;const armed=await rpc({type:'pub:armSubmission',batchId,tabId:job.tabId,operationId:job.op});assert.equal(armed.ok,true,JSON.stringify(armed));
  if(mode==='manual'){
   if(path==='/custom')await evaluate(worker,`chrome.scripting.executeScript({target:{tabId:${job.tabId}},func:()=>{document.querySelector('#comment').value='This is the actual comment edited by the user before clicking submit.';}})`);
   await pause(300);assert.equal(posted.length,count,'人工模式不能代点');
   await evaluate(worker,`chrome.scripting.executeScript({target:{tabId:${job.tabId},allFrames:true},func:()=>document.querySelector('#submit')?.click()})`);
   await pause(1200);
   const before=(await rpc({type:'getSnapshot'})).snapshot;
   assert.equal(before.publishBatch.completed,0,'人工点击网页后必须等待已提交确认');
   assert.equal(before.submissionAttempts.find(a=>a.operationId===job.op).state,'submitting');
   const nav=await rpc({type:'pub:navigate',url:origin+'/other',expectedTabId:job.tabId});assert.equal(nav.ok,false,'人工确认前不能导航');
   const marked=await rpc({type:'pub:markSubmitted',resourceUrl:job.url,expectedTabId:job.tabId,expectedTargetUrl:'https://hintanswer.com'});
   assert.equal(marked.ok,true,JSON.stringify(marked));
  }
  let snap;
  for(let i=0;i<45;i++){
   snap=(await rpc({type:'getSnapshot'})).snapshot;
   const a=snap.submissionAttempts.find(a=>a.operationId===job.op);
   if(a&&['confirmed','unknown','failed'].includes(a.state))break;
   if(i===1){const nav=await rpc({type:'pub:navigate',url:origin+'/other',expectedTabId:job.tabId});assert.equal(nav.ok,false,'提交中禁止导航');}
   await pause(300);
  }
  const a=snap.submissionAttempts.find(a=>a.operationId===job.op);
  assert.equal(a.state,'confirmed',JSON.stringify(a));assert.equal(snap.publishBatch.completed,1);assert.equal(snap.publishBatch.active,false);
  assert.equal(posted.length,count+1,'仅发生一次提交');
  const record=snap.backlinkRecords.find(x=>x.url===job.url.split('#')[0]);
  assert.ok(record,'保存原资源网址而非结果页');
  console.log('通过',path,mode,'frame',frame,'status',record.status,'rel',record.rel_type);
  return {job,snap,record};
 };
 const reload=await run('/reload#fragment','auto');
 const spa=await run('/spa','manual');assert.equal(spa.record.status,'pending');assert.ok(spa.record.nextCheckAt>Date.now()+86000000,'24小时后首次检查');
 const iframe=await run('/iframe','auto',true);assert.equal(iframe.record.status,'pending');
 let note=await rpc({type:'backlink:note',url:spa.record.url,targetUrl:'https://hintanswer.com',note:'中文，备注'});assert.equal(note.ok,true);
 const oldCheck=spa.record.checked_at;
 await rpc({type:'backlink:recheck',url:spa.record.url,targetUrl:'https://hintanswer.com'});
 await rpc({type:'backlink:recheck',url:spa.record.url,targetUrl:'https://hintanswer.com'});
 for(let i=0;i<60;i++){const record=(await rpc({type:'getSnapshot'})).snapshot.backlinkRecords.find(x=>x.url===spa.record.url);if(record.checked_at || record.error)break;await pause(300);}
 let snapshot=(await rpc({type:'getSnapshot'})).snapshot;
 assert.equal(snapshot.backlinkStats.total,3,'重复回查不增行');
 const checked=snapshot.backlinkRecords.find(x=>x.url===spa.record.url);assert.equal(checked.status,'visible',JSON.stringify(checked));assert.equal(checked.rel_type,'dofollow');assert.equal(checked.page_indexable,false);
 assert.equal(snapshot.backlinkRecords.find(x=>x.url===spa.record.url).note,'中文，备注');
 const csv=await rpc({type:'backlink:export'});assert.ok(csv.csv.startsWith('\uFEFFpage_url,domain,published_at,target_url,status,rel_type,page_indexable,checked_at,note'));
 console.log('通过 CSV、回查去重、备注保留');
 for(const path of ['/canonical','/redirect-iframe']){
  await evaluate(worker,`globalThis.__testModules.idbPut('published',{url:${JSON.stringify(origin+path)},targetUrl:'https://hintanswer.com',publishedAt:'2026-12-05 12:00',comment:'',backlinkCheck:{publishedAt:Date.now(),checkedAt:0,status:'pending',retryCount:0,nextCheckAt:Date.now(),weekChecked:false}})`);
  await rpc({type:'backlink:recheck',url:origin+path,targetUrl:'https://hintanswer.com'});
  let found;for(let i=0;i<35;i++){await pause(300);const records=(await rpc({type:'getSnapshot'})).snapshot.backlinkRecords;found=records.find(x=>x.url===origin+path);if(found.checked_at || found.error)break;}
  assert.equal(found.error,'',JSON.stringify(found));assert.equal(found.status,path==='/canonical'?'visible':'hidden');
  if(path==='/canonical')assert.equal(found.rel_type,'nofollow');console.log('通过',path,found.status,found.rel_type);
 }
 await run('/custom','manual');
 const unknown=await prepare('/unknown');await evaluate(worker,`(async()=>{const {LIMITS}=globalThis.__testModules;LIMITS.submissionTimeoutMs=1800;LIMITS.submissionQuietMs=100;await chrome.scripting.executeScript({target:{tabId:${unknown.tabId}},world:'MAIN',func:()=>{document.querySelector('form').onsubmit=(event)=>event.preventDefault();}});})()`);
 const blockedPostCount=posted.length;
 const started=await rpc({type:'pub:startBatch',mode:'auto',limit:10});await rpc({type:'pub:armSubmission',batchId:started.snapshot.publishBatch.id,tabId:unknown.tabId,operationId:unknown.op});await pause(2600);
 snapshot=(await rpc({type:'getSnapshot'})).snapshot;const a=snapshot.submissionAttempts.find(a=>a.operationId===unknown.op);
 assert.equal(a.state,'unknown',JSON.stringify(a));assert.equal(snapshot.publishBatch.completed,0);assert.equal(snapshot.publishBatch.active,false);
 assert.equal(snapshot.backlinkStats.total,6);
 assert.equal(posted.length,blockedPostCount,'静默阻止表单时没有任何提交请求，不能记已提交');
 console.log('通过 未知结果暂停，不计成功，不重复提交');
 const ui=await evaluate(panel,`({stats:document.querySelector('#backlink-stats').textContent,mode:document.querySelector('#publish-mode').value,rows:document.querySelectorAll('.check-row').length})`);
 assert.equal(ui.rows,6);console.log('通过 实际侧栏渲染',ui);
 // 完整侧栏接续：只在临时测试副本中截断 AI 请求，返回本地固定数据。
 assert.equal((await rpc({type:'clearData'})).ok,true);
 await evaluate(worker,`(()=>{
  globalThis.__testModules.LIMITS.submissionTimeoutMs=45000;
  globalThis.__testModules.LIMITS.submissionQuietMs=3000;
  globalThis.__mockAiCalls=0;
  globalThis.fetch=async(url,options)=>{
   if(!String(url).startsWith('https://openrouter.ai/'))throw new Error('测试禁止外部请求');
   globalThis.__mockAiCalls++;
   const system=JSON.parse(options.body).messages[0].content;
   const value=system.includes('表单识别助手')?{comment:'#comment',author:'#author',email:'#email',url:'#url',submit:'#submit',formSelector:'#commentform',linkMethod:'website_field'}
    :system.includes('文章摘要助手')?{title:'Local article',summary:'A local article about useful evidence and careful conclusions.',language:'English'}
    :system.includes('读者身份')?{name:'Local Test',email:'test@example.org'}:null;
   return new Response(JSON.stringify({choices:[{message:{content:value?JSON.stringify(value):${JSON.stringify(text)}},finish_reason:'stop'}]}),{status:200});
  };
 })()`);
 assert.equal((await rpc({type:'saveProject',name:'自动接续测试',targetUrl:'https://hintanswer.com'})).ok,true);
 const day=new Date();const date=[day.getFullYear(),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0')].join('-');
 assert.equal((await rpc({type:'dailyPlan:save',projectId:'https://hintanswer.com',date,targets:[{targetUrl:'https://hintanswer.com',count:1},{targetUrl:'https://hintanswer.com/inner',count:1}]})).ok,true);
 for(const [i,path]of ['/ui-a','/ui-b','/ui-c'].entries())await evaluate(worker,`globalThis.__testModules.idbPut('analysis',{url:${JSON.stringify(origin+path)},targetDomain:'peer.example',status:'ready',enabled:true,checkedAt:${i+1}})`);
 await rpc({type:'setSettings',patch:{openrouterKey:'local-test-key',summaryLang:'en',publishMode:'auto',publishLimit:2}});
 await pause(200);await evaluate(panel,`document.querySelector('[data-project]').click()`);
 for(let i=0;i<60;i++){snapshot=(await rpc({type:'getSnapshot'})).snapshot;if(snapshot.publish?.stage==='awaiting_review')break;await pause(250);}
 assert.equal(snapshot.publish?.stage,'awaiting_review',JSON.stringify(snapshot.publish));
 const postStart=posted.length;
 await evaluate(panel,`document.querySelector('#start-batch').click()`);
 for(let i=0;i<100;i++){await pause(300);snapshot=(await rpc({type:'getSnapshot'})).snapshot;if(snapshot.publishBatch?.completed===2||snapshot.publishBatch?.reason)break;}
 assert.equal(snapshot.publishBatch.completed,2,JSON.stringify(snapshot.publishBatch));assert.equal(snapshot.publishBatch.active,false);
 await pause(500);assert.equal(posted.length-postStart,2,'侧栏恰好自动提交两条');
 assert.equal(snapshot.backlinkStats.total,2);
 assert.equal(snapshot.dailyPlan.done,2);assert.deepEqual(snapshot.dailyPlan.targets.map(t=>t.done),[1,1]);
 assert.equal(snapshot.projectHistory.every(r=>r.projectId==='https://hintanswer.com'),true);
 assert.deepEqual(posted.slice(postStart).map(r=>r.target),['https://hintanswer.com','https://hintanswer.com/inner'],'实际表单网址必须随目标切换');
 assert.equal(new Set(posted.slice(postStart).map(r=>r.source)).size,2,'同一项目不能向同一文章重复评论');
 console.log('通过 完整侧栏首页与内页各一条，完成当天计划后停止');
 await evaluate(panel,`document.querySelector('#daily-plan-button').click()`);await pause(500);
 assert.equal(await evaluate(panel,`document.querySelector('#view-daily').hidden`),false);
 assert.equal(await evaluate(panel,`document.querySelectorAll('.daily-target-row').length`),2);
 await evaluate(panel,`document.querySelector('#add-daily-target').click();const row=document.querySelector('.daily-target-row:last-child');row.querySelector('[data-target-url]').value='https://hintanswer.com/inner-two';row.querySelector('[data-target-count]').value='1';document.querySelector('#daily-plan-form').requestSubmit()`);await pause(500);
 snapshot=(await rpc({type:'getSnapshot'})).snapshot;assert.equal(snapshot.dailyPlan.total,3);assert.equal(snapshot.dailyPlan.done,2);assert.equal(snapshot.dailyPlan.remaining,1);
 console.log('通过 每日设置页面添加内页，修改计划保留已提交数量');
 // 真实侧栏的单按钮人工确认，网页回显不含目标外链也继续。
 await rpc({type:'setSettings',patch:{publishMode:'manual'}});
 await evaluate(panel,`document.querySelector('#daily-back').click();document.querySelector('#start-batch').click()`);
 for(let i=0;i<70;i++){snapshot=(await rpc({type:'getSnapshot'})).snapshot;if(snapshot.publish?.stage==='awaiting_review'&&snapshot.submissionAttempts.some(a=>a.state==='armed'))break;await pause(200);}
 const manualTab=snapshot.publish.tabId;
 assert.equal(snapshot.assistantTask.targetUrl,'https://hintanswer.com/inner-two');
 assert.equal(await evaluate(panel,`document.querySelector('#save-next').hidden`),false);
 await evaluate(worker,`chrome.scripting.executeScript({target:{tabId:${manualTab}},func:()=>document.querySelector('#submit').click()})`);
 await pause(1300);snapshot=(await rpc({type:'getSnapshot'})).snapshot;
 assert.equal(snapshot.dailyPlan.done,2,'网页提交后不自动确认');
 await evaluate(panel,`document.querySelector('#save-next').click()`);
 for(let i=0;i<30;i++){snapshot=(await rpc({type:'getSnapshot'})).snapshot;if(snapshot.dailyPlan.done===3)break;await pause(200);}
 assert.equal(snapshot.dailyPlan.done,3);assert.equal(snapshot.dailyPlan.remaining,0);
 assert.equal(posted.at(-1).target,'https://hintanswer.com/inner-two');
 console.log('通过 人工只点已提交，不等待外链出现，按实际内页计数');

 // 用过去的提交时间加速验证两个时间点；关闭侧栏后只由真实 alarm 触发检查。
 const checkUrl=origin+'/presence';
 await evaluate(worker,`(async()=>{const {idbPut,newBacklinkCheck}=globalThis.__testModules;const at=Date.now()-86400001;
  await idbPut('published',{url:${JSON.stringify(checkUrl)},targetUrl:'https://hintanswer.com',projectId:'https://hintanswer.com',status:'submitted',submittedAt:at,publishedAt:new Date(at).toISOString(),comment:'保留的备注',backlinkCheck:newBacklinkCheck(at)});
  for(const targetDomain of ['peer-a','peer-b']){await idbPut('analysis',{url:${JSON.stringify(checkUrl)},targetDomain,status:'ready'});await idbPut('backlinks',{url:${JSON.stringify(checkUrl)},targetDomain});}
 })()`);
 await cdp('Target.closeTarget',{targetId:panelTarget});
 const alarmCheck=async()=>{
  const before=await evaluate(worker,`(async()=>(await globalThis.__testModules.idbGet('published',[${JSON.stringify(checkUrl)},'https://hintanswer.com'])).backlinkCheck.checkedAt)()`);
  await evaluate(worker,`chrome.alarms.create('bcm-backlink-checks',{when:Date.now()+500})`);
  let check;
  for(let i=0;i<75;i++){check=await evaluate(worker,`(async()=>(await globalThis.__testModules.idbGet('published',[${JSON.stringify(checkUrl)},'https://hintanswer.com'])).backlinkCheck)()`);if(check.checkedAt>before||check.error)break;await pause(250);}
  assert.equal(check.error,'',JSON.stringify(check));assert.ok(check.checkedAt>before,JSON.stringify(check));return check;
 };
 let check=await alarmCheck();assert.equal(check.status,'visible');assert.equal(check.firstChecked,true);assert.equal(check.weekChecked,false);assert.equal(check.relType,'mixed');
 presence=false;
 await evaluate(worker,`(async()=>{const {idbGet,idbPut}=globalThis.__testModules;const row=await idbGet('published',[${JSON.stringify(checkUrl)},'https://hintanswer.com']);row.backlinkCheck.publishedAt=Date.now()-7*86400000-1;row.backlinkCheck.nextCheckAt=Date.now();await idbPut('published',row);})()`);
 check=await alarmCheck();assert.equal(check.status,'hidden');assert.equal(check.weekChecked,true);assert.equal(check.everVisible,true);assert.equal(check.nextCheckAt,0);
 console.log('通过 关闭侧栏后真实alarm执行24小时和第7天回查，识别曾出现后消失');
 const reviewTarget=(await cdp('Target.createTarget',{url:`chrome-extension://${ext.id}/sidepanel/panel.html`})).targetId;
 const reviewPanel=await attach(reviewTarget);await cdp('Runtime.enable',{},reviewPanel);await pause(500);
 await evaluate(reviewPanel,`document.querySelector('[data-project]').click()`);await pause(400);
 await evaluate(reviewPanel,`document.querySelector('#show-backlinks').click();document.querySelectorAll('.check-row').forEach(row=>{if(row.dataset.url===${JSON.stringify(checkUrl)})row.querySelector('[data-check-action="delete"]').click();})`);
 await pause(500);
 const remaining=await evaluate(worker,`(async()=>{const {idbGet,idbGetAll}=globalThis.__testModules;return {history:await idbGet('published',[${JSON.stringify(checkUrl)},'https://hintanswer.com']),resources:(await idbGetAll('analysis')).filter(r=>r.url===${JSON.stringify(checkUrl)}),backlinks:(await idbGetAll('backlinks')).filter(r=>r.url===${JSON.stringify(checkUrl)})};})()`);
 assert.deepEqual(remaining.resources,[]);assert.deepEqual(remaining.backlinks,[]);assert.equal(remaining.history.comment,'保留的备注');assert.equal(remaining.history.status,'submitted');
 console.log('通过 回查异常行手动删除全部来源归档，保留发布历史和备注');
 const blockedUrl=origin+'/blocked';
 await evaluate(worker,`(async()=>{const {idbPut,newBacklinkCheck}=globalThis.__testModules;const at=Date.now()-7*86400000-1;
  await idbPut('published',{url:${JSON.stringify(blockedUrl)},targetUrl:'https://hintanswer.com',projectId:'https://hintanswer.com',status:'submitted',submittedAt:at,publishedAt:new Date(at).toISOString(),backlinkCheck:newBacklinkCheck(at)});
  await idbPut('analysis',{url:${JSON.stringify(blockedUrl)},targetDomain:'peer-a',status:'ready'});
 })()`);
 await evaluate(reviewPanel,`chrome.runtime.sendMessage({type:'backlink:recheck',url:${JSON.stringify(blockedUrl)},targetUrl:'https://hintanswer.com'})`);
 let blocked;
 for(let i=0;i<65;i++){blocked=await evaluate(reviewPanel,`(async()=>{const r=await chrome.runtime.sendMessage({type:'getSnapshot'});return r.snapshot.backlinkRecords.find(row=>row.url===${JSON.stringify(blockedUrl)});})()`);if(blocked.error)break;await pause(250);}
 assert.equal(blocked.result,'unknown');assert.equal(blocked.weekChecked,false);assert.equal(blocked.inLibrary,true);
 console.log('通过 第7天403仅显示无法检查，不判失效、不删除资源');
 await cdp('Browser.close');
}finally{ws.close();child.kill();await new Promise(r=>server.close(r));await pause(500);await rm(profile,{recursive:true,force:true});await rm(extensionDir,{recursive:true,force:true});}
