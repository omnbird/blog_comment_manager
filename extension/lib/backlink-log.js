/** 回查记录的纯逻辑：URL、属性归并、日统计、调度和固定九列 CSV。 */
import { LIMITS } from './config.js';

export const BACKLINK_COLUMNS = ['page_url', 'domain', 'published_at', 'target_url', 'status', 'rel_type', 'page_indexable', 'checked_at', 'note'];
export function pageUrl(value) {
  try { const u = new URL(value); if (!['http:', 'https:'].includes(u.protocol)) return ''; u.hash = ''; return u.href; } catch { return ''; }
}
export function backlinkDomain(value) {
  try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return ''; }
}
/** 只容忍同文章的协议/www/尾斜杠规范化，路径大小写和查询参数仍严格区分。 */
export function sameBacklinkPage(a,b) {
  const key=(value)=>{const u=new URL(value);return u.host.replace(/^www\./,'')+u.pathname.replace(/\/$/,'')+u.search;};
  try {return !!pageUrl(a) && !!pageUrl(b) && key(a)===key(b);} catch{return false;}
}
export function localMinute(value = Date.now()) {
  const d = new Date(value), pad = (v) => String(v).padStart(2, '0');
  const offset = -d.getTimezoneOffset(), sign = offset >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}${sign}${pad(Math.floor(Math.abs(offset)/60))}:${pad(Math.abs(offset)%60)}`;
}
export function relType(rels) {
  const types = new Set();
  for (const rel of rels) {
    const tokens = String(rel || '').toLowerCase().split(/\s+/);
    const restricted = ['nofollow', 'ugc', 'sponsored'].filter((v) => tokens.includes(v));
    for (const type of restricted.length ? restricted : ['dofollow']) types.add(type);
  }
  return types.size > 1 ? 'mixed' : [...types][0] || '';
}
export function newBacklinkCheck(at = Date.now()) {
  return { publishedAt: at, status: 'pending', relType: '', pageIndexable: 'unknown', checkedAt: 0,
    retryCount: 0, nextCheckAt: at, weekChecked: false, error: '' };
}
export function nextBacklinkCheck(check, now, automatic = false) {
  const weekAt = check.publishedAt + LIMITS.backlinkWeekMs;
  const weekChecked = check.weekChecked || now >= weekAt;
  const retryCount = (check.retryCount || 0) + (automatic && check.checkedAt && now < weekAt ? 1 : 0);
  const retryAt = !weekChecked && check.status === 'hidden' && retryCount < LIMITS.backlinkRetryLimit ? now + LIMITS.backlinkRetryMs : 0;
  const nextCheckAt = [retryAt, weekChecked ? 0 : weekAt].filter(Boolean).sort((a,b) => a-b)[0] || 0;
  return { retryCount, weekChecked, nextCheckAt };
}
export function backlinkRow(record) {
  const c = record.backlinkCheck || {};
  return { page_url: pageUrl(record.url), domain: backlinkDomain(record.url),
    published_at: c.publishedAt ? localMinute(c.publishedAt) : record.publishedAt || '', target_url: record.targetUrl,
    status: c.status || 'pending', rel_type: c.relType || '', page_indexable: c.pageIndexable ?? 'unknown',
    checked_at: c.checkedAt ? new Date(c.checkedAt).toISOString() : '', note: record.comment || '' };
}
export function backlinkStats(records, now = Date.now()) {
  const rows = records.map(backlinkRow), day = localMinute(now).slice(0,10);
  const today = rows.filter((r) => r.published_at.slice(0,10) === day);
  return { total: rows.length, domains: new Set(rows.map((r) => r.domain)).size,
    dofollow: rows.filter((r) => r.rel_type === 'dofollow').length, hidden: rows.filter((r) => r.status === 'hidden').length,
    today: today.length, todayDomains: [...new Set(today.map((r) => r.domain))].sort() };
}
export function backlinkCsv(records) {
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return '\uFEFF' + [BACKLINK_COLUMNS.join(','), ...records.map((r) => { const row=backlinkRow(r); return BACKLINK_COLUMNS.map((key) => quote(row[key])).join(','); })].join('\r\n');
}
export function siteQuery(url) { const u = new URL(url); return 'https://www.google.com/search?q=' + encodeURIComponent('site:' + u.hostname + u.pathname); }

export function canSubmit(batch, targetUrl) {
  return !!batch?.active && batch.targetUrl === targetUrl && batch.completed < batch.limit;
}
export function countSubmission(batch, attempt) {
  if (!batch || batch.id !== attempt.batchId || (batch.counted || []).includes(attempt.id)) return batch;
  const completed = batch.completed + 1;
  return { ...batch, completed, counted: [...(batch.counted || []), attempt.id], active: batch.active && completed < batch.limit };
}
