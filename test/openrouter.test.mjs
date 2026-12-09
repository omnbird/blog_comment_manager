// fetch 最小桩：假 OpenRouter 响应，只验证解析逻辑，非浏览器模拟
const { getState } = await import('../extension/lib/storage.js');
const { LIMITS } = await import('../extension/lib/config.js');
const { chat, chatJSON, classifyPage, detectForm, getModel, testKey } = await import('../extension/lib/openrouter.js');
import { test } from 'node:test';
import assert from 'node:assert/strict';

LIMITS.aiDelayMs = 0; // 测试不受限流间隔影响

function stubFetch(content, { status = 200 } = {}) {
  globalThis.fetch = async () => ({
    ok: status < 400,
    status,
    json: async () => (status < 400
      ? { choices: [{ message: { content } }] }
      : { error: { message: 'bad key' } }),
    text: async () => 'err',
  });
}

test('未配置 API Key 时直接报错', async () => {
  await assert.rejects(chat('classify', [{ role: 'user', content: 'hi' }]), /API Key/);
});

test('chatJSON 正常解析模型 JSON 输出', async () => {
  getState().settings.openrouterKey = 'test-key';
  stubFetch('{"type":"blog_comment","commentable":true,"reason":"wp评论"}');
  const out = await chatJSON('classify', 'sys', 'user');
  assert.equal(out.type, 'blog_comment');
});

test('chatJSON 对脏输出（JSON 前后有废话）也能提取', async () => {
  stubFetch('好的，以下是结果：{"type":"profile","commentable":false,"reason":"个人主页"} 请查收');
  const out = await chatJSON('classify', 'sys', 'user');
  assert.equal(out.type, 'profile');
});

test('classifyPage 归一化非法类型为 other', async () => {
  stubFetch('{"type":"forum","commentable":true,"reason":"论坛"}');
  const v = await classifyPage({ url: 'https://a.com/1', title: 't', text: 'body' });
  assert.equal(v.type, 'other');
  assert.equal(v.commentable, true);

  stubFetch('{"type":"blog_comment","commentable":true,"reason":"WordPress 文章"}');
  const v2 = await classifyPage({ url: 'https://a.com/2', title: 't', text: 'body' });
  assert.equal(v2.type, 'blog_comment');
});

test('detectForm 透传选择器字段', async () => {
  stubFetch('{"comment":"#comment","author":"#author","email":"#email","url":"#url","submit":"#submit","saveInfo":"","linkMethod":"website_field","formSelector":"#commentform"}');
  const f = await detectForm({ formHtml: '<form id="commentform"></form>', pageUrl: 'https://a.com/1' });
  assert.equal(f.comment, '#comment');
  assert.equal(f.linkMethod, 'website_field');
});

test('getModel 按角色取模型', () => {
  getState().settings.models.discover = 'model-A';
  assert.equal(getModel('discover'), 'model-A');
  getState().settings.models.discover = undefined; // 缺失时回退 classify
  assert.equal(getModel('discover'), getState().settings.models.classify);
});

test('testKey：401 返回 ok:false，200 返回 ok:true', async () => {
  stubFetch('', { status: 401 });
  const bad = await testKey('wrong');
  assert.equal(bad.ok, false);
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: { label: 'my-key', usage: 0.1, limit: 10 } }) });
  const good = await testKey('right');
  assert.equal(good.ok, true);
  assert.equal(good.label, 'my-key');
});

test('chat 超过 aiTimeoutMs 主动中止并报超时', async () => {
  getState().settings.openrouterKey = 'test-key';
  getState().settings.aiTimeoutMs = 50;
  // fetch 挂死只在 abort 时 reject：验证超时由客户端主动中止
  globalThis.fetch = (url, init) => new Promise((_, rej) => {
    init.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
  });
  await assert.rejects(chat('classify', [{ role: 'user', content: 'hi' }]), /超时/);
  getState().settings.aiTimeoutMs = 20000; // 还原，避免影响其他用例
});

