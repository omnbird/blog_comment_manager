/**
 * 发布项目：项目配置与发布历史分开保存；项目 ID 为目标网址的规范化形式，
 * 历史仍按原来的 [资源 URL, 目标网址] 索引，切换项目不删除也不重置历史。
 */
export function projectId(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    parsed.hash = '';
    return parsed.href.replace(/\/$/, '');
  } catch { return ''; }
}

export function recordProjectId(row) { return projectId(row?.projectId || row?.targetUrl); }
export function belongsToProject(row, id) { return recordProjectId(row) === projectId(id); }

/** 保存后的目标网址不能随编辑悄悄改掉；改网址等于新项目，旧记录继续留在旧项目。 */
export function projectEditTarget(savedId, targetUrl) {
  const next = projectId(targetUrl);
  return next && next === savedId ? next : '';
}

export function projectResourceResults(published, skips, targetUrl) {
  const id = projectId(targetUrl), results = new Map();
  if (!id) return results;
  for (const row of skips || []) {
    if (belongsToProject(row, id)) results.set(row.url, { status: row.status || 'skipped', note: row.comment || '' });
  }
  for (const row of published || []) {
    if (belongsToProject(row, id)) results.set(row.url, { status: row.status || 'manual', note: row.comment || '' });
  }
  return results;
}

export function projectProgress(projects, published, analysis, skips = []) {
  const disabled = new Set((analysis || []).filter((r) => r?.url && r.enabled === false).map((r) => r.url));
  const available = new Set((analysis || []).filter((r) => r?.url && ['ready', 'captcha'].includes(r.status)
    && !disabled.has(r.url)).map((r) => r.url));
  return (projects || []).map((p) => {
    const done = new Set((published || []).filter((r) => belongsToProject(r, p.id))
      .map((r) => r.url));
    const skipped = new Set((skips || []).filter((r) => belongsToProject(r, p.id) && !done.has(r.url))
      .map((r) => r.url));
    const failed = (skips || []).filter((r) => belongsToProject(r, p.id) && r.status === 'failed' && !done.has(r.url)).length;
    return { ...p, confirmed: done.size, skipped: skipped.size, failed,
      remaining: [...available].filter((url) => !done.has(url) && !skipped.has(url)).length };
  });
}
