/** 只读回查脚本：跨框架采集链接与提交信号，不填写、不点击、不请求接口。 */
(function () {
  if (window.__BCM_CHECK__) return;
  const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const frameToken = crypto.randomUUID?.() || [...crypto.getRandomValues(new Uint32Array(4))].join('-');
  const childFrames = new WeakMap();
  window.addEventListener('message',(event)=>{
    const d=event.data;
    if (d?.type==='bcm-check-frame' && typeof d.nonce==='string' && typeof d.token==='string' && event.source)
      childFrames.set(event.source,{nonce:d.nonce,token:d.token});
  });
  async function announce(nonce, waitMs) {
    if (window.parent!==window) window.parent.postMessage({type:'bcm-check-frame',nonce,token:frameToken},'*');
    await new Promise((resolve)=>setTimeout(resolve,waitMs));
  }
  const visible = (el) => !!el?.isConnected && getComputedStyle(el).visibility !== 'hidden'
    && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;
  function read(cfg) {
    const exclude = cfg.selectors.exclude;
    const target = new URL(cfg.targetUrl);
    const key = (u) => u.host.replace(/^www\./, '') + u.pathname.replace(/\/$/, '') + u.search;
    const links = [];
    for (const a of document.querySelectorAll('a[href]')) {
      if (a.closest(exclude) || !visible(a)) continue;
      const raw = a.getAttribute('href')?.trim();
      if (!raw || raw.startsWith('#')) continue;
      try {
        const u = new URL(raw, location.href);
        if (!['http:', 'https:'].includes(u.protocol)) continue;
        if (key(u) === key(target)) links.push({ href: u.href, rel: a.getAttribute('rel') || '' });
      } catch { /* 非网址不计入 */ }
    }
    // content script 无法读取导航响应的 X-Robots-Tag；这里只报告 meta 证据。
    const robots = [...document.querySelectorAll('meta[name]')]
      .filter((m) => ['robots', 'googlebot'].includes(m.getAttribute('name').toLowerCase()))
      .flatMap((m) => (m.getAttribute('content') || '').toLowerCase().split(/[\s,]+/));
    const pageIndexable = robots.some((t) => ['noindex', 'none'].includes(t)) ? false
      : robots.some((t) => ['index', 'all'].includes(t)) ? true : 'unknown';
    const messages = [...document.querySelectorAll(cfg.selectors.messages)].filter(visible)
      .map((el) => flat(el.innerText)).filter((s) => s && s.length <= 400);
    const needle = flat(new DOMParser().parseFromString(cfg.commentText || '', 'text/html').body.textContent);
    const comments = [...document.querySelectorAll(cfg.commentBodies.join(','))]
      .filter((el) => !el.closest(exclude) && visible(el))
      .map((el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll(exclude).forEach((child) => child.remove());
        return flat(clone.textContent);
      });
    const matches = needle.length >= 20 ? comments.filter((s) => s.includes(needle)) : [];
    const watch = window.__BCM_SUBMISSION__;
    const unavailable = [...document.querySelectorAll(cfg.selectors.unavailable || 'input[type="password"]')].some(visible)
      || (cfg.selectors.unavailableHints || []).some((hint) => flat(document.body?.innerText).toLowerCase().includes(hint));
    return { ok: true, url: location.href, links, pageIndexable, messages, matches,
      unavailable,
      ready: document.readyState === 'complete', lastMutation: watch?.lastMutation || 0,
      invalid: !!document.querySelector('form :invalid'),
      frameToken, frameRefs: [...document.querySelectorAll(cfg.selectors.commentFrames)].map((f) => {
        const info=childFrames.get(f.contentWindow);
        return info?.nonce===cfg.frameNonce ? info.token : '';
      }) };
  }
  async function settled(cfg) {
    let settleTimedOut = false;
    await new Promise((resolve) => {
      let quiet;
      const done = () => { clearTimeout(quiet); clearTimeout(cap); observer.disconnect(); resolve(); };
      const change = () => { clearTimeout(quiet); quiet = setTimeout(done, cfg.quietMs); };
      const observer = new MutationObserver(change);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      const cap = setTimeout(() => { settleTimedOut = true; done(); }, cfg.maxMs); change();
    });
    return { ...read(cfg), settleTimedOut };
  }
  window.__BCM_CHECK__ = { read, settled, announce };
})();
