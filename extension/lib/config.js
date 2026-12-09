/**
 * 全局配置 —— 所有「待联调」的不确定项都集中在这里。
 * 联调时只需要改这个文件，不用动其他逻辑。
 */

export const DEFAULT_MODEL = 'z-ai/glm-5.3-flash';
// 模型名是各服务商自己的标识；仅在用户切换服务商时采用该服务商默认值。
export const ZHIPU_MODEL = 'glm-5.3-flash';

export const DEFAULT_SETTINGS = {
  aiProvider: 'openrouter', // 旧数据默认继续走 OpenRouter，不因升级悄悄改渠道
  openrouterKey: '',
  zhipuKey: '',
  zhipuModels: { discover: ZHIPU_MODEL, classify: ZHIPU_MODEL, formDetect: ZHIPU_MODEL, commentGen: ZHIPU_MODEL },
  models: {
    discover: DEFAULT_MODEL,   // 链接发现模型：从页面 HTML 提取候选外链
    classify: DEFAULT_MODEL,   // 链接分类模型：判断是否为可评论资源
    formDetect: DEFAULT_MODEL, // 表单识别模型：识别评论表单字段
    commentGen: DEFAULT_MODEL, // 评论生成模型：生成评论文案
  },
  identity: {
    name: '',    // 评论昵称
    email: '',   // 评论邮箱
    website: '', // 默认落地网址（助手页「当前任务」的目标地址优先）
  },
  language: 'zh',          // zh / en
  summaryLang: 'zh',       // 标题与摘要语言：zh=中文 / en=英文（助手页展示与下游 AI 步骤共用）
  analyzeDelayMs: 800,     // 分析队列每条之间的间隔
  aiDelayMs: 400,          // AI 请求最小间隔
  aiTimeoutMs: 20000,      // AI 单次请求超时（毫秒）：超时主动中止，避免请求挂死把流程卡死
  pageDelayMinMs: 3000,    // 收集翻页最小间隔（可在收集 Tab 配置）
  pageDelayMaxMs: 9000,    // 收集翻页最大间隔（实际取区间内随机值）
  minAscore: 25,           // 收集筛选：页面 AS 低于该值的行不入库（收集 Tab 可配置）
  logEnabled: true,        // 日志开关：关闭时 addLog 直接丢弃日志
  publishMode: 'manual',   // manual=人工提交后自动接续；auto=扩展点击已验证表单的提交入口
  publishLimit: 10,        // 显式开始的一轮最多确认提交数（待审核也计入）
};

export const LIMITS = {
  dailyPlanDefaultCount: 10,
  dailyPlanMaxCount: 100,
  dailyAnchorMaxLength: 200,
  backlinkAlarmMinutes: 5,
  scheduledTasksRefreshMs: 10000,
  backlinkFirstMs: 24 * 60 * 60 * 1000,
  backlinkHistoryLimit: 20,
  submissionTimeoutMs: 45000,
  submissionPollMs: 1000,
  submissionQuietMs: 3000,
  backlinkSettleMs: 10000,
  backlinkFrameHandshakeMs: 50,
  backlinkRetryMs: 12 * 60 * 60 * 1000,
  backlinkRetryLimit: 3,
  backlinkWeekMs: 7 * 24 * 60 * 60 * 1000,
  backlinkErrorRetryMs: 60 * 60 * 1000,
  backlinkLogWarning: 2000,
  backlinkRetentionMs: 90 * 24 * 60 * 60 * 1000,
  publishNavigationProbeMs: 350,
  publishReadyTimeoutMs: 60000,
  publishReadyPollMs: 350,
  publishProbeTimeoutMs: 2000,
  publishFormWaitMs: 60000,
  publishFormPollMs: 1000,
  maxQueue: 5000,        // 收集队列上限
  maxSnowballDomains: 20, // 单轮自动滚雪球最多处理的域名数（含根域名）
  maxSeedScan: 200,      // 一次「从资源库提取种子」最多扫描的页面数
  logCap: 300,           // 日志保留条数
  navTimeoutMs: 30000,   // 页面加载超时
  commentExpandSettleMs: 150, // 已知展开式编辑器聚焦后等待界面更新
  commentLinkBodyLimit: 200, // 单次仅扫描已加载的评论正文
  commentLinkAnchorLimit: 100, // 每个正文最多检查的链接数
  commentExampleLimit: 20, // 只读取已加载评论，优先较早样例
  commentExampleDisplayLimit: 6,
  commentExampleTextLimit: 300,
  commentExampleLinkLimit: 3,
  commentReviewMinSamples: 3, // 少于此数量只能判断证据不足
  commentReviewAgeDays: 7,
  formHtmlChunk: 15000,  // 送 AI 识别的表单 HTML 截断长度
  articleTextChunk: 3000,// 送 AI 的正文截断长度
  articleExcerptLimit: 5000,
  articleMinTextLength: 80,
  dailyPlanAutosaveMs: 500,
  discoverHtmlChunk: 20000,
  pageSettleMs: 1200,    // 注入前等待页面渲染时间
  submitProbeDelayMs: 3000, // Submit 后的结果探测等待（评论区异步上屏 / 提示文案渲染）
  locateTimeoutMs: 8000, // 「定位同行网站」面板直连注入超时：渲染进程假死时 executeScript 可能永不返回
  aiReasoningEffort: 'low', // 思考模型（如 GLM）的推理强度：压低避免思考 token 吃光 max_tokens 导致 content 为空
};

