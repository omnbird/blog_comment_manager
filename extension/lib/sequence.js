/**
 * 连续准备的恢复决策：只决定是否能安全重试/继续，不对网页执行任何操作。
 * 页面被用户切走时绝不自动导航，以免覆盖正在看的内容；恢复必须由用户显式点击。
 */
import { samePageUrl } from './util.js';

export function sequenceResumeAction(run, tab) {
  if (!run || !run.error || run.waiting) return 'unavailable';
  if (!tab || tab.id !== run.tabId) return 'activate';
  if (!samePageUrl(tab.url, run.queue?.[run.index]?.url)) return 'navigate';
  return 'retry';
}