test('智谱直连用自己的 Key/模型/官方端点与低强度 reasoning_effort', async () => {
  const s = getState().settings;
  s.aiProvider = 'zhipu';
  s.zhipuKey = 'zhipu-secret';
  s.zhipuModels = { classify: 'glm-5.3-flash' };
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ choices: [{ message: { content: '完成' } }] }) };
  };
  assert.equal(await chat('classify', [{ role: 'user', content: '你好' }]), '完成');
  assert.equal(captured.url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  assert.equal(captured.headers.Authorization, 'Bearer zhipu-secret');
  assert.equal('HTTP-Referer' in captured.headers, false);
  assert.equal(captured.body.model, 'glm-5.3-flash');
  assert.equal(captured.body.reasoning_effort, 'low');
  assert.equal('reasoning' in captured.body, false);
  s.aiProvider = 'openrouter';
});

test('智谱连接测试使用最小对话，错误不返回原始响应体', async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body), signal: init.signal };
    return { ok: false, status: 401, text: async () => 'SECRET' };
  };
  const bad = await testKey('wrong', 'zhipu', 'glm-5.3-flash');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.includes('SECRET'), false);
  assert.equal(captured.body.model, 'glm-5.3-flash');
  assert.equal(captured.body.reasoning_effort, 'low');
  assert.equal(captured.signal instanceof AbortSignal, true);
});

test('chat 请求体带低强度 reasoning（防思考模型吃光 max_tokens）', async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };
  await chat('classify', [{ role: 'user', content: 'hi' }]);
  assert.equal(captured.reasoning?.effort, 'low');
});

test('content 为空且 finish_reason=length 时报错提示思考占用额度', async () => {
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ finish_reason: 'length', message: { content: null, reasoning: '...' } }] }),
  });
  await assert.rejects(chat('classify', [{ role: 'user', content: 'hi' }]), /截断/);
});

test('summarizeArticle 返回指定语言的标题与摘要并识别文章语言，空摘要报错', async () => {
  const { summarizeArticle } = await import('../extension/lib/openrouter.js');
  stubFetch('{"title":"中文标题","summary":"文章讲了三个要点：A、B、C。","language":"English"}');
  const s = await summarizeArticle({ title: 'English Title', text: '很长很长的正文'.repeat(100), lang: 'zh' });
  assert.equal(s.title, '中文标题');
  assert.equal(s.summary, '文章讲了三个要点：A、B、C。');
  assert.equal(s.language, 'English');
  assert.equal(s.promotionAllowed,false);
  stubFetch('{"summary":"拼字谜题规则","promotionAllowed":true}');
  assert.equal((await summarizeArticle({title:'规则',text:'正文'})).promotionAllowed,true);
  // 模型没给 title 时回退原标题
  stubFetch('{"title":"","summary":"摘要"}');
  const s2 = await summarizeArticle({ title: 'Orig', text: 'x' });
  assert.equal(s2.title, 'Orig');
  stubFetch('{"title":"t","summary":"  "}');
  await assert.rejects(summarizeArticle({ title: 't', text: 'x' }), /摘要为空/);
});

test('正文主题限制禁止不相关提及，相关主题最多一次，包含强制链接替换后的重复', async () => {
  const {generateComment} = await import('../extension/lib/openrouter.js');
  const article = {title:'文章',text:'正文'};
  const options = {targetUrl:'https://mine.example',configuredAnchors:['My Brand'],anchorText:'My Brand',linkMethod:'plain_text'};
  stubFetch('只讨论文章的具体例子。');
  assert.equal(await generateComment(article,{...options,promotionAllowed:false}),'只讨论文章的具体例子。');
  stubFetch('这里可以提到 My Brand。');
  await assert.rejects(generateComment(article,{...options,promotionAllowed:false}),/主题或锚文本次数/);
  assert.equal(await generateComment(article,{...options,promotionAllowed:true}),'这里可以提到 My Brand。');
  stubFetch('My Brand 和 My Brand。');
  await assert.rejects(generateComment(article,options),/主题或锚文本次数/);
  stubFetch('My Brand 和 {{LINK:其他词}}。');
  await assert.rejects(generateComment(article,{...options,linkMethod:'comment_body'}),/评论未带链接/);
});

