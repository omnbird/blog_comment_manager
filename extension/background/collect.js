/**
 * 收集控制器：
 * 1. 复用用户提前打开的 sem.3ue.co 共享工具页（dash.3ue.co 面板「打开」所得），直达反向链接报告页
 * 2. 直接从页面表格 DOM 抓取外链行（a[data-test-source-url]），只保留带「博客」标签的来源
 * 3. 抓完一页随机等 3-9s → 点击页面上的「下一页」按钮 → 等表格刷新 → 依次抓完全部页
 * 4. 「开始分析」单独触发：数据集逐条访问 → 分析器采集 → 规则判定（登录/表单/验证码）→ 命中入库
 * 5. 分析页的评论者链接入 IDB seeds；用户开启滚雪球时，按深度限制依次收集/分析种子域名。
 */
import { getState, save, addLog } from '../lib/storage.js';
import { PROVIDERS, ANALYZE_SELECTORS, LOGIN_HINTS, LIMITS } from '../lib/config.js';
import { idbPutAll, idbPut, idbGet, idbGetDomain, idbGetAll } from '../lib/idb.js';
import { waitTabComplete, sleep, hostMatches, extractCommenterSites } from '../lib/util.js';

/**
 * 合并跨框架的分析结果（评论表单可能在 iframe 里，如 Disqus）。
 * 规则：登录提示/表单/验证码取各框架并集；标题/正文等展示字段优先主框架；
 * frameId 返回「命中表单」的框架（后续可用于把表单定位到正确框架），无表单时为主框架。
 * frames: [{ frameId, result }]，result 为 analyzer.js 的返回值。
 */
export function mergeAnalyzeResults(frames) {
  const list = Array.isArray(frames) ? frames : [];
  const valid = list.filter((f) => f && f.result && f.result.ok);
  if (!valid.length) {
    const failed = list.find((f) => f && f.result && !f.result.ok);
    return { data: null, frameId: 0, error: (failed && failed.result.error) || '' };
  }
  const main = valid.find((f) => f.frameId === 0) || valid[0];
  const formFrame = valid.find((f) => f.result.hasForm) || valid.find((f) => f.result.hasProfileForm) || null;
  const host = formFrame || main;
  const data = {
    ...main.result,
    ...host.result,
    title: main.result.title,           // 标题/正文取主框架，iframe 里的正文不是文章正文
    text: main.result.text,
    url: main.result.url,
    loginRequired: valid.some((f) => f.result.loginRequired),
    hasForm: valid.some((f) => f.result.hasForm),
    hasProfileForm: valid.some((f) => f.result.hasProfileForm),
    hasCaptcha: valid.some((f) => f.result.hasCaptcha),
    commenterLinks: valid.flatMap((f) => f.result.commenterLinks || []).slice(0, 200),
    commentHtml: valid.map((f) => f.result.commentHtml || '').filter(Boolean).join('\n').slice(0, 60000),
  };
  return { data, frameId: formFrame ? formFrame.frameId || 0 : main.frameId || 0 };
}

/**
 * 规则判定分析结论（不经 AI）：要登录 → login；有评论表单 → blog_comment；
 * 只有带网址字段的资料表单 → profile；都没有 → no_form。命中时按验证码给 captcha。
 * 纯函数，便于单测。
 */
export function decideAnalysis(data) {
  if (!data || !data.ok) return { status: 'invalid', type: '', reason: '分析器无返回（页面可能被反爬拦截）' };
  if (data.loginRequired) return { status: 'login', type: '', reason: '页面要求登录后才能评论' };
  if (data.hasForm) {
    return {
      status: data.hasCaptcha ? 'captcha' : 'ready', type: 'blog_comment',
      reason: data.hasCaptcha ? '命中，有验证码' : '命中，可发布',
    };
  }
  if (data.hasProfileForm) {
    return {
      status: data.hasCaptcha ? 'captcha' : 'ready', type: 'profile',
      reason: data.hasCaptcha ? '命中资料页，有验证码' : '命中资料页，可在网址字段留链',
    };
  }
  return { status: 'no_form', type: '', reason: '未找到评论表单或网址字段' };
}

export class CollectController {
  constructor(notify) {
    this.notify = notify; // async (keys) => save + broadcast
    this.busy = false;    // 分析循环是否在跑（仅内存态，SW 重启后由 alarm resume）
    this.scraping = false;// 抓页循环是否在跑
    this.opening = false; // SW 恰在打开数据源页时回收，恢复阶段防重复打开
    this.providerDone = false;
    this.roundBase = null; // 本轮分析起始的累积基线（仅用于结束日志里的本轮增量）
  }

  /**
   * 统计累积基线：与空闲时 refreshCollectStatsFromIdb 完全同口径——
   * 已发现=backlinks 条数；已分析=analysis 条数；博客评论资源=analysis 中命中条数（ready/captcha，与资源库筛选一致）；
   * 队列中=backlinks 里未分析过的。运行中的计数都以此基线起算、在其上累加，不清零。
   */
  async statsBaseline(domain) {
    const links = await idbGetDomain('backlinks', domain).catch(() => []);
    const rows = await idbGetDomain('analysis', domain).catch(() => []);
    const analyzedUrls = new Set(rows.map((r) => r.url));
    return {
      links,
      rows,
      discovered: links.length,
      analyzed: rows.length,
      matched: rows.filter((r) => r.status === 'ready' || r.status === 'captcha').length,
      queued: links.filter((r) => !analyzedUrls.has(r.url)).length,
    };
  }

