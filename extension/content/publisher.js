/**
 * 发布器（无 UI 页面操作脚本）：识别评论表单 → 填入 AI 评论与身份信息 → 提交。
 * 由 background 注入，通过 window.__BCM_PUB__ 调用：
 *   detect / fill / submit / probeSubmit / cleanup / markForm / locateLink。
 * 半自动模式的人工交互（步骤按钮、字段展示与复制、Submit/Skip）已全部迁移到
 * side panel 的「助手」标签页，本脚本不再向页面注入任何浮层 DOM。
 * 「AI 识别评论表单」完成后由后台调用 markForm：滚动到识别出的评论框并加蓝色高亮，
 * 让人工确认 AI 找到的是哪个表单（与红色「定位同行网站」标记互不干扰）；
 * 「定位同行网站」由面板助手页触发（locateLink）：循环跳转到页面中包含收集目标域名
 * （同行站点）的锚点并用红框标记，供人工参考已有外链，定位结果（第 n/m 个）随返回值
 * 传回面板展示。
 */
(function () {
  if (window.__BCM_PUB__) return;

  // ---------- DOM 工具 ----------

  function q(sel, root) {
    if (!sel) return null;
    try { return (root || document).querySelector(sel); } catch { return null; }
  }
  function firstOf(list, root) {
    for (const s of list || []) {
      const el = q(s, root);
      if (el) return el;
    }
    return null;
  }
  function qa(sel, root) {
    try { return [...(root || document).querySelectorAll(sel)]; } catch { return []; }
  }

  /** 兼容 React/Vue 的赋值：原生 setter + input/change 事件 */
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 裸按钮兜底：很多简易评论框/资料页用不带 type 属性的 <button>（属性选择器匹配不到），按文案识别
  const SUBMIT_HINT = /post|publish|submit|comment|reply|send|save|update|register|join|发表|提交|发布|评论|保存|更新|注册|确定|确认/i;

  let pageSelectors = {};

  function findSubmitIn(scope, submitSel, allowDisabled = false) {
    const sc = scope || document;
    const available = (el) => visible(el) && (allowDisabled || (!el.disabled && el.getAttribute('aria-disabled') !== 'true'));
    const configuredText = (el) => (pageSelectors.submitText || []).includes(
      ((el.value || '') + ' ' + (el.textContent || '')).replace(/\s+/g, ' ').trim().toLowerCase());
    const bySel = submitSel ? q(submitSel, sc) : null;
    if (available(bySel)) return bySel;
    const explicit = qa('input[type="submit"], button[type="submit"], .submit, #submit', sc).find(available);
    if (explicit) return explicit;
    const byText = qa('button, input[type="button"]', sc)
      .find((el) => available(el) && (configuredText(el) || SUBMIT_HINT.test(((el.value || '') + ' ' + (el.textContent || '')).trim())));
    if (byText) return byText;
    return qa((pageSelectors.submitAction || []).join(','), sc).find((el) => available(el)
      && (configuredText(el) || /^(publish(?: comment| reply)?|submit(?: comment| reply)?|post(?: comment| reply)?|send(?: comment| reply)?|提交(?:评论)?|发表(?:评论)?|发布(?:评论)?)$/i
        .test((el.textContent || '').replace(/\s+/g, ' ').trim()))) || null;
  }

  /** 归一化域名：支持完整 URL 或裸域名，去 www、转小写 */
  function domainOf(u) {
    if (!u) return '';
    try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); }
    catch { return String(u).replace(/^https?:\/\//i, '').split('/')[0].replace(/^www\./, '').toLowerCase(); }
  }

  let formCandidates = [];

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.visibility !== 'collapse'
      && (el.offsetParent !== null || el.getClientRects().length > 0);
  }

  function editable(el) {
    return visible(el) && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true';
  }

  function editableWebsite(selectors, root) {
    for (const selector of selectors || []) {
      const match = qa(selector, root).find(editable);
      if (match) return match;
    }
    return null;
  }

  function selectorFor(el) {
    if (el.id) {
      const selector = '#' + CSS.escape(el.id);
      if (qa(selector).length === 1) return selector;
    }
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const siblings = [...node.parentElement.children].filter((child) => child.tagName === node.tagName);
      parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
    }
    return 'html > ' + parts.join(' > ');
  }

  /** 只扫描已加载的评论正文；HTML 字样、作者入口和编辑器里的链接不算证据。 */
  function commentLinkEvidence(selectors, pageUrl, limits) {
    let site;
    try { site = new URL(pageUrl || location.href).hostname.replace(/^www\./, ''); } catch { return { found: false }; }
    const excluded = selectors.commentLinkExclude?.join(',');
    for (const body of qa((selectors.commentBody || []).join(',')).slice(0, limits.commentLinkBodyLimit)) {
      if (excluded && body.closest(excluded)) continue;
      for (const anchor of qa('a[href]', body).slice(0, limits.commentLinkAnchorLimit)) {
        if (!editable(anchor) || (excluded && anchor.closest(excluded)) || !anchor.textContent.trim()) continue;
        if (qa('img,svg', anchor).length) continue;
        const raw = anchor.getAttribute('href');
        if (!raw || raw.trim().startsWith('#')) continue;
        let url;
        try { url = new URL(raw, location.href); } catch { continue; }
        if (!['http:', 'https:'].includes(url.protocol)) continue;
        const host = url.hostname.replace(/^www\./, '');
        if (host === site || host.endsWith('.' + site) || site.endsWith('.' + host)) continue;
        return { found: true, exampleUrl: url.href };
      }
    }
    return { found: false };
  }

  /** 有限读取公开评论样例，不翻页、不展开、不操作评论入口。 */
  function commentExamples(selectors, pageUrl, limits) {
    const seen = new Set(), samples = [];
    const itemSelector = (selectors.commentItem || []).join(',');
    if (!itemSelector) return samples;
    const excluded = (selectors.commentReviewExclude || []).join(',');
    for (const body of qa((selectors.commentBody || []).join(',')).slice(0, limits.commentLinkBodyLimit)) {
      if (!visible(body) || (excluded && body.closest(excluded))) continue;
      const item = body.closest(itemSelector);
      if (!item || seen.has(item)) continue;
      seen.add(item);
      const localField = (list) => {
        for(const selector of list || []) {
          const field=qa(selector,item).find((el)=>el.closest(itemSelector)===item);
          if(field)return field;
        }
        return null;
      };
      const name = localField([...(selectors.commentName || []),...(selectors.commentNameTextOnly || [])]);
      const date = localField(selectors.commentDate);
      const authorLink = firstOf(selectors.commentAuthorWebsite,item) || (name && (name.matches('a[href]') ? name : q('a[href]', name)));
      const safeUrl = (value) => {
        try { const u = new URL(value, location.href); return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : ''; } catch { return ''; }
      };
      const links = [];
      for (const a of qa('a[href]', body).slice(0, limits.commentLinkAnchorLimit)) {
        if (!visible(a) || a.closest(itemSelector) !== item || a.closest((selectors.commentLinkExclude || []).join(',')) || qa('img,svg',a).length) continue;
        const href = safeUrl(a.getAttribute('href') || '');
        if (!href || domainOf(href) === domainOf(pageUrl || location.href)
          || domainOf(href).endsWith('.' + domainOf(pageUrl || location.href))
          || domainOf(pageUrl || location.href).endsWith('.' + domainOf(href))) continue;
        const text = (a.textContent || '').trim().slice(0, limits.commentExampleTextLimit);
        if (text) links.push({text,url:href});
        if (links.length >= limits.commentExampleLinkLimit) break;
      }
      const dateRaw = date?.getAttribute('datetime') || date?.getAttribute('content') || '';
      // 仅解析明确的 ISO 日期，页面“7 days ago”等文字只展示，不推算日期。
      const parsed = /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(dateRaw) ? Date.parse(dateRaw) : NaN;
      let nameText=name?.textContent || '';
      if(name && selectors.commentNameTextOnly?.some((selector)=>name.matches(selector))) {
        const copy=name.cloneNode(true);qa('a',copy).forEach((node)=>node.remove());nameText=copy.textContent || '';
      }
      samples.push({name:nameText.trim().slice(0,limits.commentExampleTextLimit), authorUrl:authorLink ? safeUrl(authorLink.getAttribute('href') || '') : '',
        dateText:(date?.textContent || dateRaw).trim().slice(0,limits.commentExampleTextLimit), publishedAt:Number.isFinite(parsed) ? parsed : null,
        text:(body.textContent || '').trim().slice(0,limits.commentExampleTextLimit), links});
    }
    const cutoff = Date.now() - limits.commentReviewAgeDays * 86400000;
    return samples.sort((a,b) => Number(b.publishedAt != null && b.publishedAt <= cutoff) - Number(a.publishedAt != null && a.publishedAt <= cutoff))
      .slice(0,limits.commentExampleLimit);
  }

  // ---------- detect：采集表单候选与页面信息 ----------

  /** 先定位正文，找不到再清理整页；所有来源均先剔除评论和控件。 */
  function articleContext(selectors, limits) {
    const commentOnly = /(^|\.)blogger\.com$/i.test(location.hostname) && /^\/comment\//.test(location.pathname);
    let excerpt = '';
    if (!commentOnly) {
      const excluded=(selectors.articleExclude || []).join(',');
      for (const selector of [...(selectors.articleBody || []),...(selectors.articleFallback || [])]) {
        for (const candidate of qa(selector)) {
          if (!visible(candidate) || (excluded && candidate.closest(excluded))) continue;
          const copy = candidate.cloneNode(true);
          qa(excluded, copy).forEach((node) => node.remove());
          const text = (copy.textContent || '').replace(/\s+/g, ' ').trim();
          if (text.length >= limits.articleMinTextLength) { excerpt = text.slice(0, limits.articleExcerptLimit); break; }
        }
        if (excerpt) break;
      }
    }
    const links = [...new Set((selectors.originalArticleLink || []).flatMap((selector)=>qa(selector))
      .filter((a)=>!a.closest((selectors.commentBody || []).join(',')) && !a.closest((selectors.commentLinkExclude || []).join(',')))
      .map((a)=>{try{const u=new URL(a.getAttribute('href'),location.href);return /^https?:$/.test(u.protocol) && !u.username && !u.password && !/(^|\.)blogger\.com$/i.test(u.hostname) && /\.html$/.test(u.pathname) ? u.href : '';}catch{return '';}}).filter(Boolean))];
    return {excerpt,articleVerified:!!excerpt,articleUrl:commentOnly && links.length===1 ? links[0] : ''};
  }

  async function detect(cfg) {
    const selectors = (cfg && cfg.selectors) || {};
    pageSelectors = selectors;
    try {
      const title = (document.querySelector('title')?.textContent || document.title || '').trim();
      // 辅助证据失败只降级为未知，不能使已存在的表单一起消失。
      const diagnostics = [];
      const optional = (name,read,fallback) => {
        try { return read(); } catch(e) { diagnostics.push(`${name}: ${String(e?.message || e)}`);return fallback; }
      };
      const article = optional('article',()=>articleContext(selectors,cfg?.limits || {}),{excerpt:'',articleVerified:false,articleUrl:''});

      const captchaSel = selectors.captcha || [];
      const captchaSolved=(selectors.captchaResponse || []).some((selector)=>qa(selector).some((el)=>!!el.value?.trim()));
      const hasCaptcha = captchaSel.some((s) => q(s)) && !captchaSolved;

      // 需要「登录才能评论」的判断
      let loginRequired = !!firstOf(['p.must-log-in', '.must-log-in', '.login-required']);
      if (!loginRequired) {
        const hay = (document.body?.innerText || '').toLowerCase().slice(0, 20000);
        loginRequired = ['log in to leave a comment', 'must be logged in', '请登录后发表评论'].some((h) => hay.includes(h));
      }
      // 验证与登录页只读返回，不聚焦、展开或标记表单。
      if(hasCaptcha || loginRequired)return {ok:true,url:location.href,title,...article,forms:[],hasCaptcha,loginRequired,commentLinks:{found:false},commentExamples:[]};

      // 富文本编辑器会隐藏原 textarea，只保留 contenteditable 编辑区。
      const forms = [];
      formCandidates = [];
      const seen = new Set();
      const commentSelector = (selectors.comment || []).join(',');
      const comments = qa(commentSelector).filter((el) => editable(el)
        && (el.tagName === 'TEXTAREA' || el.isContentEditable));
      const candidates = [];
      for (const target of comments) {
        if (selectors.commentExpandOnFocus?.length && target.matches(selectors.commentExpandOnFocus.join(','))
          && document.activeElement !== target) {
          target.focus({ preventScroll: true });
          await new Promise((resolve) => setTimeout(resolve, cfg?.limits?.commentExpandSettleMs || 0));
        }
        const component = selectors.commentScope?.length ? target.closest(selectors.commentScope.join(',')) : null;
        let scope = component || target.closest('form') || target.parentElement;
        while (scope && scope !== document.body && !scope.contains(findSubmitIn(scope, null, true))) scope = scope.parentElement;
        if (!scope || scope === document.body || !scope.contains(findSubmitIn(scope, null, true))) continue;
        candidates.push({ target, scope, kind: 'blog_comment' });
      }
      for (const scope of document.querySelectorAll('form')) {
        if (comments.some((el) => scope.contains(el)) || scope.querySelector('input[type="password"]')) continue;
        const target = editableWebsite(selectors.website, scope);
        if (target && scope.contains(findSubmitIn(scope, null, true))) candidates.push({ target, scope, kind: 'profile' });
      }
      for (const candidate of candidates) {
        if (seen.has(candidate.scope)) continue;
        seen.add(candidate.scope);
        const candidateId = formCandidates.push(candidate) - 1;
        forms.push({ html: candidate.scope.outerHTML.slice(0, 15000), visible: true, kind: candidate.kind, candidateId,
          commentSelector: candidate.kind === 'blog_comment' ? selectorFor(candidate.target) : '' });
      }
      forms.sort((a, b) => (b.visible ? 1 : 0) - (a.visible ? 1 : 0));

      const commentLinks = optional('commentLinks',()=>commentLinkEvidence(selectors,cfg?.pageUrl,cfg?.limits || {}),{found:false});
      const examples = optional('commentExamples',()=>commentExamples(selectors,cfg?.pageUrl,cfg?.limits || {}),[]);
      return { ok: true, url: location.href, title, ...article, forms: forms.slice(0, 3), hasCaptcha, loginRequired, commentLinks, commentExamples:examples, diagnostics };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function markCandidate(candidateId) {
    const target = formCandidates[candidateId]?.target;
    if (!editable(target)) return { ok: false, error: '评论框尚未展开或不可填写，请先在网页展开 Comment / Reply' };
    return markElement(target);
  }

  function validateForm(cfg) {
    const form = cfg.form || {}, candidate = formCandidates[cfg.candidateId];
    const target = candidate?.target;
    if (!editable(target)) return { ok: false, error: '表单已改变或不可填写，请重新检测' };
    if (pageSelectors.commentExpandOnFocus?.length && target.matches(pageSelectors.commentExpandOnFocus.join(','))) target.focus({ preventScroll: true });
    const scope = candidate.scope;
    const find = (selector) => {
      try { return q(selector, scope) || (selector && target.matches(selector) ? target : null); } catch { return null; }
    };
    // 可选身份字段以当前候选内真正可编辑的输入框为准，不依赖 AI 是否猜了选择器。
    const optionalField = (selector, defaults) => [selector, ...(defaults || [])]
      .flatMap((s) => qa(s, scope)).find((el) => el.tagName === 'INPUT'
        && ['text', 'email', 'url'].includes(el.type) && editable(el)) || null;
    const comment = find(form.comment), website = optionalField(form.url, pageSelectors.website);
    const author = optionalField(form.author, pageSelectors.author), email = optionalField(form.email, pageSelectors.email);
    const button = findSubmitIn(scope, form.submit, true);
    const profileOnly = candidate.kind === 'profile';
    if ((!profileOnly && (!editable(comment) || comment !== target))
      || (profileOnly && (!editable(website) || website !== target))
      || !button || !scope.contains(button)) return { ok: false, error: '识别出的字段或提交按钮不在当前可填写表单中' };
    const otherInputs = qa('input', scope).some((el) => editable(el)
      && !['hidden', 'submit', 'button', 'reset', 'checkbox', 'radio', 'image'].includes(el.type)
      && ![author, email, website].includes(el));
    const actualFields = { author: !!author, email: !!email, website: !!website, other: otherInputs };
    if (Object.entries(cfg.formFields || {}).some(([key, value]) => typeof value === 'boolean' && actualFields[key] !== value))
      return { ok: false, error: '表单身份字段已改变，请重新检测后再准备' };
    markElement(target);
    return { ok: true, hasWebsite: !!website, hasAuthor: !!author, hasEmail: !!email, hasOtherInputs: otherInputs, profileOnly,
      fields: { author: author ? selectorFor(author) : '', email: email ? selectorFor(email) : '', url: website ? selectorFor(website) : '' } };
  }

  // ---------- fill：填表 ----------

  let lastFill = null;

  function fill(cfg) {
    try {
      const form = cfg.form || {};
      const identity = cfg.identity || {};
      const filled = { comment: false, author: false, email: false, website: false };

      const valid = validateForm({ form, candidateId: cfg.candidateId, formFields: cfg.formFields });
      if (!valid.ok) return valid;
      const scopeHint = formCandidates[cfg.candidateId].scope;
      const scopes = [scopeHint];

      const pick = (sel) => {
        for (const sc of scopes) {
          const el = sel ? q(sel, sc) : null;
          if (el) return el;
        }
        return null;
      };

      const put = (el, value, key) => {
        if (!editable(el) || !value) return false;
        if (el.isContentEditable) {
          // 用文本节点构造内容，只保留评论里安全的链接，不执行模型返回的 HTML。
          const source = new DOMParser().parseFromString(String(value), 'text/html');
          const fragment = document.createDocumentFragment();
          const append = (node, parent) => {
            if (node.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(node.textContent)); return; }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            if (['SCRIPT', 'STYLE'].includes(node.tagName)) return;
            let container = parent;
            if (node.tagName === 'A' && /^https?:\/\//i.test(node.getAttribute('href') || '')) {
              container = document.createElement('a');
              container.href = node.getAttribute('href').trim();
              parent.append(container);
            } else if (node.tagName === 'BR') { parent.append(document.createElement('br')); return; }
            for (const child of node.childNodes) append(child, container);
          };
          for (const node of source.body.childNodes) append(node, fragment);
          el.replaceChildren(fragment);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new FocusEvent('blur'));
        } else setNativeValue(el, value);
        filled[key] = true;
        return true;
      };

      const commentEl = pick(form.comment);
      if (form.comment && !editable(commentEl)) return { ok: false, error: '评论框已隐藏或不可填写，请先展开表单再重试' };
      const websiteEl = pick(form.url || '#url');
      const profileForm = websiteEl && websiteEl.closest && websiteEl.closest('form');
      const profileOnly = valid.profileOnly;
      // 网址字段必须属于当前表单，不能在资料页误填登录/搜索等其它表单
      if (profileOnly && !form.url) return { ok: false, error: '资料页未识别到网址字段，请先识别表单' };
      put(commentEl, cfg.comment, 'comment');
      put(profileOnly ? q(form.author, profileForm) : pick(form.author), identity.name, 'author');
      put(profileOnly ? q(form.email, profileForm) : pick(form.email), identity.email, 'email');
      if (websiteEl) put(websiteEl, identity.website, 'website');
      // 「记住我」复选框
      const saveEl = pick(form.saveInfo);
      if (!profileOnly && saveEl && saveEl.type === 'checkbox' && !saveEl.checked) saveEl.click();

      // 找提交按钮备用
      const scopeEl = profileOnly ? profileForm : (scopeHint || (commentEl && commentEl.closest('form')) || document);
      const submitBtn = findSubmitIn(scopeEl, form.submit, true);

      lastFill = {
        scope: scopeEl, submitButton: submitBtn, candidateId: cfg.candidateId, form,
        submitSel: form.submit || '',
        profileUrlSel: profileOnly ? form.url : '',
        formSelector: form.formSelector || '',
        commentText: cfg.comment || '', // 提交后探测用：判断评论是否仍在输入框 / 是否已上屏
        resourceUrl: cfg.resourceUrl || null,
        mode: cfg.mode || 'semi',
        profileOnly,
        submitFound: !!submitBtn,
      };

      if ((!profileOnly && !filled.comment) || (profileOnly && !filled.website) || !submitBtn) {
        lastFill = null;
        return { ok: false, error: '未填入当前表单所需字段，或未找到提交按钮；请人工检查页面' };
      }
      return { ok: true, filled, submitFound: true, profileOnly };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // ---------- 高亮标记：红框=定位同行网站 / 蓝框=AI 识别出的表单 ----------

  let linkIdx = 0; // 「定位同行网站」循环跳转的游标
  let lastMarked = null; // 当前红框标记的链接 { el, prev }

  // 高亮标记的样式：红框 + 红底色 + 外圈光晕，三层叠加在复杂页面上也醒目
  const MARK_PROPS = ['outline', 'outlineOffset', 'backgroundColor', 'boxShadow'];
  const MARK_STYLE = {
    outline: '3px solid #ef4444',
    outlineOffset: '2px',
    backgroundColor: 'rgba(239,68,68,.20)',
    boxShadow: '0 0 0 6px rgba(239,68,68,.30), 0 0 18px rgba(239,68,68,.55)',
  };

  function unmark() {
    if (!lastMarked) return;
    for (const p of MARK_PROPS) lastMarked.el.style[p] = lastMarked.prev[p];
    lastMarked = null;
  }

  // ---------- markForm：AI 识别完成后高亮目标表单 ----------

  // 表单高亮用蓝色系，与红色「定位同行网站」标记区分
  const FORM_MARK_STYLE = {
    outline: '3px solid #4a9eff',
    outlineOffset: '2px',
    backgroundColor: 'rgba(74,158,255,.12)',
    boxShadow: '0 0 0 6px rgba(74,158,255,.25), 0 0 18px rgba(74,158,255,.5)',
  };
  let formMarked = null; // { el, prev }

  function unmarkForm() {
    if (!formMarked) return;
    for (const p of MARK_PROPS) formMarked.el.style[p] = formMarked.prev[p];
    formMarked = null;
  }

  /**
   * 滚动到目标元素并居中。懒加载图片/广告会在 smooth 滚动途中把页面继续撑高，
   * 导致停点偏上一截：滚动后再按几个时间点校正，偏出阈值就重新滚动。
   * 对已在视口内的元素 scrollIntoView 是 no-op，所以重复触发也靠校正轨重新对准。
   */
  function scrollCenter(el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    for (const delay of [400, 1000, 1800]) {
      setTimeout(() => {
        if (!el.isConnected) return;
        const r = el.getBoundingClientRect();
        const off = r.top + r.height / 2 - window.innerHeight / 2;
        if (Math.abs(off) > 48) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, delay);
    }
  }

  /** 滚动到 AI 识别出的评论框（找不到退回整个表单）并加蓝色高亮 */
  function markForm(form) {
    try {
      const f = form || {};
      const el = (f.comment && q(f.comment)) || (f.url && q(f.url)) || (f.formSelector && q(f.formSelector));
      if (!el) return { ok: false, error: '页面上未找到识别出的表单元素' };
      return markElement(el);
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function markElement(el) {
      unmarkForm();
      scrollCenter(el);
      const prev = {};
      for (const p of MARK_PROPS) prev[p] = el.style[p];
      formMarked = { el, prev };
      for (const p of MARK_PROPS) el.style[p] = FORM_MARK_STYLE[p];
      return { ok: true };
  }

  /**
   * 循环定位页面中包含收集目标域名的锚点，并用红框标记（由面板助手页触发）。
   * 只标记滚动，文案交给面板：返回 { ok:true, index, total } 或 { ok:false, reason }。
   */
  function locateLink(cfg) {
    try {
      const domain = domainOf(cfg && cfg.domain);
      if (!domain) return { ok: false, reason: 'noTarget' };
      // 有的站点会把评论区渲染成多个 Tab（如「按时间/按热门」），隐藏 Tab 里的副本要跳过：
      // display:none 的元素滚不过去也看不见红框。优先只取可见锚点，全不可见时退回全部。
      const all = qa('a[href]').filter((a) => (a.href || '').toLowerCase().includes(domain));
      const visible = all.filter((a) => a.offsetParent !== null || a.getClientRects().length > 0);
      const links = visible.length ? visible : all;
      if (!links.length) return { ok: false, reason: 'noLink' };
      const i = linkIdx % links.length;
      linkIdx = i + 1;
      const el = links[i];
      // 清除上一个高亮，标记始终只框住当前定位到的链接
      unmark();
      scrollCenter(el);
      const prev = {};
      for (const p of MARK_PROPS) prev[p] = el.style[p];
      lastMarked = { el, prev };
      for (const p of MARK_PROPS) el.style[p] = MARK_STYLE[p];
      return { ok: true, index: i + 1, total: links.length };
    } catch (e) {
      return { ok: false, reason: 'error', error: String((e && e.message) || e) };
    }
  }

  /** 撤掉定位标记与表单高亮，恢复页面原样，并清空填表记录 */
  function cleanup() {
    unmark();
    unmarkForm();
    lastFill = null;
    disarmSubmission();
  }

  /** 只监听本次已验证候选表单；人工提交不 preventDefault，不改网站事件顺序。 */
  function disarmSubmission() {
    const w = window.__BCM_SUBMISSION__;
    if (w?.dispose) w.dispose();
    delete window.__BCM_SUBMISSION__;
    return { ok: true, clickedAt: w?.clickedAt || 0, ...w?.clickInfo };
  }
  function watchSubmission(cfg) {
    disarmSubmission();
    if (!lastFill?.scope?.isConnected || !lastFill.submitButton?.isConnected)
      return { ok: false, error: '填表后网页已变化，请重新准备' };
    const valid = validateForm({ form: lastFill.form, candidateId: lastFill.candidateId });
    if (!valid.ok) return valid;
    const btn = lastFill.submitButton, scope = lastFill.scope;
    const readComment = () => {
      const field = q(lastFill?.form.comment, scope);
      return field ? (field.isContentEditable ? field.innerHTML : field.value) : '';
    };
    const anchorValid = () => {
      if (!cfg.expectedAnchor) return true;
      const template = document.createElement('template');
      template.innerHTML = readComment();
      const normalizedUrl = (value) => {
        try { const u = new URL(value.trim()); u.hash = ''; return u.href.replace(/\/$/, ''); } catch { return ''; }
      };
      const links = [...template.content.querySelectorAll('a[href]')].filter((a) => normalizedUrl(a.getAttribute('href')) === normalizedUrl(cfg.targetUrl));
      const key = (value) => value.trim().replace(/\s+/g, ' ').toLowerCase();
      return links.length === 1 && key(links[0].textContent) === key(cfg.expectedAnchor);
    };
    if (!anchorValid()) return { ok: false, error: '正文锚文本已改变，请重新准备' };
    const clicked = (event) => {
      const w = window.__BCM_SUBMISSION__;
      if (!w || w.clicked) return;
      if (!anchorValid()) {
        event.preventDefault(); event.stopImmediatePropagation();
        w.validationError = '正文锚文本已改变，请重新准备';
        void chrome.runtime.sendMessage({ type: 'pub:submissionInvalid', id: cfg.id }).catch(() => {});
        return;
      }
      w.clicked = true; w.clickedAt = Date.now(); w.lastMutation = w.clickedAt;
      const commentText = readComment();
      const baseline = window.__BCM_CHECK__?.read({...cfg.checker,commentText});
      w.clickInfo={commentText,baselineMatches:baseline?.matches.length};
      void chrome.runtime.sendMessage({ type: 'pub:submissionClicked', id: cfg.id, clickedAt: w.clickedAt, ...w.clickInfo }).catch(() => {});
    };
    const click = (e) => { if (e.target === btn || btn.contains(e.target)) clicked(e); };
    const submitted = (e) => { if (e.target === scope || scope.contains(e.target)) clicked(e); };
    scope.addEventListener('click', click, true); scope.addEventListener('submit', submitted, true);
    const observer = new MutationObserver(() => { if (window.__BCM_SUBMISSION__) window.__BCM_SUBMISSION__.lastMutation = Date.now(); });
    observer.observe(scope.parentElement || scope, { childList: true, subtree: true, characterData: true, attributes: true });
    window.__BCM_SUBMISSION__ = { id: cfg.id, clicked: false, lastMutation: 0,
      dispose: () => { scope.removeEventListener('click', click, true); scope.removeEventListener('submit', submitted, true); observer.disconnect(); } };
    return { ok: true };
  }
  function submitPrepared(cfg) {
    const w = window.__BCM_SUBMISSION__;
    if (!w || w.id !== cfg.id) return { ok: false, uncertain: true, error: '会话已改变，请核对原页，未重复点击' };
    if (w.clicked) return { ok: true, alreadyClicked: true };
    const btn = lastFill?.submitButton;
    if (!btn || !lastFill.scope.contains(btn) || !editable(btn)) return { ok: false, error: '提交入口已改变或不可点击' };
    const form = btn.form || btn.closest('form');
    if (form && !form.checkValidity()) return { ok: false, error: '网页表单校验未通过，请人工检查' };
    btn.click();
    if (w.validationError) return { ok: false, error: w.validationError };
    return { ok: true };
  }

  // ---------- submit：点击提交 ----------

  function submit() {
    try {
      if (!lastFill) return { ok: false, error: '尚未填表' };
      let btn = null;
      const scope = lastFill.profileUrlSel
        ? q(lastFill.profileUrlSel)?.closest('form') : (lastFill.formSelector ? q(lastFill.formSelector) : null);
      // 资料页绝不退化为全页面搜索按钮，防止误按注册/登录等无关表单
      btn = lastFill.profileUrlSel
        ? scope?.querySelector('button[type="submit"], input[type="submit"]')
        : findSubmitIn(scope || document, lastFill.submitSel);
      if (!btn) return { ok: false, error: '未找到提交按钮' };
      // 提交后探测要用到，先取出来（cleanup 会清空 lastFill）
      const out = { commentText: lastFill.commentText || '', submitSel: lastFill.submitSel || '',
        profileOnly: !!lastFill.profileOnly };
      btn.scrollIntoView({ block: 'center' });
      cleanup();
      btn.click();
      return { ok: true, ...out };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // ---------- probeSubmit：提交后探测结果（成功 / 待审核 / 失败 / 未知）----------

  /**
   * 提交后由 background 延迟重注入调用，读当前页面判断提交结果。
   * 只在「消息类元素 / 表单容器」里找提示文案（不扫正文，避免文章里的词误判）。
   */
  function probeSubmit(cfg) {
    try {
      const c = cfg || {};
      const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const needle = flat(c.commentText).slice(0, 60);
      const bodyText = flat(document.body ? document.body.innerText : '');
      // 资料页没有评论正文，不能拿「生成的评论文本出现在页面」当成功信号
      const commentAppeared = !c.profileOnly && needle.length >= 20 && bodyText.includes(needle);

      // 提示文案的候选范围：表单容器 + 可见的消息类元素
      const scope = [];
      const submitEl = c.submitSel ? q(c.submitSel) : null;
      const form = submitEl && submitEl.closest ? submitEl.closest('form') : null;
      if (form) scope.push(form);
      const msgSel = '[role="alert"], .notice, .message, .error, .warning, [class*="error"], [class*="notice"], [class*="message"], [id*="error"], [id*="message"]';
      for (const el of qa(msgSel)) {
        if (el.offsetParent !== null) scope.push(el);
      }
      const hints = c.hints || {};
      let hint = '';
      let hintText = '';
      outer:
      for (const el of scope) {
        const t = flat(el.innerText || el.textContent);
        if (!t || t.length > 400) continue; // 过长的是整块内容，不是一句提示
        const lower = t.toLowerCase();
        for (const cat of ['failed', 'pending', 'ok']) { // 失败优先，避免「失败」里带成功词
          const hit = (hints[cat] || []).find((p) => lower.includes(String(p).toLowerCase()));
          if (hit) { hint = cat; hintText = t.slice(0, 120); break outer; }
        }
      }

      const ta = q('#comment') || q('textarea[name="comment"]') || qa('textarea')[0];
      const textareaHasComment = !c.profileOnly
        && !!(ta && c.commentText && ta.value && ta.value.trim() === String(c.commentText).trim());
      const formPresent = !!submitEl;
      return { ok: true, url: location.href, commentAppeared, hint, hintText, textareaHasComment, formPresent };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  window.__BCM_PUB__ = { detect, markCandidate, validateForm, fill, submit, probeSubmit, cleanup, markForm, locateLink, watchSubmission, disarmSubmission, submitPrepared };
})();
