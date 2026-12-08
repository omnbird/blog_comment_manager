/** 文章输入的来源标记和缓存失效；评论页文字不能作为文章兜底。 */
export function commentPromotionContext(cfg) {
  return JSON.stringify([2,cfg.targetUrl || '',cfg.siteIntro || '',cfg.mainKeyword || '']);
}

export function articleFields(previous, data) {
  const articleVerified = data.articleVerified === true && !!data.excerpt?.trim();
  const changed = previous.articleVerified !== true || previous.excerpt !== data.excerpt || (previous.articleUrl || '') !== (data.articleUrl || '');
  return {title:data.title || previous.title,excerpt:articleVerified ? data.excerpt : '',articleVerified,articleUrl:data.articleUrl || '',
    ...(!articleVerified || changed ? {summary:null,sumTitle:null,artLang:'',promotionAllowed:false,comment:null,translation:'',anchorText:''} : {})};
}

export function requireArticleContext(manual) {
  if (manual.formKind !== 'profile' && (manual.articleVerified !== true || !manual.excerpt?.trim()))
    throw Object.assign(new Error('未读取到原文章正文，不能由 AI 生成评论。可先填写身份信息，再自行填写评论；也可打开原文后重试。'),{code:'article_unavailable'});
}