  /** 把四项统计对账为 IndexedDB 当前口径（读取失败则不动，保持原值） */
  async syncStatsFromIdb() {
    const base = await this.statsBaseline(this.cs.targetDomain).catch(() => null);
    if (!base) return;
    const cs = this.cs;
    cs.discovered = base.discovered;
    cs.analyzed = base.analyzed;
    cs.matched = base.matched;
    cs.queued = base.queued;
  }

  get cs() {
    return getState().collectState;
  }

  async start(domain, provider, opts = {}) {
    const cs = this.cs;
    if (cs.status !== 'idle') throw new Error('收集/分析进行中');
    domain = (domain || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase();
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error('请输入有效的目标域名');
    const previous = cs.snowball || {};
    const continued = opts.continueSnowball === true;
    const enabled = continued ? !!previous.enabled : opts.snowball === true;
    const maxDepth = continued ? previous.maxDepth : Math.min(3, Math.max(1, Number(opts.maxDepth) || 2));
    const snowball = continued
      ? { ...previous, currentDepth: opts.depth, visited: [...(previous.visited || []), domain] }
      : { enabled, maxDepth, currentDepth: 0, rootDomain: domain, visited: [domain] };
    const domainQueue = continued ? (cs.domainQueue || []) : [];
    Object.assign(cs, {
      status: 'running',
      mode: 'collect', // collect=只抓外链数据 / analyze=逐条访问+规则判定
      targetDomain: domain,
      provider: provider in PROVIDERS ? provider : 'semrush',
      phase: 'phaseOpening',
      discovered: 0, analyzed: 0, matched: 0, queued: 0,
      queue: [], seen: [], domainQueue, snowball, pendingDomain: null,
      providerTabId: continued ? cs.providerTabId : null, analyzeTabId: null,
      startedAt: Date.now(),
    });
    // 四项统计均为跨轮次累积口径：从 IndexedDB 存量基线起算（与空闲时统计刷新一致，本轮不清零）
    let base;
    try { base = await this.statsBaseline(cs.targetDomain); }
    catch (e) {
      cs.status = 'idle';
      cs.phase = 'collectFailed';
      if (cs.snowball) cs.snowball.enabled = false;
      await this.notify(['collectState']);
      throw e;
    }
    cs.seen = base.links.map((r) => r.url); // seen 据此去重，重复抓取不重复计数
    cs.discovered = base.discovered;
    cs.analyzed = base.analyzed;
    cs.matched = base.matched;
    cs.queued = base.queued;
    this.providerDone = false;
    addLog('collect', `开始收集：${PROVIDERS[cs.provider].label} / ${domain}（从页面抓取，仅保留「博客」外链${enabled ? `；滚雪球深度 ${snowball.currentDepth}/${maxDepth}` : ''}）`, 'info');
    await this.notify(['collectState', 'logs']);

    this.opening = true;
    try {
      await this.ensureProviderTab();
      if (cs.status !== 'running') {
        if (cs.status === 'stopping') await this.finish('stopCollect');
        return;
      }
      cs.phase = 'phaseCapturing';
      await this.notify(['collectState']);
    } catch (e) {
      cs.status = 'idle';
      cs.phase = 'collectFailed';
      cs.pendingDomain = null;
      if (cs.snowball) cs.snowball.enabled = false;
      addLog('collect', `启动失败：${e.message}`, 'error');
      await this.notify(['collectState', 'logs']);
      throw e;
    } finally { this.opening = false; }
    // 抓页主循环（异步，不阻塞 start 返回)
    this.scrapeAllPages().catch((e) => {
      addLog('collect', `抓取失败：${e.message}`, 'error');
      this.notify(['logs']).catch(() => {});
    });
  }

  async ensureProviderTab() {
    const cs = this.cs;
    const prov = PROVIDERS[cs.provider];
    if (prov.dashboardUrl) return this.openViaDashboard(prov);
    // 直连模式（Ahrefs 等待联调）
    if (!prov.backlinksUrlTemplate) {
      throw new Error(`「${prov.label}」的列表页 URL 模板未配置（lib/config.js 待联调项）`);
    }
    const url = prov.backlinksUrlTemplate.replace('{domain}', encodeURIComponent(cs.targetDomain));
    if (cs.providerTabId) {
      try {
        await chrome.tabs.get(cs.providerTabId);
        await chrome.tabs.update(cs.providerTabId, { url });
        await waitTabComplete(cs.providerTabId, LIMITS.navTimeoutMs);
        return cs.providerTabId;
      } catch { cs.providerTabId = null; }
    }
    const tab = await chrome.tabs.create({ url, active: false });
    cs.providerTabId = tab.id;
    await waitTabComplete(tab.id, LIMITS.navTimeoutMs);
    return tab.id;
  }

  /**
   * 面板模式：要求当前活动标签就是用户提前打开的 sem.3ue.co 工具页（dash.3ue.co「打开」所得），
   * 拿 URL 里的 __gmitm 令牌直达反向链接报告页；不是工具页则直接报错。
   */
  async openViaDashboard(prov) {
    const cs = this.cs;
    const tab = await this.findToolTab(prov);
    if (!tab) {
      throw new Error(`当前标签页不是 ${prov.label} 工具页：请先在 dash.3ue.co 点「打开」，并停留在 ${prov.toolHost} 工具页再开始收集`);
    }
    cs.providerTabId = tab.id;
    addLog('collect', `使用当前工具页标签（${prov.toolHost}）`, 'info');
    await this.notify(['logs']);
    await this.gotoBacklinksReport(prov);
    return tab.id;
  }

  /** 当前活动标签必须是工具页（排除清缓存中转页），否则视为未就绪 */
  async findToolTab(prov) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab && tab.url && tab.url.startsWith(`https://${prov.toolHost}/`)
      && !tab.url.includes(prov.toolCachePage) ? tab : null;
  }

