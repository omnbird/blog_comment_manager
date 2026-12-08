/** 定时回查的只读视图：从真实持久排期和当前执行队列派生，不创建或修改任务。 */
import { recordProjectId } from './projects.js';

export function scheduledChecks(records, projects = [], { current = null, queued = [], worker = null, now = Date.now() } = {}) {
  const key = (r) => JSON.stringify([r.url, r.targetUrl]);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const queuedKeys = new Set(queued.map(key));
  const tasks = records.filter((r) => r.backlinkCheck).map((r) => {
    const c = r.backlinkCheck, id = recordProjectId(r), nextCheckAt = c.nextCheckAt || 0;
    const due = !!nextCheckAt && nextCheckAt <= now;
    const state = current && key(current) === key(r) ? 'running'
      : worker && key(worker) === key(r) ? 'recovering'
      : queuedKeys.has(key(r)) ? 'queued'
      : !nextCheckAt ? 'completed' : c.error ? 'retry' : due ? 'overdue' : 'waiting';
    return { url: r.url, targetUrl: r.targetUrl, projectId: id, projectName: names.get(id) || id,
      state, due, nextCheckAt, lastAttemptAt: c.lastAttemptAt || c.checkedAt || 0,
      checkedAt: c.checkedAt || 0, error: c.error || '',
      stage: c.manualRequested ? 'manual' : c.error ? 'retry' : c.weekChecked && !nextCheckAt ? 'complete' : c.firstChecked ? 'week' : 'first' };
  });
  const priority = { running: 0, recovering: 1, queued: 2, overdue: 3, retry: 4, waiting: 5, completed: 6 };
  tasks.sort((a, b) => priority[a.state] - priority[b.state] || a.nextCheckAt - b.nextCheckAt || a.url.localeCompare(b.url));
  const active = tasks.filter((r) => r.state !== 'completed');
  const times = active.filter((r) => r.nextCheckAt).map((r) => r.nextCheckAt);
  return { tasks, total: tasks.length, scheduled: active.length,
    overdue: active.filter((r) => r.due && r.state !== 'running').length,
    running: tasks.filter((r) => r.state === 'running').length,
    errors: tasks.filter((r) => r.error).length,
    nextTaskAt: times.length ? times.reduce((min, at) => Math.min(min, at)) : 0 };
}
