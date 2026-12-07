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
    return { targetUrl, count };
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
  const targets = plan.targets.map((r) => ({ ...r, targetUrl: projectId(r.targetUrl),
    done: counts.get(projectId(r.targetUrl)) || 0, remaining: Math.max(0, r.count - (counts.get(projectId(r.targetUrl)) || 0)) }));
  const total = targets.reduce((sum, row) => sum + row.count, 0), done = unique.length;
  return { projectId: project.id, date, total, done,
    remaining: Math.min(Math.max(0, total - done), targets.reduce((sum, row) => sum + row.remaining, 0)),
    targets, otherDone: unique.filter((r) => !targets.some((t) => t.targetUrl === projectId(r.targetUrl))).length };
}

export async function loadDailyProgress(id, at = Date.now()) {
  const project = await idbGet('projects', projectId(id));
  if (!project) return null;
  const date = localDay(at), plan = await idbGet('dailyPlans', [project.id, date]) || defaultDailyPlan(project, date);
  return dailyProgress(project, plan, await idbGetAll('published'), at);
}
