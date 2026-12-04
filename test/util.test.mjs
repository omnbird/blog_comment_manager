import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  truncate, hostMatches, samePageUrl, extractUrlsDeep, extractCommenterSites,
  toCSV, fmtTime, fmtDate, parseDelimited, mapResourceRows, classifySubmitResult,
} from '../extension/lib/util.js';

test('truncate 截断并加省略号', () => {
  assert.equal(truncate('abcdef', 3), 'abc…');
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('', 5), '');
  assert.equal(truncate(null, 5), '');
});

test('hostMatches 支持子域并忽略 www', () => {
  assert.equal(hostMatches('www.sprunki-game.io', 'sprunki-game.io'), true);
  assert.equal(hostMatches('a.b.sprunki-game.io', 'sprunki-game.io'), true);
  assert.equal(hostMatches('sprunki-game.io.evil.com', 'sprunki-game.io'), false);
  assert.equal(hostMatches('notrelated.com', 'sprunki-game.io'), false);
  assert.equal(hostMatches('', 'x.com'), false);
});

test('samePageUrl 容忍协议/www/末尾斜杠/hash 差异', () => {
  assert.equal(samePageUrl('https://blog.com/post/', 'http://www.blog.com/post#c1'), true);
  assert.equal(samePageUrl('https://blog.com/', 'https://blog.com'), true);
  assert.equal(samePageUrl('https://blog.com/a', 'https://blog.com/b'), false);
  assert.equal(samePageUrl('HTTPS://Blog.com/A?x=1', 'https://blog.com/a?x=1'), true);
  assert.equal(samePageUrl('', 'https://blog.com'), false);
});

test('extractUrlsDeep 递归抽取并排除指定主机', () => {
  const data = {
    list: [
      { source_url: 'https://blog.one.com/post/1', meta: { next: 'https://blog.two.com/a/b?x=1' } },
      'https://ads.ex.com/track',
      'not a url',
    ],
  };
  const urls = extractUrlsDeep(data, { excludeHosts: ['ex.com'] });
  assert.deepEqual(urls.sort(), ['https://blog.one.com/post/1', 'https://blog.two.com/a/b?x=1']);
});

test('extractUrlsDeep 排除目标域名自身', () => {
  const urls = extractUrlsDeep(['https://sprunki-game.io/home', 'https://other.com/p'], { excludeHosts: ['sprunki-game.io'] });
  assert.deepEqual(urls, ['https://other.com/p']);
});

test('extractCommenterSites 提取评论者域名并排除本站', () => {
  const html = `
    <div class="comment"><a href="https://www.foodblog.com/hi">小明</a></div>
    <div class="comment"><a href="https://self.post/me">本站</a></div>
    <a href="/relative/path">站内链接</a>`;
  const sites = extractCommenterSites(html, 'self.post');
  assert.deepEqual(sites, ['foodblog.com']);
});

test('extractCommenterSites：昵称链接数组去重、排除本站子域名/社交平台/非网页协议', () => {
  assert.deepEqual(extractCommenterSites([
    'https://www.mysite.org/about', 'https://mysite.org/second', 'https://sub.self.post/profile',
    'https://facebook.com/u', 'mailto:hi@x.org', 'https://wordpress.com/u', 'https://other.net/feed',
  ], 'self.post'), ['mysite.org']);
});

test('toCSV 带 BOM、表头与引号转义', () => {
  const csv = toCSV([
    { url: 'https://a.com/x"1",2', domain: 'a.com', type: 'blog_comment', status: 'ready', addedAt: 1700000000000, publishedAt: 0 },
  ]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('url,domain,type,status,addedAt,publishedAt'));
  assert.ok(csv.includes('"https://a.com/x""1"",2"'));
  assert.ok(csv.includes('blog_comment'));
});

test('时间格式化输出固定位数', () => {
  assert.match(fmtTime(Date.now()), /^\d{2}:\d{2}:\d{2}$/);
  assert.match(fmtDate(1700000000000), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(fmtDate(0), '');
});

test('backlinksCsv：表头/BOM/字段转义', async () => {
  const { backlinksCsv } = await import('../extension/lib/util.js');
  const csv = backlinksCsv([
    { url: 'https://a.com/x', domain: 'a.com', title: '他说"你好"', platform: '博客', ascore: '88', anchor: 'click here', targetUrl: 'https://t.com/', extLinks: '3', intLinks: '12', firstSeen: '2025-01-02', lastSeen: '2026-09-01', page: 1, addedAt: 0 },
    { url: 'https://b.com/', domain: 'b.com', title: '', platform: '', ascore: '', anchor: '', targetUrl: '', extLinks: '', intLinks: '', firstSeen: '', lastSeen: '', page: 2, addedAt: 0 },
  ]);
  assert.ok(csv.startsWith('\uFEFF'), '应带 BOM');
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines[0], 'url,domain,title,platform,ascore,anchor,targetUrl,extLinks,intLinks,firstSeen,lastSeen,page,addedAt');
  assert.ok(lines[1].includes('"他说""你好"""'), '引号应转义为两个引号');
  assert.ok(lines[1].includes('"博客"'), 'platform 文本应保留');
  assert.ok(lines[1].includes('"2025-01-02"') && lines[1].includes('"click here"'), '日期与锚文本应保留');
  assert.equal(backlinksCsv([]).split('\r\n').length, 1, '空数据只有表头');
});

