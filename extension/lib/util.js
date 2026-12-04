/**
 * 通用工具函数。
 */

export function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 自动检测证据按网址共用，保留最近一次检测结果。 */
export function resourceCommentLinkMap(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (row.commentLinks && (!map.has(row.url) || row.commentLinks.checkedAt >= map.get(row.url).checkedAt)) map.set(row.url, row.commentLinks);
  }
  return map;
}

export function parseDomainRating(value) {
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') return null;
  const rating = Number(value);
  return Number.isFinite(rating) && rating >= 0 && rating <= 100 ? rating : null;
}

/** 同一资源跨来源共享最近导入的 DR，未知值不覆盖已有值。 */
export function resourceDomainRatingMap(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const domainRating = parseDomainRating(row.domainRating);
    if (domainRating == null) continue;
    const domainRatingAt = row.domainRatingAt || 0;
    if (!map.has(row.url) || domainRatingAt >= map.get(row.url).domainRatingAt) map.set(row.url, { domainRating, domainRatingAt });
  }
  return map;
}

/** 同一网址可能归档在多个来源下；人工标注全局共用，以最近一次标注为准。 */
export function resourceAnnotationMap(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row?.url) continue;
    const previous = map.get(row.url);
    const annotation = row.annotations;
    if (annotation && (!previous?.updatedAt || annotation.updatedAt >= previous.updatedAt)) {
      map.set(row.url, { ...annotation });
    } else if (!previous) {
      map.set(row.url, { verification: 'unverified', captcha: row.status === 'captcha' ? 'yes' : 'unknown',
        moderation: 'unknown', note: '', updatedAt: 0 });
    } else if (!previous.updatedAt && row.status === 'captcha') previous.captcha = 'yes';
  }
  for (const row of rows || []) {
    const a = map.get(row?.url);
    if (!a) continue;
    a.login ||= 'unknown';
    if (a.login === 'unknown' && row.loginRequired === true) a.login = 'yes';
    if (a.captcha === 'unknown' && row.status === 'captcha') a.captcha = 'yes';
  }
  return map;
}

/** 导航尚未提交时仍可能读到旧正文，不能将它当成新资源已就绪。 */
export function isPublishPageReady(page, { previousDocumentId = '', previousUrl = '' } = {}) {
  if (!page?.ready || !/^https?:\/\//i.test(page.url || '') || page.pendingUrl || page.url !== page.tabUrl) return false;
  if (previousDocumentId) return !!page.documentId && page.documentId !== previousDocumentId;
  return !previousUrl || page.url !== previousUrl;
}

/** 停止等待已取消的步骤；迟到结果仍被接住，不再交给后续流程。 */
export function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('操作已取消', 'AbortError'));
    if (signal.aborted) { Promise.resolve(promise).catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function fmtTime(ts) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地日期时间字符串（如 2026-09-18 14:03:22），默认取当前时间 */
export function fmtDateTime(ts = Date.now()) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 等待某个 tab 完成 loaded 状态，超时返回 false */
export function waitTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; chrome.tabs.onUpdated.removeListener(listener); resolve(false); } }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete' && !done) {
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete' && !done) {
        // 已加载完成的标签（例如复用的旧 tab 导航前状态），仍等一次事件；
        // 若 800ms 内无事件则直接放行
        setTimeout(() => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(listener);
            resolve(true);
          }
        }, 800);
      }
    }).catch(() => {
      if (!done) { done = true; clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve(false); }
    });
  });
}

