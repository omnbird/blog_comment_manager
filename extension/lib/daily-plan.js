/** 每日发布计划：按项目和本地日期保存目标页数量，完成数始终从提交历史计算。 */
import { projectId, belongsToProject } from './projects.js';
import { LIMITS } from './config.js';
import { idbGet, idbGetAll } from './idb.js';

export function localDay(at = Date.now()) {
  const d = new Date(at), pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 旧记录没有 projectId 时仍归属于原目标网址，不能按域名吞并其他旧项目。 */
export { recordProjectId, belongsToProject } from './projects.js';

export function normalizeDailyTargets(rows, homeUrl) {
  const home = projectId(homeUrl), seen = new Set();
  if (!home || !Array.isArray(rows) || !rows.length) throw new Error('请至少设置一个目标页面');
  const targets = rows.map((row) => {
    const targetUrl = projectId(row.targetUrl), count = Number(row.count);
    if (!targetUrl || new URL(targetUrl).hostname.replace(/^www\./, '') !== new URL(home).hostname.replace(/^www\./, ''))
      throw new Error('内页必须是当前项目网站的有效 http(s) 地址');
    if (seen.has(targetUrl)) throw new Error('同一天不能重复设置同一个目标地址');
    if (!Number.isInteger(count) || count < 0 || count > LIMITS.dailyPlanMaxCount)
      throw new Error(`每个目标页的条数必须是 0–${LIMITS.dailyPlanMaxCount} 的整数`);
    seen.add(targetUrl);
    const anchors = normalizeAnchors(row.anchors), brandAnchors = normalizeAnchors(row.brandAnchors);
    const brandPercent = Number(row.brandPercent || 0);
    if (!Number.isInteger(brandPercent) || brandPercent < 0 || brandPercent > 100)
      throw new Error('品牌词最低占比必须是 0–100 的整数');
    const all = normalizeAnchors([...anchors, ...brandAnchors]);
    if (brandPercent && !brandAnchors.length) throw new Error('设置品牌词占比时，请填写品牌锚文本');
    if (all.length && count > all.length * LIMITS.dailyAnchorRepeatLimit)
      throw new Error('锚文本不足：每个锚文本每天最多使用两次，请增加锚文本或降低条数');
    if (brandAnchors.length && Math.ceil(count * brandPercent / 100) > brandAnchors.length * LIMITS.dailyAnchorRepeatLimit)
      throw new Error('品牌锚文本不足，无法满足最低占比');
    return { targetUrl, count, ...(all.length ? { anchors, brandAnchors, brandPercent } : {}) };
  });
  if (!seen.has(home)) throw new Error('请保留项目首页这一行，不发布时可设为 0 条');
  if (targets.reduce((sum, row) => sum + row.count, 0) > LIMITS.dailyPlanMaxCount)
    throw new Error(`每日合计不能超过 ${LIMITS.dailyPlanMaxCount} 条`);
  return targets;
}

export function defaultDailyPlan(project, date = localDay()) {
  return { projectId: project.id, date, targets: [{ targetUrl: project.targetUrl || project.id, count: LIMITS.dailyPlanDefaultCount }] };
}

export function dailyProgress(project, plan, published, at = Date.now()) {
  const date = plan.date || localDay(at);
  const today = (published || []).filter((r) => belongsToProject(r, project.id)
    && localDay(r.submittedAt || r.backlinkCheck?.publishedAt || new Date(r.publishedAt).getTime()) === date);
  // 主键已防重；这里再兼容旧记录的尾斜杠差异，回查和删资源不影响日计数。
  const unique = [...new Map(today.map((r) => [JSON.stringify([r.url, projectId(r.targetUrl)]), r])).values()];
  const counts = new Map();
  for (const row of unique) counts.set(projectId(row.targetUrl), (counts.get(projectId(row.targetUrl)) || 0) + 1);
  const anchorCounts = Object.create(null);
  for (const row of unique) if (row.anchorText) {
    const key = anchorKey(row.anchorText);
    anchorCounts[key] = (anchorCounts[key] || 0) + 1;
  }
  const targets = plan.targets.map((r) => ({ ...r,
    anchorDone: unique.filter((v) => projectId(v.targetUrl) === projectId(r.targetUrl) && v.anchorText).length,
    brandDone: unique.filter((v) => projectId(v.targetUrl) === projectId(r.targetUrl) && v.anchorText
      && (r.brandAnchors || []).some((a) => anchorKey(a) === anchorKey(v.anchorText))).length,
    targetUrl: projectId(r.targetUrl),
    done: counts.get(projectId(r.targetUrl)) || 0, remaining: Math.max(0, r.count - (counts.get(projectId(r.targetUrl)) || 0)) }));
  const total = targets.reduce((sum, row) => sum + row.count, 0), done = unique.length;
  return { projectId: project.id, date, total, done,
    remaining: Math.min(Math.max(0, total - done), targets.reduce((sum, row) => sum + row.remaining, 0)),
    targets, anchorCounts, otherDone: unique.filter((r) => !targets.some((t) => t.targetUrl === projectId(r.targetUrl))).length };
}

export async function loadDailyProgress(id, at = Date.now()) {
  const project = await idbGet('projects', projectId(id));
  if (!project) return null;
  const date = localDay(at), plan = await idbGet('dailyPlans', [project.id, date]) || defaultDailyPlan(project, date);
  return dailyProgress(project, plan, await idbGetAll('published'), at);
}

/** 大小写和多余空白不产生新的每日额度。 */
export function anchorKey(value) { return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
export function normalizeAnchors(values = []) {
  if (!Array.isArray(values)) throw new Error('锚文本列表无效');
  const seen = new Set();
  return values.map((v) => {
    if (typeof v !== 'string') throw new Error('锚文本必须是文本');
    const text = v.trim().replace(/\s+/g, ' ');
    if (text.length > LIMITS.dailyAnchorMaxLength || /[<>\u0000-\u001f]/.test(text)) throw new Error('锚文本过长或含有 HTML / 控制字符');
    return text;
  }).filter((text) => {
    const key = anchorKey(text);
    if (!key || seen.has(key)) return false;
    seen.add(key); return true;
  });
}

/** 只在正文允许留链时选词；不把网址栏或资料页伪记成正文锚文本。 */
export function selectDailyAnchor(progress, targetUrl) {
  const row = progress?.targets.find((r) => r.targetUrl === projectId(targetUrl));
  const all = normalizeAnchors([...(row?.anchors || []), ...(row?.brandAnchors || [])]);
  if (!all.length) return '';
  const brands = new Set((row.brandAnchors || []).map(anchorKey));
  const used = (text) => progress.anchorCounts?.[anchorKey(text)] || 0;
  const available = all.filter((text) => used(text) < LIMITS.dailyAnchorRepeatLimit);
  const needBrand = (row.brandDone || 0) < Math.ceil(((row.anchorDone || 0) + 1) * (row.brandPercent || 0) / 100);
  const choices = needBrand ? available.filter((text) => brands.has(anchorKey(text))) : available;
  if (!choices.length) throw new Error('当天可用锚文本已用尽或品牌词占比无法满足，请调整每日发布设置');
  return choices.sort((a, b) => used(a) - used(b))[0];
}

/** 校验实际生成/编辑后的正文锚文本，而不是只相信生成时的选词。 */
export function validateDailyAnchor(progress, targetUrl, text) {
  const row = progress?.targets.find((r) => r.targetUrl === projectId(targetUrl));
  const all = [...(row?.anchors || []), ...(row?.brandAnchors || [])];
  if (!all.length) return;
  const key = anchorKey(text);
  if (!all.some((a) => anchorKey(a) === key)) throw new Error('正文锚文本不在该目标页的允许列表中，请重新生成评论');
  if ((progress.anchorCounts?.[key] || 0) >= LIMITS.dailyAnchorRepeatLimit) throw new Error('该锚文本今天已使用两次，请重新生成评论');
  const brand = (row.brandAnchors || []).some((a) => anchorKey(a) === key);
  if ((row.brandDone || 0) + Number(brand) < Math.ceil(((row.anchorDone || 0) + 1) * (row.brandPercent || 0) / 100))
    throw new Error('当前锚文本不满足品牌词最低占比，请重新生成评论');
}

function decodeAnchor(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, key) => {
    if (key[0] === '#') {
      const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}[key.toLowerCase()];
  });
}

/** 发布前正文来自工具生成的 HTML；网页手工改动另由内容脚本在点击时核对。 */
export function commentAnchor(comment, targetUrl) {
  const matches = [...String(comment || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)].filter((m) => {
    const href = m[1].match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return href && projectId(decodeAnchor(href[1] ?? href[2]).trim()) === projectId(targetUrl);
  });
  if (matches.length !== 1) return '';
  return decodeAnchor(matches[0][2].replace(/<[^>]*>/g, '')).trim().replace(/\s+/g, ' ');
}
