/** 首页引导与人工发布工作流（不模拟浏览器）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeNextAction, missingPublishSteps, publishAction } from '../extension/lib/workflow.js';

const ready = { resources: [{ url: 'https://blog.example/post' }],
  assistantTask: { targetUrl: 'https://mine.example' }, settings: { hasKey: true } };

test('首页按资源 → 目标地址 → Key → 发布引导', () => {
  assert.equal(homeNextAction({}), 'import');
  assert.equal(homeNextAction({ ...ready, assistantTask: {} }), 'task');
  assert.equal(homeNextAction({ ...ready, settings: { hasKey: false } }), 'key');
  assert.equal(homeNextAction(ready), 'publish');
});

test('发布主操作按前提与当前页面状态引导，绝不返回自动提交动作', () => {
  assert.equal(publishAction({ ...ready, assistantTask: {} }, ''), 'task');
  assert.equal(publishAction({ ...ready, settings: { hasKey: false } }, ''), 'resource');
  assert.equal(publishAction({ ...ready, settings: { hasKey: false } }, 'https://blog.example/post'), 'key');
  assert.equal(publishAction(ready, ''), 'resource');
  assert.equal(publishAction(ready, 'https://blog.example/post'), 'prepare');
  assert.equal(publishAction({ ...ready, publish: { resourceUrl: 'https://blog.example/post', stage: 'awaiting_review' } },
    'https://blog.example/post'), 'review');
  assert.equal(publishAction({ ...ready, publish: { resourceUrl: 'https://other.example', stage: 'awaiting_review' } },
    'https://blog.example/post'), 'prepare');
});

test('准备步骤可由后台快照恢复，仅补缺失项，最后始终只填表', () => {
  assert.deepEqual(missingPublishSteps(), ['checkForm', 'detectForm', 'summarize', 'genComment', 'fill']);
  assert.deepEqual(missingPublishSteps({ sumTitle: '标题', summary: '摘要', formDetected: true }), ['checkForm', 'detectForm', 'genComment', 'fill']);
  assert.deepEqual(missingPublishSteps({ sumTitle: '标题', summary: '摘要', formDetected: true, comment: '内容' }), ['checkForm', 'detectForm', 'fill']);
});

test('任何指定 AI 步骤之前都先检查并识别表单，纯规则检查可独立运行', () => {
  assert.deepEqual(missingPublishSteps({}, 'checkForm'), ['checkForm']);
  assert.deepEqual(missingPublishSteps({}, 'detectForm'), ['checkForm', 'detectForm']);
  for (const step of ['summarize', 'genComment', 'fill']) {
    assert.deepEqual(missingPublishSteps({}, step), ['checkForm', 'detectForm', step]);
  }
});


test('正文链接默认关闭，需证据及手动开启，不相关主题禁止正文链接',async()=>{
  const {bodyLinkEnabled}=await import('../extension/lib/workflow.js');
  assert.equal(bodyLinkEnabled({commentLinks:{found:true}}),false);
  assert.equal(bodyLinkEnabled({commentLinks:{found:true},includeBodyLink:true}),true);
  assert.equal(bodyLinkEnabled({commentLinks:{found:true},includeBodyLink:true,promotionAllowed:false}),false);
  assert.equal(bodyLinkEnabled({commentLinks:{found:true},includeBodyLink:false}),false);
  assert.equal(bodyLinkEnabled({commentLinks:{found:false},includeBodyLink:true}),false);
  assert.equal(bodyLinkEnabled({formKind:'profile',commentLinks:{found:true}}),false);
  assert.equal(bodyLinkEnabled(),false);
});

test('品牌选择后从身份继续，不重新扫描证据，缺原文时直接填身份',async()=>{
  const {resumePublishSteps}=await import('../extension/lib/workflow.js');
  assert.deepEqual(resumePublishSteps({}),['prepareIdentity','summarize','genComment','fill']);
  assert.deepEqual(resumePublishSteps({summary:'摘要',sumTitle:'标题'}),['prepareIdentity','genComment','fill']);
  assert.deepEqual(resumePublishSteps({manualCommentOnly:true}),['prepareIdentity','fill']);
});

test('实际验证只有评论框时默认正文留链，不因关联判断关闭，仍可手动关闭且不放宽其他表单',async()=>{
  const {isCommentOnlyForm,bodyLinkAvailable,bodyLinkRequested,bodyLinkEnabled}=await import('../extension/lib/workflow.js');
  const manual={formValidated:true,formKind:'blog_comment',formFields:{author:false,email:false,website:false,other:false},commentLinks:{found:false}};
  assert.equal(isCommentOnlyForm(manual),true);
  assert.equal(bodyLinkAvailable(manual),true);
  assert.equal(bodyLinkRequested(manual),true);
  assert.equal(bodyLinkEnabled(manual),true);
  assert.equal(bodyLinkEnabled({...manual,includeBodyLink:false}),false);
  assert.equal(bodyLinkEnabled({...manual,promotionAllowed:false}),true);
  assert.equal(bodyLinkEnabled({...manual,promotionAllowed:false,includeBodyLink:false}),false);
  for(const changed of [{formValidated:false},{formFields:{}},{formKind:'profile'},
    ...['author','email','website','other'].map((field)=>({formFields:{...manual.formFields,[field]:true}}))]) {
    assert.equal(isCommentOnlyForm({...manual,...changed}),false);
    assert.equal(bodyLinkAvailable({...manual,...changed}),false);
  }
});