// ---------------- 资源清单导入（P1-4）：解析与列映射 ----------------

test('parseDelimited：逗号 CSV、引号内逗号/换行、"" 转义、BOM', () => {
  const csv = '\uFEFFurl,title\r\nhttps://a.com/x,"他说""你好""，然后换行\n第二行"\r\nhttps://b.com/,\'s;';
  const rows = parseDelimited(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], ['url', 'title']);
  assert.equal(rows[1][0], 'https://a.com/x');
  assert.ok(rows[1][1].includes('"你好"'), '引号应解码为单个');
  assert.ok(rows[1][1].includes('\n'), '引号内换行不应拆行');
  assert.equal(rows[2][1], "'s;");
});

test('parseDelimited：TSV 自动识别分隔符', () => {
  const rows = parseDelimited('url\ttype\nhttps://a.com/x\tprofile');
  assert.deepEqual(rows, [['url', 'type'], ['https://a.com/x', 'profile']]);
});

test('mapResourceRows：列名映射、ahrefs 前缀剥离、验证码类型、hash 去除', () => {
  const matrix = [
    ['Type', 'URL', 'Discovered From', 'Has Captcha', 'Link Format'],
    ['profile', 'https://www.a.com/p?x=1#frag', 'ahrefs:sprunki-game.io', 'No', 'html'],
    ['blog_comment', 'https://b.com/post', 'ahrefs:https://www.other.com/x', 'Yes', 'unknown'],
  ];
  const r = mapResourceRows(matrix);
  assert.equal(r.resources.length, 2);
  assert.equal(r.skipped, 0);
  assert.deepEqual(r.resources[0], {
    url: 'https://www.a.com/p?x=1', targetDomain: 'sprunki-game.io', status: 'ready',
    type: 'profile', reason: '导入资源清单', linkFormat: 'html',
  });
  assert.equal(r.resources[1].targetDomain, 'other.com');
  assert.equal(r.resources[1].status, 'captcha');
  assert.equal(r.resources[1].type, 'blog_comment');
});

test('mapResourceRows：非 http(s)/无法解析的 URL 计入 skipped，文件内重复计入 duplicates', () => {
  const matrix = [
    ['url', 'discovered from'],
    ['ftp://a.com/x', 's.com'],
    ['not a url', 's.com'],
    ['https://a.com/x', 's.com'],
    ['https://a.com/x', 's.com'], // 同行域名+URL 重复
  ];
  const r = mapResourceRows(matrix);
  assert.equal(r.resources.length, 1);
  assert.equal(r.skipped, 2);
  assert.equal(r.duplicates, 1);
});

test('mapResourceRows：无表头 / 空输入不报错', () => {
  assert.deepEqual(mapResourceRows([]).resources, []);
  assert.deepEqual(mapResourceRows(null).resources, []);
  // 没有可识别表头时按第 1 行当表头，只认 url 列
  const r = mapResourceRows([['URL'], ['https://a.com/x']]);
  assert.equal(r.resources.length, 1);
  assert.equal(r.resources[0].targetDomain, '');
});

// ---------------- Submit 结果判定：不把审核/失败当成功 ----------------

test('classifySubmitResult：提示优先于其它信号（失败 > 审核 > 成功）', () => {
  assert.equal(classifySubmitResult({ hint: 'failed' }).status, 'failed');
  assert.equal(classifySubmitResult({ hint: 'pending' }).status, 'pending');
  assert.equal(classifySubmitResult({ hint: 'ok' }).status, 'ok');
  // 即使评论区看似出现了内容，「失败」提示仍优先（防误判）
  assert.equal(classifySubmitResult({ hint: 'failed', commentAppeared: true }).status, 'failed');
});

test('classifySubmitResult：无提示时用页面信号推断', () => {
  assert.equal(classifySubmitResult({ commentAppeared: true }).status, 'ok');
  assert.equal(classifySubmitResult({ textareaHasComment: true, formPresent: true }).status, 'failed');
  assert.equal(classifySubmitResult({ formPresent: true }).status, 'unknown');
  assert.equal(classifySubmitResult({}).status, 'unknown');
  assert.equal(classifySubmitResult(null).status, 'unknown');
});

test('classifySubmitResult：带原因文案', () => {
  const r = classifySubmitResult({ hint: 'pending', hintText: 'Your comment is awaiting moderation' });
  assert.equal(r.status, 'pending');
  assert.equal(r.reason, 'Your comment is awaiting moderation');
});

test('发布就绪：上一页正文和待提交导航不能作为下一条资源', async () => {
  const { isPublishPageReady } = await import('../extension/lib/util.js');
  const old = { ready: true, url: 'https://old.example/recipe', tabUrl: 'https://old.example/recipe', documentId: 'old' };
  assert.equal(isPublishPageReady(old, { previousDocumentId: 'old' }), false);
  assert.equal(isPublishPageReady(old, { previousUrl: old.url }), false);
  assert.equal(isPublishPageReady({ ...old, pendingUrl: 'https://new.example/profile' }), false);
  assert.equal(isPublishPageReady({ ...old, tabUrl: 'https://new.example/profile' }), false);
});

