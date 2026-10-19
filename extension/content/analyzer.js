/**
 * 页面分析器：采集候选博客文章页的信息，供分析阶段的规则判定（登录/评论表单/验证码/资料页网址字段）使用。
 * 由 background 注入后调用 window.__BCM_ANALYZE__(cfg)，同步返回结果对象。
 */
(function () {
  if (window.__BCM_ANALYZE__) return;

  function q(sel) {
    try { return document.querySelector(sel); } catch { return null; }
  }
  function qAny(list) {
    for (const s of list || []) {
      const el = q(s);
      if (el) return el;
    }
    return null;
  }
  function qa(sel) {
    try { return [...document.querySelectorAll(sel)]; } catch { return []; }
  }

  window.__BCM_ANALYZE__ = function analyze(cfg) {
    const selectors = (cfg && cfg.selectors) || {};
    const loginHints = (cfg && cfg.loginHints) || [];
    try {
      const title = (document.querySelector('title')?.textContent || document.title || '').trim();
      const desc = q('meta[name="description"]')?.content || '';
      const bodyClone = document.body ? document.body.cloneNode(true) : null;

      // 正文文本：优先 article，退化为 body 全文（截断交给后台）
      let text = '';
      const article = q('article') || q('main') || q('.entry-content') || q('.post-content');
      if (article) text = article.innerText || '';
      if (!text && bodyClone) {
        bodyClone.querySelectorAll('script,style,noscript,nav,header,footer').forEach((el) => el.remove());
        text = bodyClone.innerText || '';
      }

      const commentForm = qAny(selectors.commentForm);
      const textarea = qAny(selectors.commentTextarea);
      const loginEl = qAny(selectors.loginRequiredText);
      let loginRequired = !!loginEl;
      if (!loginRequired) {
        const hay = ((loginEl && loginEl.innerText) || document.body?.innerText || '').toLowerCase().slice(0, 20000);
        loginRequired = loginHints.some((h) => hay.includes(h.toLowerCase()));
      }

      const hasForm = !!(commentForm || textarea);

      // 个人主页/资料页：没有评论框，但有在表单里的「网址」输入框（填资料即可留链）
      const websiteEl = qAny(selectors.websiteInput);
      const profileForm = websiteEl && websiteEl.closest && websiteEl.closest('form');
      // 密码/登录表单不能当免注册资源；这仍只是候选，发布前必须人工确认可编辑且公开可见
      const hasProfileForm = !hasForm && !!(profileForm && websiteEl.offsetParent
        && !websiteEl.disabled && !websiteEl.readOnly
        && !profileForm.querySelector('input[type="password"]')
        && profileForm.querySelector('button[type="submit"], input[type="submit"]'));

      // 评论区 HTML（用于提取评论者网站，滚雪球种子）
      const commentList = qAny(selectors.commentList);
      const commentHtml = commentList ? commentList.innerHTML.slice(0, 60000) : '';
      // 比正文中任意超链接更可信：优先取评论者昵称/资料链接，后台再统一去重排除本站
      const authorSel = (selectors.commentAuthorLink || []).join(',');
      const commenterLinks = commentList && authorSel
        ? [...commentList.querySelectorAll(authorSel)].map((a) => a.href).filter(Boolean).slice(0, 200) : [];

      return {
        ok: true,
        url: location.href,
        title,
        description: desc,
        text: (text || '').replace(/\s+/g, ' ').slice(0, 12000),
        hasForm,
        hasProfileForm,
        loginRequired,
        hasCaptcha: !!qAny(selectors.captcha),
        commentHtml,
        commenterLinks,
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };
})();