test('用户要求带链接时关联判断为否也必须保留指定锚文本，未生成链接则报错',async()=>{
  const {generateComment}=await import('../extension/lib/openrouter.js');
  const requests=[];
  globalThis.fetch=async(_url,init)=>{
    requests.push(JSON.parse(init.body));
    return {ok:true,json:async()=>({choices:[{message:{content:'文章中的具体细节值得进一步讨论。另外也可看看 {{LINK:模型改词}}。'}}]})};
  };
  const article={title:'原文',text:'文章的具体摘要'};
  const options={targetUrl:'https://required-link.example/tool',configuredAnchors:['Exact Anchor'],anchorText:'Exact Anchor',
    promotionAllowed:false,requireBodyLink:true,linkMethod:'plain_text'};
  const comment=await generateComment(article,options);
  assert.ok(comment.includes(options.targetUrl));assert.ok(comment.includes('>Exact Anchor</a>'));
  const prompt=requests[0].messages[0].content;
  assert.ok(prompt.includes('主题关联较弱也不能省略'));
  assert.ok(!prompt.includes('没有自然过渡就只回应原文'));
  assert.ok(!prompt.includes('文章主题不相关或未确认：禁止提及'));
  stubFetch('只有普通评论。');
  await assert.rejects(generateComment(article,options),/评论未带链接/);
});

test('自然关联判断使用网站真实介绍，普通文本评论也能获得网站用途依据',async()=>{
  const {summarizeArticle,generateComment}=await import('../extension/lib/openrouter.js');
  const requests=[];
  globalThis.fetch=async(_url,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    const content=body.messages[0].content.includes('文章摘要助手')
      ? JSON.stringify({summary:'文章讲商务着装',language:'中文',promotionAllowed:true,promotionBridge:'忙碌工作后的放松休息'})
      : '文章的着装建议很实用。工作间隙也可用 Quiet Space 的静态影像放松一下。';
    return {ok:true,json:async()=>({choices:[{message:{content}}]})};
  };
  const cfg={targetUrl:'https://quiet.example',siteIntro:'以静态影像帮助放松',mainKeyword:'放松'};
  const article=await summarizeArticle({title:'商务着装',text:'文章正文',...cfg});
  assert.equal(article.promotionAllowed,true);assert.equal(article.promotionBridge,'忙碌工作后的放松休息');
  const comment=await generateComment({title:'商务着装',text:article.summary},{...cfg,linkMethod:'plain_text',anchorText:'Quiet Space',configuredAnchors:['Quiet Space'],promotionBridge:article.promotionBridge});
  assert.equal(comment.includes('<a'),false);assert.equal(comment.includes('Quiet Space'),true);
  assert.ok(requests[0].messages[1].content.includes(cfg.siteIntro));
  assert.ok(requests[1].messages[0].content.includes(cfg.siteIntro));
  assert.ok(requests[1].messages[0].content.includes('先回应文章'));
});

test('generateComment 评论语言跟随文章语言', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '评论内容' } }] }) };
  };
  await generateComment({ url: 'https://a.com/1', title: 't', text: '摘要' }, { articleLang: '中文' });
  assert.ok(captured.messages[0].content.includes('中文'), 'prompt 应要求用文章语言写评论');
  assert.ok(captured.messages[1].content.includes('中文'), 'user 消息应带上文章语言');
  // 未识别到语言时：仅要求与文章语言一致，不写死语种
  await generateComment({ url: 'https://a.com/1', title: 't', text: '摘要' }, {});
  assert.ok(captured.messages[0].content.includes('与文章相同的语言'));
});

test('generateComment 链接是硬性要求：无占位符重试一次，仍无则报错', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  // 两次都无占位符 → 报错（不带链接的评论无效）
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: 'This article really resonates with me.' } }] }),
  });
  await assert.rejects(
    generateComment({ url: 'https://a.com/1', title: 't', text: 's' }, { targetUrl: 'https://x.com/', mainKeyword: 'kw' }),
    /未带链接/,
  );
  // 第一次无占位符、第二次有 → 重试成功，且确实调了两次
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const content = calls === 1
      ? 'Solid breakdown, learned a lot.'
      : 'I made one with {{LINK:this free tool}} last week.';
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  const out = await generateComment({ url: 'https://a.com/1', title: 't', text: 's' }, { targetUrl: 'https://x.com/', mainKeyword: 'kw' });
  assert.equal(calls, 2);
  assert.ok(out.includes('<a href="https://x.com/\n">this free tool</a>'));
  // 第一次就带占位符 → 不重试
  calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'I used {{LINK:kw pro}} for this.' } }] }) };
  };
  await generateComment({ url: 'https://a.com/1', title: 't', text: 's' }, { targetUrl: 'https://x.com/', mainKeyword: 'kw' });
  assert.equal(calls, 1);
  // 无 targetUrl：剥掉占位符即可，不报错不重试
  calls = 0;
  const noLink = await generateComment({ url: 'https://a.com/1', title: 't', text: 's' }, {});
  assert.equal(calls, 1);
  assert.ok(!noLink.includes('{{LINK'));
});

