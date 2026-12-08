/** 文章输入的来源标记和缓存失效；评论页文字不能作为文章兜底。 */
export function articleFields(previous, data) {
  const articleVerified = data.articleVerified === true && !!data.excerpt?.trim();
  const changed = previous.articleVerified !== true || previous.excerpt !== data.excerpt || (previous.articleUrl || '') !== (data.articleUrl || '');
  return {title:data.title || previous.title,excerpt:articleVerified ? data.excerpt : '',articleVerified,articleUrl:data.articleUrl || '',
    ...(!articleVerified || changed ? {summary:null,sumTitle:null,artLang:'',promotionAllowed:false,comment:null,translation:'',anchorText:''} : {})};
}

export function requireArticleContext(manual) {
  if (manual.formKind !== 'profile' && (manual.articleVerified !== true || !manual.excerpt?.trim()))
    throw Object.assign(new Error('未读取到原文章正文，已停止生成。请打开原文并保持标签页，再回到评论页重试；不能用评论区代替文章。'),{code:'article_unavailable'});
}
