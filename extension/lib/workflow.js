/**
 * 侧栏工作流决策：只组织已有的收集/分析/发布能力，不执行任何网页操作。
 * 所有提交仍由用户在待确认阶段显式触发。
 */
export function publishAction(snapshot, activeTabUrl) {
  const task = snapshot?.assistantTask || {};
  if (!/^https?:\/\//i.test(task.targetUrl || '')) return 'task';
  if (activeTabUrl && snapshot?.publish?.resourceUrl === activeTabUrl && snapshot.publish.stage === 'awaiting_review') return 'review';
  if (!/^https?:\/\//i.test(activeTabUrl || '')) return 'resource';
  if (!snapshot?.settings?.hasKey) return 'key';
  return 'prepare';
}

/** 面板被关闭再打开时也能根据后台会话恢复进度；只补缺失步骤，避免重复消耗 AI 额度。 */
export function missingPublishSteps(manual = {}) {
  const steps = [];
  if (!manual.summary || !manual.sumTitle) steps.push('summarize');
  if (!manual.formDetected) steps.push('detectForm');
  if (!manual.comment) steps.push('genComment');
  steps.push('fill');
  return steps;
}

export function homeNextAction(snapshot) {
  const count = snapshot?.resources?.length || 0;
  if (!count) return 'import';
  if (!/^https?:\/\//i.test(snapshot?.assistantTask?.targetUrl || '')) return 'task';
  if (!snapshot?.settings?.hasKey) return 'key';
  return 'publish';
}