test('translateComment 按目标语言翻译，译文为空时报错', async () => {
  const { translateComment } = await import('../extension/lib/openrouter.js');
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '  这条评论写得很好。 ' } }] }) };
  };
  const out = await translateComment('<a href="https://x.com/\n">nice tool</a> helped me a lot', 'zh');
  assert.equal(out, '这条评论写得很好。', '译文应去掉首尾空白');
  assert.ok(captured.messages[0].content.includes('中文'), '提示词应要求翻译成中文');
  assert.ok(captured.messages[0].content.includes('HTML'), '提示词应要求剥掉 HTML 标签');
  // 目标英文
  await translateComment('评论', 'en');
  assert.ok(captured.messages[0].content.includes('英文'));
  // 空译文报错（上层记 warn，不影响发布）
  stubFetch('   ');
  await assert.rejects(translateComment('评论', 'zh'), /译文为空/);
});

test('buildCommentWithLink：占位符替换、href 右引号前换行、无占位符时追加', async () => {
  const { buildCommentWithLink } = await import('../extension/lib/openrouter.js');
  // 占位符替换
  const withPh = buildCommentWithLink(
    'Love the beat layering here, reminds me of my {{LINK:sprunki mix maker}} project.',
    'https://sprunki.com/', 'sprunki',
  );
  assert.ok(withPh.includes('<a href="https://sprunki.com/\n">sprunki mix maker</a>'), 'href 右引号前应有换行且锚文本来自占位符');
  assert.ok(!withPh.includes('{{LINK'), '占位符应被替换掉');
  // 无占位符 → 追加到末尾，锚文本兜底主关键词
  const noPh = buildCommentWithLink('Solid breakdown of the sound design.', 'https://s.com/', 'sprunki game');
  assert.ok(noPh.endsWith('<a href="https://s.com/\n">sprunki game</a>'), '无占位符时应追加链接');
  // 空锚文本占位符 → 兜底关键词
  const emptyAnchor = buildCommentWithLink('a {{LINK:}} b', 'https://s.com/', 'kw');
  assert.ok(emptyAnchor.includes('>kw</a>'), '空占位符应回退主关键词');
});

test('取消 AI 正文读取：立即中止，迟到响应不再继续', async () => {
  getState().settings.openrouterKey = 'test-key';
  const controller = new AbortController();
  let bodyStarted, requestSignal;
  const started = new Promise((resolve) => { bodyStarted = resolve; });
  globalThis.fetch = async (_url, options) => {
    requestSignal = options.signal;
    return { ok: true, json: () => { bodyStarted(); return new Promise(() => {}); } };
  };
  const pending = chat('classify', [], { signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(requestSignal.aborted, true);
});

test('AI 超时覆盖正文读取，不能在响应头返回后失效', async () => {
  const settings = getState().settings, previous = settings.aiTimeoutMs;
  settings.aiTimeoutMs = 15;
  globalThis.fetch = async () => ({ ok: true, json: () => new Promise(() => {}) });
  try { await assert.rejects(chat('classify', []), /AI 请求超时/); }
  finally { settings.aiTimeoutMs = previous; }
});

test('已验证网址栏：普通评论不要求占位符，也不会重试浪费额度', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  getState().settings.openrouterKey = 'test-key';
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    assert.match(JSON.parse(init.body).messages[0].content, /独立网址栏/);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'The specific example clarified this step.' } }] }) };
  };
  const result = await generateComment({ url: 'https://blog.example', text: '文章摘要' },
    { targetUrl: 'https://target.example', linkMethod: 'website_field' });
  assert.equal(result, 'The specific example clarified this step.');
  assert.equal(calls, 1);
});

test('网址栏模式意外返回占位符时保留文字，不重复插入正文链接', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  stubFetch('I use {{LINK:writing tools}} for this. <a href="https://target.example">Example</a>');
  assert.equal(await generateComment({ url: 'https://blog.example' },
    { targetUrl: 'https://target.example', linkMethod: 'website_field' }), 'I use writing tools for this. Example');
});