  /** 用当前工具页 URL 里的 __gmitm 令牌直达目标域名的反向链接报告页 */
  async gotoBacklinksReport(prov) {
    const cs = this.cs;
    const tabId = cs.providerTabId;
    const tab = await chrome.tabs.get(tabId);
    let token;
    try { token = new URL(tab.url).searchParams.get('__gmitm'); } catch { /* ignore */ }
    if (!token) throw new Error('工具页 URL 缺少 __gmitm 令牌，无法构造外链报告地址');
    addLog('collect', '已取到 __gmitm 令牌，跳转反向链接报告页', 'info');
    await this.notify(['logs']);
    const url = `https://${prov.toolHost}${prov.backlinksPath}?q=${encodeURIComponent(cs.targetDomain)}`
      + `&db=${prov.db}&__gmitm=${encodeURIComponent(token)}`;
    // 直接导航到报告页；仅当目标 URL 与当前完全相同时（Chrome 不会重新加载）改用 reload，
    // 确保页面重新加载后表格重新渲染
    if ((tab.url || '') === url) {
      await chrome.tabs.reload(tabId);
    } else {
      await chrome.tabs.update(tabId, { url });
    }
    const ok = await waitTabComplete(tabId, LIMITS.navTimeoutMs);
    if (!ok) throw new Error('外链报告页加载超时');
    await sleep(LIMITS.pageSettleMs);
  }

  // ---------------- 抓页主循环（纯 DOM，从页面表格读数据 + 点「下一页」） ----------------

  async scrapeAllPages() {
    const cs = this.cs;
    this.scraping = true;
    let completed = false;
    try {
      const tabId = cs.providerTabId;
      const ready = await this.waitForRows(tabId, LIMITS.navTimeoutMs);
      if (!ready) {
        addLog('collect', '表格迟迟未渲染，停止抓取（可检查页面是否正常显示外链列表）', 'warn');
        return;
      }
      let page = 1;
      while (true) {
        if (cs.status !== 'running' || cs.mode !== 'collect') return;
        const rows = await this.scrapePageRows(tabId);
        const kept = await this.onScrapedRows(rows, page);
        addLog('collect', `第 ${page} 页：抓到 ${rows.length} 行，保留「博客」外链 ${kept} 条（累计 ${cs.discovered}）`, 'info');
        await this.notify(['collectState', 'logs']);

        const next = await this.nextBtnState(tabId);
        if (!next.found) { addLog('collect', '页面上没有「下一页」按钮，抓取完成', 'info'); completed = true; return; }
        if (next.disabled) { addLog('collect', '已是最后一页，抓取完成', 'info'); completed = true; return; }

        // 抓完一页随机等 pageDelayMin~Max 秒再翻页（收集 Tab 可配置）
        const { pageDelayMinMs, pageDelayMaxMs } = this.pageDelay();
        const delay = pageDelayMinMs + Math.random() * (pageDelayMaxMs - pageDelayMinMs);
        addLog('collect', `${(delay / 1000).toFixed(1)}s 后翻到第 ${page + 1} 页`, 'info');
        await this.notify(['logs']);
        // 长等待拆成小段轮询停止标志：停止响应延迟从最坏 delay 秒降到 ≤0.3s
        const deadline = Date.now() + delay;
        while (Date.now() < deadline) {
          if (cs.status !== 'running' || cs.mode !== 'collect') return;
          await sleep(Math.min(300, deadline - Date.now()));
        }

        const firstBefore = (rows[0] && rows[0].url) || '';
        await this.clickNext(tabId);
        const changed = await this.waitForTableChange(tabId, firstBefore, 30000);
        if (!changed) {
          addLog('collect', '点击「下一页」后表格未刷新，停止抓取', 'warn');
          return;
        }
        page += 1;
      }
    } finally {
      this.scraping = false;
      const cs2 = this.cs;
      if (cs2.status === 'stopping') {
        if (!this.busy) this.finish('stopCollect');
      } else if (cs2.status === 'running' && cs2.mode === 'collect') {
        void this.finish(completed ? 'collectDone' : 'collectFailed');
      }
    }
  }