/** 从任意 JSON 结构里递归抽出 http(s) 绝对 URL（外链拦截的通用兜底） */
export function extractUrlsDeep(obj, { excludeHosts = [], excludeDomains = [] } = {}) {
  const found = new Set();
  const exclude = [...excludeHosts, ...excludeDomains];
  const visit = (v, depth) => {
    if (depth > 12 || v == null) return;
    if (typeof v === 'string') {
      const m = v.match(/^https?:\/\/[^\s"'<>\\]+$/i);
      if (m) {
        try {
          const u = new URL(v);
          const host = u.hostname.toLowerCase();
          if (!exclude.some((h) => hostMatches(host, h))) found.add(u.origin + u.pathname + u.search);
        } catch { /* ignore */ }
      }
      return;
    }
    if (Array.isArray(v)) { for (const it of v) visit(it, depth + 1); return; }
    if (typeof v === 'object') { for (const k of Object.keys(v)) visit(v[k], depth + 1); }
  };
  visit(obj, 0);
  return [...found];
}

/** 从 HTML 里提取评论者留下的网站链接（滚雪球种子） */
export function extractCommenterSites(html, pageHost = '') {
  const out = new Set();
  try {
    // 优先传评论者昵称链接数组；旧调用仍可传评论区 HTML 字符串作兜底
    const links = Array.isArray(html) ? html : [...String(html || '').matchAll(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>/gi)].map((m) => m[1]);
    for (const href of links) {
      try {
        const u = new URL(href);
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (/^https?:$/.test(u.protocol) && !hostMatches(host, pageHost)
          && !/wp\.login|wordpress|feed|\.xml$/i.test(host + u.pathname)
          && !/^(facebook|twitter|x|instagram|youtube|linkedin|pinterest)\.com$/i.test(host)) {
          out.add(host);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return [...out].slice(0, 50);
}

/** 资源列表 → CSV（带 BOM，Excel 友好） */
export function toCSV(resources) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['url', 'domain', 'type', 'status', 'addedAt', 'publishedAt'];
  const lines = [head.join(',')];
  for (const r of resources) {
    lines.push([r.url, r.domain, r.type, r.status, fmtDate(r.addedAt), fmtDate(r.publishedAt)].map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/** 收集数据集（Semrush 博客外链行）→ CSV（带 BOM，Excel 友好） */
export function backlinksCsv(rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['url', 'domain', 'title', 'platform', 'ascore', 'anchor', 'targetUrl', 'extLinks', 'intLinks', 'firstSeen', 'lastSeen', 'page', 'addedAt'];
  const lines = [head.join(',')];
  for (const r of rows || []) {
    lines.push([
      esc(r.url), esc(r.domain), esc(r.title), esc(r.platform),
      esc(r.ascore), esc(r.anchor), esc(r.targetUrl), esc(r.extLinks), esc(r.intLinks),
      esc(r.firstSeen), esc(r.lastSeen),
      r.page ?? '', esc(fmtDate(r.addedAt)),
    ].join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/** 上层域匹配：host 是否属于 domain（含子域） */
export function hostMatches(host, domain) {
  if (!host || !domain) return false;
  host = host.toLowerCase().replace(/^www\./, '');
  domain = domain.toLowerCase().replace(/^www\./, '');
  return host === domain || host.endsWith('.' + domain);
}

/** 两个 URL 是否同一页面：忽略大小写、协议、host 前导 www.、hash 与末尾斜杠（按 URL 查来源时容忍跳转差异） */
export function samePageUrl(a, b) {
  const norm = (u) => String(u || '').toLowerCase().split('#')[0]
    .replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/, '');
  const x = norm(a);
  return !!x && x === norm(b);
}

// ---------------- 资源清单导入（CSV / TSV / XLSX 解析后的二维数组 → analysis 记录） ----------------

/** 表头别名：不同工具导出的列名不统一，按小写去空格匹配（未知列忽略，缺失字段用默认值） */
const IMPORT_ALIASES = {
  url: ['url', 'urlfrom', '链接', '资源url', 'resourceurl', 'resource url'],
  type: ['type', '类型'],
  targetDomain: ['discoveredfrom', 'discovered from', 'targetdomain', 'target domain', 'urlto', '来源', '来源域名', '同行域名'],
  domainRating: ['domainrating', 'domain rating', 'dr'],
  status: ['status', '状态'],
  hasCaptcha: ['hascaptcha', 'has captcha', 'captcha', '验证码'],
  linkStrategy: ['linkstrategy', 'link strategy', '留链方式'],
  linkFormat: ['linkformat', 'link format', '链接格式'],
  hasUrlField: ['hasurlfield', 'has url field', 'has url', '有网址字段'],
};
const IMPORT_STATUSES = ['ready', 'captcha'];
const normHead = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** 解析 CSV / TSV：支持引号包裹、字段内换行与 "" 转义；未指定分隔符时按首个非空行自动判定 */
export function parseDelimited(text, delimiter) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  if (!delimiter) {
    const nl = src.indexOf('\n');
    const head = nl === -1 ? src : src.slice(0, nl);
    delimiter = head.split('\t').length > head.split(',').length ? '\t' : ',';
  }
  const rows = [];
  let row = [];
  let field = '';
  let inQuote = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuote) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuote = false;
      } else field += c;
    } else if (c === '"') inQuote = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v !== ''));
}

/** 取单元格的布尔语义（是/有/yes/true/1 → true） */
function truthy(v) {
  return /^(y|yes|true|1|是|有)$/i.test(String(v ?? '').trim());
}

/** “来源”列可能是 ahrefs:example.com / https://example.com/x 这类形式，统一取成域名 */
function sourceToDomain(v) {
  let s = String(v ?? '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).hostname.toLowerCase(); } catch { /* 继续按下面处理 */ }
  }
  if (s.includes(':')) s = s.slice(s.lastIndexOf(':') + 1); // 去掉 ahrefs: 这类数据源前缀
  return s.replace(/^\/\//, '').split(/[/?#]/)[0].toLowerCase().replace(/^www\./, '');
}

/**
 * 二维数组（首行表头）→ analysis 记录数组。纯函数，导入逻辑与解析分离开，便于单测。
 * 字段映射：url/type/targetDomain(来源)/status/hasCaptcha/linkStrategy/linkFormat/hasUrlField；
 * url 必须可解析为 http(s)，否则计入 skipped；文件内按 [targetDomain, url] 去重（首次出现为准）。
 * 返回 { resources, total, skipped, duplicates }。
 */
export function mapResourceRows(matrix) {
  const rows = Array.isArray(matrix) ? matrix : [];
  // 表头行：前 10 行里第一个含 url 列的行；找不到则把第 1 行当表头
  let headerIdx = -1;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const heads = (rows[i] || []).map(normHead);
    if (heads.some((h) => IMPORT_ALIASES.url.includes(h))) { headerIdx = i; break; }
  }
  if (headerIdx === -1) headerIdx = 0;
  const cols = {};
  (rows[headerIdx] || []).forEach((h, i) => {
    const n = normHead(h);
    for (const [key, aliases] of Object.entries(IMPORT_ALIASES)) {
      if (cols[key] == null && aliases.includes(n)) cols[key] = i;
    }
  });
  const cell = (r, key) => (cols[key] == null ? '' : String(r[cols[key]] ?? '').trim());

  const out = [];
  const seen = new Set();
  let skipped = 0;
  let duplicates = 0;
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const rawUrl = cell(r, 'url');
    if (!rawUrl) { skipped++; continue; }
    let u;
    try { u = new URL(rawUrl); } catch { skipped++; continue; }
    if (!/^https?:$/.test(u.protocol)) { skipped++; continue; }
    const url = u.origin + u.pathname + u.search; // 与收集阶段同口径（去 hash）
    const targetDomain = sourceToDomain(cell(r, 'targetDomain'));
    const key = `${targetDomain}\u0000${url}`;
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    const statusCell = cell(r, 'status').toLowerCase();
    const status = IMPORT_STATUSES.includes(statusCell)
      ? statusCell
      : (truthy(cell(r, 'hasCaptcha')) ? 'captcha' : 'ready');
    const typeCell = cell(r, 'type').toLowerCase();
    const type = typeCell === 'profile' || typeCell.includes('个人') || typeCell.includes('profile')
      ? 'profile' : 'blog_comment';
    const row = { url, targetDomain, status, type, reason: '导入资源清单' };
    const domainRating = parseDomainRating(cell(r, 'domainRating'));
    if (domainRating != null) row.domainRating = domainRating;
    for (const k of ['linkStrategy', 'linkFormat', 'hasUrlField']) {
      const v = cell(r, k);
      if (v) row[k] = v;
    }
    out.push(row);
  }
  return { resources: out, total: Math.max(0, rows.length - headerIdx - 1), skipped, duplicates };
}

/** Ahrefs 截获列表或普通对象数组复用清单字段映射，概览数据不能作为资源。 */
export function mapResourceJson(data) {
  if (Array.isArray(data) && data[0] === 'Ok' && data[1]?.data && !Array.isArray(data[1]?.backlinks)) throw new Error('importJsonOverview');
  const rows = Array.isArray(data) && data[0] === 'TopBacklinks' ? data[1]?.backlinks
    : Array.isArray(data) ? data : data?.backlinks;
  if (!Array.isArray(rows)) throw new Error('importJsonFormat');
  const headers = [...new Set(rows.flatMap((r) => r && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r) : []))];
  return mapResourceRows([headers, ...rows.map((r) => headers.map((key) => r?.[key] ?? ''))]);
}

// ---------------- Submit 结果判定（避免把审核/失败都当成功） ----------------

/**
 * 把页面探测到的信号映射为 published.status：
 *  ok      = 确认已发布（页面出现成功提示，或评论区已出现该评论）
 *  pending = 已提交但需审核（页面提示等待审核）
 *  failed  = 疑似被拦/未提交（错误提示，或提交后评论仍留在输入框中）
 *  unknown = 无法判定（表单还在但无明确提示；单列出来，不当成功处理）
 * obs = publisher.js probeSubmit 的返回：{ hint, hitText, commentAppeared, textareaHasComment, formPresent }
 */
export function classifySubmitResult(obs) {
  const o = obs || {};
  if (o.hint === 'failed') return { status: 'failed', reason: o.hintText || '页面提示提交失败' };
  if (o.hint === 'pending') return { status: 'pending', reason: o.hintText || '页面提示评论需审核' };
  if (o.hint === 'ok') return { status: 'ok', reason: o.hintText || '页面提示提交成功' };
  if (o.commentAppeared) return { status: 'ok', reason: '评论区已出现该评论' };
  if (o.textareaHasComment) return { status: 'failed', reason: '提交后评论仍在输入框中，疑似未提交成功' };
  if (o.formPresent) return { status: 'unknown', reason: '提交后表单仍在，未看到成功/失败提示' };
  return { status: 'unknown', reason: '提交后未探测到明确结果' };
}