/**
 * 外链数据源（Semrush / Ahrefs）
 * 两种接入模式：
 *  A. 面板模式（dashboardUrl 存在时）：Semrush 经 dash.3ue.co 共享面板使用——
 *     用户提前点「打开」并停留在 sem.3ue.co 工具页标签；点「开始收集」时校验
 *     当前活动标签必须是该工具页（否则报错），拿到 __gmitm 令牌后直达反向链接报告页。
 *     抓取为纯 DOM：读表格 a[data-test-source-url] 行，只保留「博客」标签行；
 *     翻页点击 [data-test-pagination-next-btn]，每页间隔随机 3-9s（联调实测 2026-09）。
 *  B. 直连模式（backlinksUrlTemplate）：直接拼列表页 URL（Ahrefs 待联调）。
 */
export const PROVIDERS = {
  semrush: {
    label: 'Semrush',
    // ---- 面板模式 ----
    dashboardUrl: 'https://dash.3ue.co/',
    toolHost: 'sem.3ue.co',         // 「打开」后的工具页 host（gmitm 代理）
    toolCachePage: 'gmitm.clean.cache.html',
    backlinksPath: '/analytics/backlinks/backlinks/',
    db: 'us',                       // Semrush 数据库
    excludeHosts: ['semrush.com', '3ue.co'],
  },
  ahrefs: {
    label: 'Ahrefs',
    backlinksUrlTemplate: '', // 待联调：如 'https://app.ahrefs.com/site-explorer/...?...'
    apiPatterns: [],          // 待联调
    paginationSelector: '',   // 待联调
    excludeHosts: ['ahrefs.com', 'app.ahrefs.com'],
  },
};

/**
 * 页面分析（判断是否为可评论博客文章）用的选择器。
 * 给出的是 WordPress 通用默认值，联调时可按需增删。
 */
export const ANALYZE_SELECTORS = {
  commentForm: ['form.comment-form', '#commentform', 'form[action*="wp-comments-post"]', 'form[action*="comments"]'],
  commentTextarea: ['#comment', 'textarea[name="comment"]', 'form textarea'],
  // 个人主页/资料页：没有评论框，但有「网址」输入框（在表单里）——用来识别 profile 类资源
  websiteInput: ['input[name="url"]', 'input[name="website"]', 'input[name="user_url"]', 'input[name="homepage"]', 'input[type="url"]', '#url', '#website', '#user_url'],
  loginRequiredText: ['p.must-log-in', '.login-required', '#login-required'],
  commentList: ['.comment-list', '#comments ol', 'ol.comment-list', '.comments-list'],
  commentAuthorLink: ['.comment-author a', '.fn a', '.comment-meta a'],
  commentItem: ['li.comment', 'article.comment', '[id^="comment-"]', '.idc-c', '.post'],
  commentName: ['.comment-author .fn', '.comment-author', '.fn', '.idc-c-h .idc-i', '.author .name'],
  commentDate: ['time[datetime]', '[itemprop="datePublished"]', '.comment-metadata time', '.comment-date'],
  commentReviewExclude: ['.bypostauthor', '.comment-author-admin', 'form', '[contenteditable]'],
  captcha: ['.g-recaptcha', 'iframe[src*="recaptcha"]', '#captcha', '.h-captcha'],
};

/**
 * 发布填表用的兜底选择器（WordPress 通用）。
 * 实际发布时优先使用 AI 表单识别的结果，这里只做兜底。
 */