  /**
   * 抓取当前页表格：行 = 源链接所在的 [role=row]；
   * 列 = 按「列头文字 → 索引」映射（中英文界面均可），取全字段：
   * 源URL/源页面标题/分类标签/页面AS/锚链接/目标URL/外部链接/内部链接/首次发现/上次发现
   */
  async scrapePageRows(tabId) {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // 列索引按列头文字映射（中英文界面均可）
        const heads = [...document.querySelectorAll('[role="columnheader"]')].map((h) => (h.textContent || '').trim());
        const idxOf = (re) => heads.findIndex((t) => re.test(t));
        const idx = {
          as: idxOf(/页面\s*AS|Page AS/i),
          ext: idxOf(/外部链接|External/i),
          int: idxOf(/内部链接|Internal/i),
          first: idxOf(/首次发现|First seen/i),
          last: idxOf(/上次发现|Last seen/i),
          anchor: idxOf(/锚链接|锚文本|Anchor/i),
        };
        const pick = (cells, i) => (i >= 0 && cells[i] ? (cells[i].innerText || '').trim().slice(0, 100) : '');
        const out = [];
        for (const a of document.querySelectorAll('a[data-test-source-url]')) {
          const url = a.getAttribute('data-test-source-url') || '';
          const row = a.closest('[role="row"]');
          if (!row) continue;
          const cells = [...row.querySelectorAll('[role="gridcell"]')];
          let platform = '';
          const tagEl = row.querySelector('[data-test-type="platform"]');
          if (tagEl) {
            const t = tagEl.querySelector('[data-ui-name="Tag.Text"]');
            platform = ((t ? t.textContent : tagEl.textContent) || '').trim();
          }
          const titleEl = row.querySelector('[data-test-source-title]');
          const title = ((titleEl ? titleEl.textContent : a.innerText) || '').trim().slice(0, 200);
          // 合并列「锚链接和目标 URL」
          let anchor = '';
          let targetUrl = '';
          const anchorCell = idx.anchor >= 0 ? cells[idx.anchor] : null;
          if (anchorCell) {
            const an = anchorCell.querySelector('[data-test-anchor]');
            anchor = ((an ? an.textContent : '') || '').trim().slice(0, 200);
            const tLink = anchorCell.querySelector('a[data-test-target-url]');
            if (tLink) targetUrl = tLink.getAttribute('data-test-target-url') || tLink.getAttribute('href') || '';
            if (!targetUrl) {
              const ext = anchorCell.querySelector('a[data-test-target-url-external-link]');
              if (ext) targetUrl = ext.getAttribute('href') || '';
            }
          }
          out.push({
            url,
            title,
            platform,
            ascore: pick(cells, idx.as),
            anchor,
            targetUrl,
            extLinks: pick(cells, idx.ext),
            intLinks: pick(cells, idx.int),
            firstSeen: pick(cells, idx.first),
            lastSeen: pick(cells, idx.last),
          });
        }
        return out;
      },
    });
    return (res && res.result) || [];
  }

  /** 入库：去重 + 目标站/数据源/静态资源排除 + 只保留「博客」标签行 + 页面 AS 下限筛选；唯一持久层为 IndexedDB */
  async onScrapedRows(rows, page) {
    const cs = this.cs;
    const prov = PROVIDERS[cs.provider];
    const seen = new Set(cs.seen);
    const minAs = this.minAscore();
    const idbRows = [];
    let kept = 0;
    let lowAs = 0;
    for (const r of rows || []) {
      let u;
      try { u = new URL(r.url); } catch { continue; }
      if (!/^https?:$/.test(u.protocol)) continue;
      const host = u.hostname.toLowerCase();
      if (hostMatches(host, cs.targetDomain)) continue;                // 排除目标站自身
      if (prov.excludeHosts.some((h) => hostMatches(host, h))) continue; // 排除数据源站
      if (/\.(jpg|jpeg|png|gif|webp|svg|css|js|ico|woff2?|ttf|pdf)(\?|$)/i.test(u.pathname)) continue;
      if (!/博客|blog/i.test(r.platform || '')) continue; // 表格「博客」标签（中文=博客，英文=Blog）
      // 页面 AS 下限：能解析出数值且低于阈值的丢弃（解析不到数值的不过滤，避免列缺失时全军覆没）
      const asText = String(r.ascore || '').trim();
      if (asText !== '') {
        const asNum = Number(asText.replace(/[^\d.]/g, ''));
        if (asNum < minAs) { lowAs++; continue; }
      }
      const norm = u.origin + u.pathname + u.search;
      if (seen.has(norm)) continue;
      if (cs.seen.length >= LIMITS.maxQueue) break;
      seen.add(norm);
      cs.seen.push(norm);
      const row = {
        targetDomain: cs.targetDomain,
        url: norm,
        domain: host.replace(/^www\./, ''),
        title: r.title || '',
        platform: r.platform || '',
        ascore: r.ascore || '',
        anchor: r.anchor || '',
        targetUrl: r.targetUrl || '',
        extLinks: r.extLinks || '',
        intLinks: r.intLinks || '',
        firstSeen: r.firstSeen || '',
        lastSeen: r.lastSeen || '',
        page,
        addedAt: Date.now(),
      };
      idbRows.push(row);
      kept++;
    }
    cs.discovered = cs.seen.length;
    cs.queued += kept; // 新入档的外链尚未分析，队列中同步增长（口径：backlinks − analysis）
    if (lowAs > 0) addLog('collect', `第 ${page} 页有 ${lowAs} 条页面 AS 低于 ${minAs} 被过滤`, 'info');
    // 必须等当前页 IDB 落库完成，自动进入分析时才不会漏掉最后一页
    if (idbRows.length) await idbPutAll('backlinks', idbRows);
    return kept;
  }

  /** 翻页随机间隔（毫秒），读取设置并做合法性收敛 */
  pageDelay() {
    const s = getState().settings;
    let min = Math.min(Math.max(Number(s.pageDelayMinMs) || 3000, 1000), 60000);
    let max = Math.min(Math.max(Number(s.pageDelayMaxMs) || 9000, 1000), 60000);
    if (min > max) [min, max] = [max, min];
    return { pageDelayMinMs: min, pageDelayMaxMs: max };
  }

  /** 页面 AS 下限（收集筛选），读取设置并收敛到 0-100 */
  minAscore() {
    const s = getState().settings;
    return Math.min(Math.max(Number(s.minAscore) || 0, 0), 100);
  }

  async waitForRows(tabId, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.cs.status !== 'running') return false;
      const rows = await this.scrapePageRows(tabId).catch(() => []);
      if (rows.length) return true;
      await sleep(1000);
    }
    return false;
  }

  async nextBtnState(tabId) {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const b = document.querySelector('[data-test-pagination-next-btn]');
        return b ? { found: true, disabled: !!b.disabled || /disabled/i.test(b.className) } : { found: false, disabled: false };
      },
    });
    return (res && res.result) || { found: false, disabled: false };
  }

  async clickNext(tabId) {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const b = document.querySelector('[data-test-pagination-next-btn]');
        if (b && !b.disabled) b.click();
      },
    });
  }

  async waitForTableChange(tabId, prevFirstUrl, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.cs.status !== 'running') return false;
      const rows = await this.scrapePageRows(tabId).catch(() => []);
      const first = (rows[0] && rows[0].url) || '';
      if (rows.length && first !== prevFirstUrl) return true;
      await sleep(800);
    }
    return false;
  }

  // ---------------- 评论区种子：提取 → IDB 去重 → 可选加入域名队列 ----------------

  /** 一条页面最多取 50 个评论者站点；仅在明确开启滚雪球时入自动队列。 */
  async captureSeeds(url, data, targetDomain = '', depth = 1) {
    let pageHost;
    try { pageHost = new URL(url).hostname; } catch { return 0; }
    const source = data.commenterLinks?.length ? data.commenterLinks : data.commentHtml;
    const sites = extractCommenterSites(source, pageHost)
      .filter((d) => !hostMatches(d, targetDomain) && !PROVIDERS[this.cs.provider]?.excludeHosts?.some((h) => hostMatches(d, h)));
    let added = 0;
    for (const domain of sites) {
      const old = await idbGet('seeds', domain);
      if (!old) {
        await idbPut('seeds', { domain, fromUrl: url, targetDomain, depth, seenAt: Date.now(), collectedAt: null });
        added++;
      }
      const cs = this.cs;
      const sb = cs.snowball || {};
      if (sb.enabled && !old?.collectedAt && depth <= sb.maxDepth && !sb.visited?.includes(domain)
        && !cs.domainQueue.some((r) => r.domain === domain)
        && sb.visited.length + cs.domainQueue.length < LIMITS.maxSnowballDomains) {
        cs.domainQueue.push({ domain, depth });
      }
    }
    if (added) addLog('collect', `评论区新发现 ${added} 个站长域名（当前待查 ${this.cs.domainQueue.length}）`, 'info', url);
    return added;
  }

  /** 从已导入/已分析的博客资源补挖种子，不改原分析结论；只访问未扫描过的页面。 */
  async startSeedScan() {
    const cs = this.cs;
    if (cs.status !== 'idle') throw new Error('收集/分析进行中');
    const rows = await idbGetAll('analysis');
    const seen = new Set();
    const pending = rows.filter((r) => r && r.url && (r.status === 'ready' || r.status === 'captcha')
      && r.type !== 'profile' && r.enabled !== false && !r.seedScanAt && !seen.has(r.url) && seen.add(r.url))
      .slice(0, LIMITS.maxSeedScan);
    if (!pending.length) throw new Error('没有未扫描过的博客评论资源');
    if (cs.snowball) cs.snowball.enabled = false; // 扫描只是发现，不自动开启新域名收集
    Object.assign(cs, { status: 'running', mode: 'seeds', phase: 'phaseSeedScanning',
      queue: pending.map((r) => ({ url: r.url, targetDomain: r.targetDomain })),
      analyzeTabId: null, queued: pending.length });
    addLog('collect', `开始从资源库提取种子：待扫描 ${pending.length} 页（仅提取链接，不修改分析结论）`, 'info');
    await this.notify(['collectState', 'logs']);
    void this.loop();
  }

  async scanSeedsOne(url, targetDomain) {
    const tabId = await this.ensureAnalyzeTab();
    try {
      await chrome.tabs.update(tabId, { url });
      if (!await waitTabComplete(tabId, LIMITS.navTimeoutMs)) throw new Error('页面加载超时');
      await sleep(LIMITS.pageSettleMs);
      await this.injectAnalyzer(tabId);
      const cfg = { func: (c) => window.__BCM_ANALYZE__ && window.__BCM_ANALYZE__(c),
        args: [{ selectors: ANALYZE_SELECTORS, loginHints: LOGIN_HINTS }] };
      let frames;
      try { frames = await chrome.scripting.executeScript({ ...cfg, target: { tabId, allFrames: true } }); }
      catch { frames = await chrome.scripting.executeScript({ ...cfg, target: { tabId } }); }
      const { data } = mergeAnalyzeResults(frames);
      if (!data) throw new Error('分析器无返回');
      await this.captureSeeds(url, data, targetDomain, 1);
      const old = await idbGet('analysis', [targetDomain, url]);
      if (old) await idbPut('analysis', { ...old, seedScanAt: Date.now() });
    } catch (e) {
      addLog('collect', `种子扫描失败：${e.message}`, 'warn', url);
    }
  }

  // ---------------- 分析（「开始分析」单独触发） ----------------

  /** 「开始分析」：对收集数据集里的外链逐条访问 + 规则判定（与收集相互独立、先后执行） */
  async startAnalysis({ snowballOnly = false } = {}) {
    const cs = this.cs;
    if (cs.status !== 'idle') throw new Error('收集/分析进行中');
    // 数据只以 IndexedDB 为准（按目标域名累积，跨收集轮次）；统计也从同一基线起算，本轮不清零
    const base = await this.statsBaseline(cs.targetDomain);
    if (snowballOnly && !cs.snowball?.enabled) return; // 收集→分析过渡中用户点了停止
    if (!base.links.length) throw new Error('收集数据集为空：请先「开始收集」抓取外链数据');
    // 去重：已分析过的 URL（无论结论）不再重复分析
    const analyzedUrls = new Set(base.rows.map((r) => r.url));
    const pending = base.links.filter((r) => !analyzedUrls.has(r.url));
    Object.assign(cs, {
      status: 'running',
      mode: 'analyze',
      phase: 'phaseAnalyzing',
      discovered: base.discovered,
      analyzed: base.analyzed, matched: base.matched,
      queue: pending.map((r) => r.url),
      analyzeTabId: null,
      startedAt: Date.now(),
    });
    this.roundBase = { analyzed: base.analyzed, matched: base.matched };
    cs.queued = cs.queue.length;
    addLog('collect', `开始分析：数据集共 ${base.links.length} 条，已分析过跳过 ${base.links.length - pending.length} 条，本次待分析 ${pending.length} 条`, 'info');
    await this.notify(['collectState', 'logs']);
    if (pending.length) this.loop();
    else this.finish('analysisDone');
  }

  /** 分析队列主循环 */
  async loop() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (true) {
        const cs = this.cs;
        if (cs.status !== 'running') break;
        if (!cs.queue.length) {
          if (cs.mode === 'seeds') { void this.finish('seedScanDone'); break; }
          if (cs.mode === 'analyze') { void this.finish('analysisDone'); break; }
          if (this.providerDone) { this.finish('collectDone'); break; }
          await sleep(1500); // 等待队列
          continue;
        }
        cs.phase = cs.mode === 'seeds' ? 'phaseSeedScanning' : 'phaseAnalyzing';
        const item = cs.queue.shift();
        cs.queued = cs.queue.length;
        await this.notify(['collectState']);
        try {
          if (cs.mode === 'seeds') await this.scanSeedsOne(item.url, item.targetDomain);
          else await this.analyzeOne(item);
        } catch (e) {
          addLog('collect', `分析失败：${e.message}`, 'error', cs.mode === 'seeds' ? item.url : item);
        }
        // 种子扫描的队列不是 backlinks 未分析数，不用常规 IDB 统计覆盖它
        if (cs.mode !== 'seeds') await this.syncStatsFromIdb();
        await this.notify(['collectState', 'logs']);
        if (cs.mode === 'seeds') {
          const { pageDelayMinMs, pageDelayMaxMs } = this.pageDelay();
          await sleep(pageDelayMinMs + Math.random() * (pageDelayMaxMs - pageDelayMinMs));
        } else await sleep(getState().settings.analyzeDelayMs);
      }
    } finally {
      this.busy = false;
      // 用户点了停止：当前条处理完后在这里落地为 idle
      if (this.cs.status === 'stopping') void this.finish('stopCollect');
    }
  }

  /**
   * 分析单条外链：复用同一标签页加载，规则判定（Semrush「博客」标签已保证来源类型，无需 AI）。
   * 页面长时间打不开 → 强制中断加载（导航到 about:blank），按无效资源记录原因。
   */
  async analyzeOne(url) {
    const cs = this.cs;
    const tabId = await this.ensureAnalyzeTab();
    try {
      await chrome.tabs.update(tabId, { url });
      const okNav = await waitTabComplete(tabId, LIMITS.navTimeoutMs);
      if (!okNav) {
        // 长时间打不开：强制中断加载，记为无效资源
        await chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
        await this.recordAnalysis(cs.targetDomain, url, 'invalid',
          `页面加载超时（${Math.round(LIMITS.navTimeoutMs / 1000)}s），已强制中断加载`);
        addLog('collect', '页面加载超时，已强制中断并记为无效资源', 'warn', url);
        return;
      }
      await sleep(LIMITS.pageSettleMs);
      await this.injectAnalyzer(tabId);
      const cfg = {
        func: (c) => window.__BCM_ANALYZE__ && window.__BCM_ANALYZE__(c),
        args: [{ selectors: ANALYZE_SELECTORS, loginHints: LOGIN_HINTS }],
      };
      // 评论表单可能在 iframe 里：默认全框架注入与执行，个别框架不可注入时退回主框架
      let frames;
      try {
        frames = await chrome.scripting.executeScript({ ...cfg, target: { tabId, allFrames: true } });
      } catch {
        frames = await chrome.scripting.executeScript({ ...cfg, target: { tabId } });
      }
      const { data, frameId, error } = mergeAnalyzeResults(frames);
      if (!data) throw new Error(error || '分析器无返回（页面可能被反爬拦截）');
      // 先提取评论者网址：即使页面只允许登录评论，已有评论区仍可能给出种子
      await this.captureSeeds(url, data, cs.targetDomain, (cs.snowball?.currentDepth || 0) + 1)
        .catch((e) => addLog('collect', `评论区种子落库失败：${e.message}`, 'warn', url));

      // 规则判定：要登录 → 跳过；无评论表单也无资料页网址字段 → 不入库；命中则按类型入库
      const verdict = decideAnalysis(data);
      await this.recordAnalysis(cs.targetDomain, url, verdict.status, verdict.reason,
        verdict.type ? frameId : 0, verdict.type);
      if (verdict.status === 'login') {
        addLog('collect', '页面要求登录后才能评论，跳过', 'info', url);
        return;
      }
      if (verdict.status === 'no_form') {
        addLog('collect', '未找到评论表单或网址字段，不匹配', 'info', url);
        return;
      }
      // matched 不在运行中增量累加：由 loop 每条的 syncStatsFromIdb 对账得出
      const label = verdict.type === 'profile' ? '个人主页' : '博客评论';
      addLog('collect', `命中${label}资源（评论表单=${data.hasForm ? '有' : '无'}${data.hasCaptcha ? '，验证码=有' : ''}）`, 'success', url);
    } catch (e) {
      // 任何异常：中断当前页加载，按无效资源记录原因，再抛给外层计入「已分析」
      await chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
      await this.recordAnalysis(cs.targetDomain, url, 'invalid', e.message);
      throw e;
    }
  }

  /** 注入 analyzer.js 到所有框架（评论表单可能在 iframe 里）；个别框架不可注入时退回主框架 */
  async injectAnalyzer(tabId) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/analyzer.js'] });
    } catch {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content/analyzer.js'] });
    }
  }

  /** 分析结论写入 IndexedDB（失败只告警，不影响主流程）；保留已有记录的 enabled 启停标记；frameId/type 仅在命中时记录 */
  async recordAnalysis(domain, url, status, reason, frameId = 0, type = '') {
    try {
      const old = await idbGet('analysis', [domain, url]).catch(() => null);
      await idbPut('analysis', {
        ...(old || {}), targetDomain: domain, url, status, reason, checkedAt: Date.now(),
        ...(frameId ? { frameId } : {}),
        ...(type ? { type } : {}),
      });
    } catch (e) {
      addLog('collect', `IndexedDB 分析记录写入失败：${e.message}`, 'warn', url);
    }
  }

  async ensureAnalyzeTab() {
    const cs = this.cs;
    if (cs.analyzeTabId) {
      try { await chrome.tabs.get(cs.analyzeTabId); return cs.analyzeTabId; } catch { cs.analyzeTabId = null; }
    }
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    cs.analyzeTabId = tab.id;
    return tab.id;
  }

  async stop() {
    const cs = this.cs;
    if (cs.status === 'idle') {
      if (cs.snowball?.enabled) {
        cs.snowball.enabled = false;
        cs.pendingDomain = null;
        addLog('collect', '用户停止滚雪球接续', 'info');
        await this.notify(['collectState', 'logs']);
      }
      return;
    }
    cs.status = 'stopping';
    if (cs.snowball) cs.snowball.enabled = false; // 停止后绝不再自动接续下一域名
    cs.phase = 'phaseStopping';
    addLog('collect', '用户停止收集', 'info');
    await this.notify(['collectState', 'logs']);
    // 抓页/分析循环检测到 stopping 后自行落地为 idle
    if (!this.busy && !this.scraping && !this.opening) this.finish('stopCollect');
  }

  async finish(phaseKey) {
    const cs = this.cs;
    if (cs.status === 'idle') return; // stopping 与循环 finally 可能同时请求收尾
    const auto = cs.snowball?.enabled && (phaseKey === 'collectDone' || phaseKey === 'analysisDone');
    if (phaseKey === 'collectFailed' && cs.snowball) cs.snowball.enabled = false;
    cs.status = 'idle';
    cs.phase = phaseKey || '';
    // 收尾时再对账一次四项统计，保证结束态显示与 IndexedDB 表口径一致
    await this.syncStatsFromIdb().catch(() => {});
    let round = '';
    if (this.roundBase) {
      round = `（本轮分析 ${cs.analyzed - this.roundBase.analyzed} / 命中 ${cs.matched - this.roundBase.matched}）`;
      this.roundBase = null;
    }
    const failed = phaseKey === 'collectFailed';
    const stopped = phaseKey === 'stopCollect';
    addLog('collect', `${failed ? '本轮未完成' : stopped ? '本轮已停止' : '本轮结束'}：发现 ${cs.discovered} / 分析 ${cs.analyzed} / 命中 ${cs.matched}${round}`,
      failed ? 'warn' : stopped ? 'info' : 'success');
    await this.notify(['collectState', 'logs']); // 先落盘再切下一阶段，MV3 回收时状态可追溯
    if (auto && cs.status === 'idle') await this.continueSnowball();
  }

  /** 空闲过渡态也落盘：SW 被回收后可由 alarm 补完「收集→分析→下个域名」。 */
  async continueSnowball() {
    if (this.transitioning) return;
    this.transitioning = true;
    const cs = this.cs;
    try {
      if (cs.status !== 'idle' || !cs.snowball?.enabled) return;
      if (cs.phase === 'collectDone') {
        try { await this.startAnalysis({ snowballOnly: true }); }
        catch (e) {
          cs.snowball.enabled = false;
          addLog('collect', `滚雪球中断：无法开始分析（${e.message}）`, 'warn');
          await this.notify(['collectState', 'logs']);
        }
      } else if (cs.phase === 'analysisDone') {
        const seed = await idbGet('seeds', cs.targetDomain).catch(() => null);
        if (seed && !seed.collectedAt) await idbPut('seeds', { ...seed, collectedAt: Date.now() }).catch(() => {});
        if (!cs.snowball?.enabled) return; // 等待 IDB 时用户可能已停止
        const next = cs.pendingDomain || (cs.domainQueue || []).shift();
        if (!next) {
          cs.snowball.enabled = false;
          addLog('collect', '滚雪球结束：无新域名可查', 'info');
          await this.notify(['collectState', 'logs']);
          return;
        }
        cs.pendingDomain = next;
        await this.notify(['collectState']); // 出队与当前待开域名一并落盘，重启不会漏查
        if (!cs.snowball?.enabled) return;
        try { await this.start(next.domain, cs.provider, { continueSnowball: true, depth: next.depth }); }
        catch (e) {
          cs.snowball.enabled = false;
          addLog('collect', `滚雪球中断（${next.domain}）：${e.message}，可在收集页重新发起`, 'warn');
          await this.notify(['collectState', 'logs']);
        }
      }
    } finally { this.transitioning = false; }
  }

  async resumeCollect() {
    if (this.opening || this.scraping) return;
    const cs = this.cs;
    if (cs.phase === 'phaseOpening') {
      this.opening = true;
      try {
        await this.ensureProviderTab();
        if (cs.status !== 'running') {
          if (cs.status === 'stopping') await this.finish('stopCollect');
          return;
        }
        cs.phase = 'phaseCapturing';
        await this.notify(['collectState']);
      } catch (e) {
        cs.status = 'idle';
        cs.phase = 'collectFailed';
        if (cs.snowball) cs.snowball.enabled = false;
        addLog('collect', `续跑启动失败：${e.message}`, 'error');
        await this.notify(['collectState', 'logs']);
        return;
      } finally { this.opening = false; }
    }
    if (cs.status === 'running') await this.scrapeAllPages();
    else if (cs.status === 'stopping') await this.finish('stopCollect');
  }

  /** SW 被 alarm 唤醒后续跑：分析续循环；抓页续跑；过渡态继续滚雪球 */
  resume() {
    const cs = this.cs;
    if (cs.status === 'idle' && cs.snowball?.enabled) {
      void this.continueSnowball().catch((e) => {
        addLog('collect', `滚雪球续跑失败：${e.message}`, 'error');
        this.notify(['logs']).catch(() => {});
      });
      return;
    }
    if (cs.status !== 'running') return;
    if ((cs.mode === 'analyze' || cs.mode === 'seeds') && !this.busy) this.loop();
    if (cs.mode === 'collect' && !this.scraping && !this.opening) {
      this.resumeCollect().catch((e) => {
        addLog('collect', `续跑抓取失败：${e.message}`, 'error');
        this.notify(['logs']).catch(() => {});
      });
    }
  }
}
