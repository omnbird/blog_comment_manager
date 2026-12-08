/** 已有评论品牌示例：只引用采集样例，不把未发现当作网站拒绝证据。 */
import { LIMITS } from './config.js';

export function buildCommentReview(samples, result = {}, now = Date.now()) {
  const validIndexes = (values, predicate) => [...new Set(Array.isArray(values) ? values : [])]
    .filter((i) => Number.isInteger(i) && samples[i] && predicate(samples[i]));
  const authorBrands = validIndexes(result.authorBrands, (s) => !!s.name);
  const bodyBrands = validIndexes(result.bodyBrands, (s) => s.links?.length > 0);
  const cutoff = now - LIMITS.commentReviewAgeDays * 86400000;
  const oldCount = samples.filter((s) => s.name && Number.isFinite(s.publishedAt) && s.publishedAt <= cutoff).length;
  return { status: authorBrands.length ? 'brand_found' : result.checked === true && oldCount >= LIMITS.commentReviewMinSamples ? 'not_found' : 'insufficient',
    samples, authorBrands, bodyBrands, oldCount, checkedAt: now };
}

export function commentReviewAllowed(manual = {}) {
  return manual.formKind === 'profile' || manual.commentReview?.status === 'brand_found' || manual.commentReview?.accepted === true;
}

export function requireCommentReview(manual) {
  if (!commentReviewAllowed(manual)) throw Object.assign(new Error('未发现明确的品牌昵称示例，请查看已有评论检查，选择继续或跳过'), {code:'comment_review_required'});
}