export const PUBLISH_SELECTORS = {
  articleBody: ['[itemprop="articleBody"]', '#diary .diary .text', '.diary .text', '.entry-content', '.post-content', '.post-body', 'article'],
  articleFallback: ['main', '#main', '#content', '#contents', '[role="main"]', 'body'],
  articleExclude: ['script', 'style', 'noscript', 'nav', 'header', 'footer', 'aside', '[role="navigation"]', 'form', '[contenteditable]', '#menu', '#nav', '#navigation', '#information', '#header', '#footer', '#utility', '#utilities', '#sidebar', '.menu', '.navigation', '.widget', '#trackback', '.trackback', '#comment', '#comments', '.comments', '.comment', '.comment-thread', '[itemprop="comment"]', '#comment-holder', '.comment-list', '.comment-content', '.comment-text', '.comment-body', '[id^="comment-"]', '#disqus_thread', '#idc-container', '.sidebar', '.post-footer', '[hidden]', '[aria-hidden="true"]'],
  originalArticleLink: ['.post-title a[href]', 'h3 a[href]', 'a[rel="bookmark"]'],
  commentItem: ['#comment > .comment', ...ANALYZE_SELECTORS.commentItem],
  commentName: ANALYZE_SELECTORS.commentName,
  commentDate: [...ANALYZE_SELECTORS.commentDate, '#comment > .comment > .textright', '#comment > .comment > h3'],
  commentReviewExclude: ANALYZE_SELECTORS.commentReviewExclude,
  commentNameTextOnly: ['#comment > .comment > h3'],
  commentAuthorWebsite: ['h3 a.top[href]', '.comment-author a[href]', '.fn a[href]'],
  comment: ['#comment', 'textarea[name="comment"]', 'textarea', '[contenteditable="true"]', '[contenteditable=""]', '[contenteditable="plaintext-only"]'],
  author: ['#author', 'input[name="author"]'],
  email: ['#email', 'input[name="email"]'],
  website: ['#url', '#website', '#user_url', 'input[name="url"]', 'input[name="website"]', 'input[name="user_url"]', 'input[name="homepage"]', 'input[type="url"]'],
  submit: ['#submit', 'input[type="submit"]', 'button[type="submit"]'],
  submitText: ['comentar', 'enviar comentario', 'publicar comentario'],
  commentExpandOnFocus: ['textarea[aria-label="Enter Comment"]'],
  submitAction: ['a[onclick]', 'a[href^="javascript:"]', '[role="button"]'],
  commentScope: ['#IDCommentsNewThread', '#IDCommentReplyDiv'],
  commentBody: ['#comment > .comment > .text', '.comment-content', '.comment-text', '.comment-body', '#idc-container .idc-c-t', '#disqus_thread .post-message', '.comments .comment-block .comment-content'],
  commentLinkExclude: ['.comment-author', '[rel~="author"]', '.fn', '[role="button"]', '.comment-meta', '.comment-metadata', '.reply', '.comment-reply-link', '.comment-edit-link', '.avatar', '.comment-footer', '.comment-actions', '.idc-c-h', '.idc-c-f', '.idc-c-b', '.idc-postnav', 'form', '[contenteditable]'],
  saveInfo: ['#wp-comment-cookies-consent', 'input[name="wp-comment-cookies-consent"]'],
  captcha: ['.g-recaptcha', 'iframe[src*="recaptcha"]', '#captcha', '.h-captcha'],
  captchaResponse: ['textarea[name="g-recaptcha-response"]', 'textarea[name="h-captcha-response"]', 'input[name="cf-turnstile-response"]'],
};

// 「需要登录才能评论」的提示文案关键词（小写匹配）
export const LOGIN_HINTS = ['log in to leave a comment', 'must be logged in', '请登录后发表评论', '登录后才能评论'];

/**
 * Submit 后的结果探测文案（小写子串匹配，只在消息类元素 / 表单容器里找，不扫正文）。
 * 用途：区分「真提交成功 / 进审核 / 被拦失败」，避免把审核和垃圾评论都记成已发布。
 */
export const SUBMIT_HINTS = {
  pending: ['awaiting moderation', 'awaiting approval', 'awaiting review', 'will be reviewed',
    'queued for moderation', 'profile is awaiting', 'profile awaiting', 'profile update is awaiting',
    'profile change is awaiting', '等待审核', '待审核', '审核后', '需要审核', '需等待审核',
    '个人资料待审核', '资料待审核', '资料需要审核'],
  ok: ['comment posted', 'comment submitted', 'your comment has been', 'thanks for your comment',
    'thank you for your comment', 'profile updated', 'profile saved', 'profile has been updated',
    'settings saved', 'changes saved', 'successfully updated', '评论已提交', '评论提交成功',
    '提交成功', '发表成功', '资料已更新', '资料保存成功', '个人资料已保存', '更新成功', '保存成功'],
  failed: ['akismet', 'marked as spam', 'looks like spam', 'duplicate comment', 'too quickly',
    'rate limit', 'comment could not be', 'profile could not be', 'could not update profile',
    'profile update failed', 'failed to update your profile',
    'could not save', 'update failed', '评论提交失败', '提交失败', '请填写', '必须填写',
    'you must be logged in', '资料更新失败', '保存失败'],
};

/** 回查仅读取已加载 DOM；这些选择器不参与填写或提交。 */
export const BACKLINK_SELECTORS = {
  unavailable: 'input[type="password"], #challenge-running, #challenge-form, #cf-challenge-running, .g-recaptcha, .h-captcha, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"]',
  unavailableHints: ['verify you are human', 'checking your browser', 'access denied', '403 forbidden', 'service unavailable', 'verify that you are human', '请完成安全验证', '访问被拒绝'],
  exclude: 'form, [contenteditable], [role="textbox"], template',
  messages: '[role="alert"], .notice, .message, .error, .warning, [class*="error"], [class*="notice"], [class*="message"], [id*="error"], [id*="message"], .comment-awaiting-moderation',
  commentFrames: '#comments iframe, #disqus_thread iframe, iframe[src*="disqus"], iframe[src*="intensedebate"], iframe[src*="comment"], iframe[src*="facebook.com/plugins/comments"]',
};