test('发布就绪：允许新文档的正常重定向，不依赖整个页面 complete', async () => {
  const { isPublishPageReady } = await import('../extension/lib/util.js');
  const final = { ready: true, loading: true, url: 'https://canonical.example/post',
    tabUrl: 'https://canonical.example/post', documentId: 'new' };
  assert.equal(isPublishPageReady(final, { previousDocumentId: 'old' }), true);
  assert.equal(isPublishPageReady({ ...final, documentId: '' }, { previousUrl: 'https://old.example/recipe' }), true);
  assert.equal(isPublishPageReady({ ...final, documentId: '' }, { previousDocumentId: 'old' }), false);
});

test('评论外链证据按资源网址共享，使用最近一次检测结果', async () => {
  const { resourceCommentLinkMap } = await import('../extension/lib/util.js');
  const map = resourceCommentLinkMap([
    { url: 'https://blog.example', commentLinks: { found: true, checkedAt: 1 } },
    { url: 'https://blog.example', commentLinks: { found: false, checkedAt: 2 } },
    { url: 'https://old.example' },
  ]);
  assert.equal(map.get('https://blog.example').found, false);
  assert.equal(map.has('https://old.example'), false);
});

test('人工标签优先，尚未确认的要求补充网页检测信号，不把备注自动转成登录标签', async () => {
  const { resourceAnnotationMap } = await import('../extension/lib/util.js');
  const map = resourceAnnotationMap([
    { url: 'https://auto.example', loginRequired: true, status: 'captcha', annotations: {
      verification: 'unverified', login: 'unknown', captcha: 'unknown', moderation: 'unknown', note: '', updatedAt: 1,
    } },
    { url: 'https://manual.example', loginRequired: true, status: 'captcha', annotations: {
      verification: 'verified', login: 'no', captcha: 'no', moderation: 'no', note: '人工确认', updatedAt: 2,
    } },
    { url: 'https://note.example', annotations: { note: '需登录，帐号待确认', verification: 'verified', updatedAt: 3 } },
  ]);
  assert.equal(map.get('https://auto.example').login, 'yes');
  assert.equal(map.get('https://auto.example').captcha, 'yes');
  assert.equal(map.get('https://auto.example').verification, 'unverified');
  assert.equal(map.get('https://manual.example').login, 'no');
  assert.equal(map.get('https://manual.example').captcha, 'no');
  assert.equal(map.get('https://note.example').login, 'unknown');
  assert.equal(map.get('https://note.example').note, '需登录，帐号待确认');
});

test('JSON 导入 Ahrefs 截获列表，使用来源页 URL、目标域名和 DR', async () => {
  const { mapResourceJson } = await import('../extension/lib/util.js');
  const parsed = mapResourceJson(['TopBacklinks', { backlinks: [
    { urlFrom: 'https://source.example/post#comment', urlTo: 'https://peer.example/', domainRating: 45 },
    { urlFrom: 'https://zero.example/post', urlTo: 'https://peer.example/', domainRating: 0 },
    { urlFrom: 'javascript:alert(1)', domainRating: 90 },
    { urlFrom: 'https://source.example/post', urlTo: 'https://peer.example/', domainRating: 60 },
  ] }]);
  assert.equal(parsed.resources.length, 2);
  assert.equal(parsed.resources[0].url, 'https://source.example/post');
  assert.equal(parsed.resources[0].targetDomain, 'peer.example');
  assert.equal(parsed.resources[0].domainRating, 45);
  assert.equal(parsed.resources[1].domainRating, 0);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.duplicates, 1);
});

test('JSON 普通清单与 CSV 支持 DR，空值和非法 DR 不作零分', async () => {
  const { mapResourceJson, parseDomainRating } = await import('../extension/lib/util.js');
  const parsed = mapResourceJson([{ URL: 'https://a.example', DR: '2.2' }, { URL: 'https://b.example' }]);
  assert.equal(parsed.resources[0].domainRating, 2.2);
  assert.equal(parsed.resources[1].domainRating, undefined);
  assert.equal(mapResourceRows([['URL', 'DR'], ['https://a.example', '0']]).resources[0].domainRating, 0);
  for (const value of [null, undefined, '', ' ', false, [], {}, 'unknown', -1, 101, Infinity]) assert.equal(parseDomainRating(value), null);
});

test('JSON 概览与非清单对象提示错误，空列表允许由界面提示', async () => {
  const { mapResourceJson } = await import('../extension/lib/util.js');
  assert.throws(() => mapResourceJson(['Ok', { data: { domainRating: 2.2, backlinks: 245 } }]), /importJsonOverview/);
  assert.throws(() => mapResourceJson({ foo: 'bar' }), /importJsonFormat/);
  assert.equal(mapResourceJson({ backlinks: [] }).resources.length, 0);
});