test('普通文本模式即使有目标网址也不要求链接，不会重试', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    assert.match(JSON.parse(init.body).messages[0].content, /只输出普通评论文本/);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'The example explains the tradeoff clearly.' } }] }) };
  };
  assert.equal(await generateComment({ url: 'https://blog.example' },
    { targetUrl: 'https://target.example', linkMethod: 'plain_text' }), 'The example explains the tradeoff clearly.');
  assert.equal(calls, 1);
});

test('普通文本模式去掉模型意外生成的 HTML、占位符、Markdown 和裸网址', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  stubFetch('Try {{LINK:these tools}} and <a href="https://target.example">the example</a> or [a guide](https://target.example/guide). https://target.example www.target.example');
  const out = await generateComment({ url: 'https://blog.example' }, { targetUrl: 'https://target.example', linkMethod: 'plain_text' });
  assert.doesNotMatch(out, /https?:|www\.|<a|href|LINK:|\]\(/);
  assert.match(out, /these tools/);
  assert.match(out, /the example/);
});

test('带链接评论允许品牌锚文本，实际地址仍是当前项目网址', async () => {
  const { generateComment } = await import('../extension/lib/openrouter.js');
  let system;
  globalThis.fetch = async (_url, init) => {
    system = JSON.parse(init.body).messages[0].content;
    return { ok: true, json: async () => ({ choices: [{ message: {
      content: 'A short break with {{LINK:Example Game}} can fit between tasks.',
    } }] }) };
  };
  const url = 'https://game.example/play';
  const out = await generateComment({ url: 'https://blog.example/breaks', text: 'Taking short breaks between tasks.' },
    { targetUrl: url, mainKeyword: 'Example Game online game', siteIntro: 'A browser game', linkMethod: 'comment_body' });
  assert.ok(out.includes(`<a href="${url}\n">Example Game</a>`));
  assert.match(system, /可以使用网站名、品牌名、域名、主关键词或自然的描述性文字/);
  assert.match(system, /不要求出现在锚文本中/);
  assert.match(system, /必须且仅一次/);
  assert.doesNotMatch(system, /a quick browser game|a short puzzle break|不使用网站名|链接必须与文章正文有真实交集/);
});

test('配置锚文本逐字输出，模型改词也不能改变配置，裸网址作为锚文本保留', async () => {
  const {generateComment}=await import('../extension/lib/openrouter.js');
  stubFetch('That distinction helps explain the example. {{LINK:模型擅自改词}}');
  const out=await generateComment({title:'Example',text:'Details'}, {targetUrl:'https://hintanswer.com/hints',anchorText:'spelling bee hints'});
  assert.ok(out.includes('>spelling bee hints</a>')); assert.ok(!out.includes('模型擅自改词'));
  const bare=await generateComment({}, {targetUrl:'https://hintanswer.com',anchorText:'https://hintanswer.com'});
  assert.ok(bare.includes('>https://hintanswer.com</a>'));
  stubFetch('A useful distinction. {{LINK:}}');
  const empty=await generateComment({}, {targetUrl:'https://hintanswer.com',anchorText:'hintanswer'});
  assert.ok(empty.includes('>hintanswer</a>')); assert.ok(!empty.includes('{{LINK'));
});

test('配置锚文本时拒绝额外链接和多个占位符，最多重试一次', async () => {
  const {generateComment,buildCommentWithLink}=await import('../extension/lib/openrouter.js');
  for (const text of ['{{LINK:a}} {{LINK:b}}', '{{LINK:a}} <a href="https://other.example">extra</a>']) {
    stubFetch(text);
    await assert.rejects(generateComment({}, {targetUrl:'https://hintanswer.com',anchorText:'hintanswer'}),/占位符/);
  }
  const safe=buildCommentWithLink('{{LINK:other}}','https://example.com/?a=1&b=2','fallback','brand & "name"');
  assert.ok(safe.includes('>brand &amp; &quot;name&quot;</a>'));
});


test('身份生成保留已选品牌名字，忽略模型返回的随机人名，邮箱仍按原流程生成',async()=>{
  const {generateIdentity}=await import('../extension/lib/openrouter.js');
  stubFetch(JSON.stringify({name:'Random Reader',email:'reader@example.com'}));
  const identity=await generateIdentity({title:'Example',text:'Details',name:'hint answer'});
  assert.equal(identity.name,'hint answer');assert.equal(identity.email,'reader@example.com');
});
