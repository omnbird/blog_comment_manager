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

/** 每次先复查表单，再执行指定步骤或补齐尚未生成的内容。 */
export function missingPublishSteps(manual = {}, onlyStep = null) {
  if (onlyStep === 'checkForm') return ['checkForm'];
  const steps = ['checkForm', 'detectForm'];
  if (onlyStep === 'detectForm') return steps;
  if (onlyStep) return [...steps, onlyStep];
  if (!manual.summary || !manual.sumTitle) steps.push('summarize');
  if (!manual.comment) steps.push('genComment');
  steps.push('fill');
  return steps;
}

/** 人工确认品牌策略后从身份准备继续，不重跑会再次改变证据的前置扫描。 */
export function resumePublishSteps(manual = {}) {
  const steps=['prepareIdentity'];
  if(manual.formKind !== 'profile' && !manual.manualCommentOnly) {
    if(!manual.summary || !manual.sumTitle)steps.push('summarize');
    if(!manual.comment)steps.push('genComment');
  }
  steps.push('fill');return steps;
}

export function homeNextAction(snapshot) {
  const count = snapshot?.resources?.length || 0;
  if (!count) return 'import';
  if (!/^https?:\/\//i.test(snapshot?.assistantTask?.targetUrl || '')) return 'task';
  if (!snapshot?.settings?.hasKey) return 'key';
  return 'publish';
}

/** 正文链接必须同时具备已加载评论证据与本条用户许可。 */
export function bodyLinkEnabled(manual = {}) {
  return manual.formKind !== 'profile' && manual.commentLinks?.found === true && manual.includeBodyLink === true && manual.promotionAllowed !== false;
}
