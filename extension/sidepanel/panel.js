/**
 * 外链工作台：项目共享一个资源库，按资源会话连续处理。
 * 取消信号贯穿打开、页面就绪检查、AI 与填表；底部跳过入口始终独立于这些步骤。
 */
import { setLanguage, t, applyI18n } from '../lib/i18n.js';
import { parseDelimited, mapResourceRows, mapResourceJson, toCSV, fmtTime, abortable } from '../lib/util.js';
import { missingPublishSteps, resumePublishSteps } from '../lib/workflow.js';
import { LIMITS } from '../lib/config.js';
import { projectId } from '../lib/projects.js';
import { pageUrl, siteQuery } from '../lib/backlink-log.js';
import { localDay, normalizeAnchors, normalizeDailyTargets } from '../lib/daily-plan.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
let snapshot = null, view = 'projects', queue = [], library = [], session = null;
let transitionBusy = false, editingProjectId = '', projectSaving = false;
let scheduledData = null, scheduledLoading = false, scheduledLimit = 60;
let dailyEditor = null, dailyRequest = 0, dailySaving = false, checkLimit = 60;
let dailyReturnView = 'workspace';
let dailySaveQueue = Promise.resolve(), dailySaveTimer = null, dailySaveRevision = 0, dailySavePending = 0;
let libraryLimit = 60, historyLimit = 60, activeTab = null, currentLanguage = '';
let projectSwitch = 0, queueRequest = 0, annotationUrl = '', annotationsSaving = false;
let localBatchId = '', batchStarting = false;
let exportedCheckTarget = '';
const currentAttempt = () => snapshot?.submissionAttempts?.find((a) => a.url === pageUrl(session?.item.url) && a.targetUrl === session?.targetUrl);
const submitting = () => currentAttempt()?.state === 'submitting';

function toast(message, error = false) {
  $('#toast').textContent = message; $('#toast').className = error ? 'error' : ''; $('#toast').hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { $('#toast').hidden = true; }, 3500);
}
async function rpc(message, { signal, timeout = 15000 } = {}) {
  let timer;
  try {
    const response = await abortable(Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(t('requestTimedOut'))), timeout); }),
    ]), signal);
    if (!response?.ok) {
      if (response?.cancelled) throw new DOMException('操作已取消', 'AbortError');
      const error = new Error(response?.error || t('requestTimedOut'));
      error.code = response?.code; throw error;
    }
    if (response.snapshot) acceptSnapshot(response.snapshot);
    return response;
  } finally { clearTimeout(timer); }
}
function task() { return snapshot?.assistantTask || {}; }
function ownerId() { return projectId(task().projectId || task().targetUrl); }
function selectedProject() { return snapshot?.projects?.find((p) => p.id === ownerId()); }
function live(s) { return session === s && !s.controller.signal.aborted && ownerId() === s.projectId && projectId(task().targetUrl) === s.targetUrl; }
function setCommentEditor(value) {
  const source = new DOMParser().parseFromString(String(value), 'text/html');
  const fragment = document.createDocumentFragment();
  function append(node, parent) {
    if (node.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(node.textContent)); return; }
    if (node.nodeName === 'A' && /^https?:\/\//i.test(node.getAttribute('href') || '')) {
      const link = document.createElement('a');
      link.href = node.getAttribute('href').trim(); link.textContent = node.textContent;
      link.title = link.href; parent.append(link); return;
    }
    if (node.nodeName === 'BR') { parent.append(document.createElement('br')); return; }
    for (const child of node.childNodes) append(child, parent);
  }
  for (const node of source.body.childNodes) append(node, fragment);
  $('#comment-editor').replaceChildren(fragment);
}
function getCommentEditor() {
  if (session && !session.dirty && session.manual?.comment) return session.manual.comment;
  function serialize(node) {
    if (node.nodeType === Node.TEXT_NODE) return esc(node.textContent);
    if (node.nodeName === 'BR') return '\n';
    const text = [...node.childNodes].map(serialize).join('');
    if (node.nodeName === 'A' && /^https?:\/\//i.test(node.getAttribute('href') || '')) return `<a href="${esc(node.getAttribute('href').trim())}">${text}</a>`;
    return text + (['DIV', 'P'].includes(node.nodeName) ? '\n' : '');
  }
  return [...$('#comment-editor').childNodes].map(serialize).join('').trim();
}
function resetOutcome() {
  $('#result-note').value = '';
}
function navigate(next) {
  if (view === 'workspace' && next !== 'workspace' && localBatchId) {
    localBatchId = '';
    void rpc({type:'pub:stopBatch'}).catch(() => {});
  }
  view = next;
  document.querySelectorAll('main > .view').forEach((el) => { el.hidden = el.id !== `view-${next}`; });
  document.querySelectorAll('nav button').forEach((b) => {
    if (b.dataset.view === (next === 'workspace' ? 'projects' : next)) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $('#main').scrollTop = 0;
  if (next === 'library') void loadLibrary();
  render();
  void handleSubmission();
}
function acceptSnapshot(next) {
  snapshot = next;
  if (next.settings.language !== currentLanguage) {
    currentLanguage = next.settings.language; setLanguage(currentLanguage); applyI18n();
    $('#comment-editor').dataset.placeholder = t('commentDraftPh');
    $('#language').value = currentLanguage; document.documentElement.lang = currentLanguage === 'en' ? 'en' : 'zh';
  }
  if (session && (session.projectId !== ownerId() || session.targetUrl !== projectId(task().targetUrl))) {
    const old = session; session = null; old.controller.abort();
    void chrome.runtime.sendMessage({ type:'pub:cancel', operationId:old.operationId }).catch(() => {});
    queue = []; navigate('workspace');
  }
  const pub = next.publish;
  if (session && pub?.tabId === session.tabId && (pub.sourceUrl || pub.resourceUrl) === session.item.url
    && (!session.documentId || pub.pageDocumentId === session.documentId)) {
    session.manual = pub.manual || {};
    if(session.busy && pub.uiStatus?.key==='waitingForCommentForm')session.status=t(pub.uiStatus.key,pub.uiStatus.params);
    session.pageUrl = pub.resourceUrl;
    if (!session.dirty && session.lastComment !== session.manual.comment) {
      session.lastComment = session.manual.comment;
      setCommentEditor(session.manual.comment || '');
    }
  }
  render();
  void handleSubmission();
}
function render() {
  if (!snapshot) return;
  const p = selectedProject();
  $('#app-title').textContent = view === 'workspace' ? p?.name || task().name || t('publishTitle') : t('workspaceName');
  $('#app-subtitle').textContent = view === 'workspace' && p
    ? t('todayProgress', { done:p.dailyPlan.done, total:p.dailyPlan.total }) : t('workspaceTagline');
  $('#project-head-actions').hidden = view !== 'workspace';
  $('#project-meter').hidden = view !== 'workspace';
  $('#project-meter').value = p?.dailyPlan.total ? Math.min(100, p.dailyPlan.done / p.dailyPlan.total * 100) : 0;
  $('#result-dock').hidden = view !== 'workspace' || !session;
  $('#app-footer').hidden = view === 'workspace' && !!session;
  renderProjects(); renderWorkspace(); renderCollection(); renderHistory(); renderLogs(); renderBacklinks();
}
function renderProjects() {
  $('#project-list').innerHTML = snapshot.projects?.length ? snapshot.projects.map((p) => {
    const total = p.dailyPlan.total, done = p.dailyPlan.done;
    return `<article class="project-row"><div class="project-top"><div><strong>${esc(p.name)}</strong><p>${esc(p.targetUrl)}</p></div><span class="project-mark">${total ? Math.round(done / total * 100) : 0}%</span></div><progress max="${total || 1}" value="${done}" aria-label="${esc(p.name)}"></progress><div class="project-bottom"><p><span>${t('projectCardDone',{n:p.confirmed})}</span><span>${t('projectCardRemaining',{n:p.remaining})}</span><span>${t('projectCardSkipped',{n:p.skipped})}</span></p><div class="project-actions"><button class="button secondary" data-project="${esc(p.id)}" ${transitionBusy ? 'disabled' : ''}>${t('continuePublishing')}</button><button class="button secondary" data-edit-project="${esc(p.id)}" ${transitionBusy ? 'disabled' : ''}>${t('editProject')}</button></div></div></article>`;
  }).join('') : `<div class="empty-state"><h2>${t('projectListEmpty')}</h2><p>${t('projectListEmptyHint')}</p></div>`;
}
function renderCommentReview(s, locked) {
  const review = s?.manual?.commentReview;
  $('#comment-review').hidden = !review || s.manual.formKind === 'profile';
  if (!review) return;
  const ready = review.status === 'brand_found' || review.accepted;
  const status = review.accepted ? 'commentReviewAccepted' : ({brand_found:'commentReviewFound',not_found:'commentReviewMissing'})[review.status] || 'commentReviewInsufficient';
  $('#comment-review-status').textContent = t(status,{n:review.samples.length,old:review.oldCount,days:LIMITS.commentReviewAgeDays})
    + (review.accepted && s.status ? ` ${s.status}` : '');
  const safeLink = (url,label) => {
    try { const u = new URL(url); if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`; } catch {}
    return esc(label);
  };
  const indexes = [...new Set([...review.authorBrands,...review.bodyBrands,...review.samples.map((_,i)=>i)])].slice(0,LIMITS.commentExampleDisplayLimit);
  $('#comment-review-examples').innerHTML = indexes.map((i) => {
    const row = review.samples[i], old = Number.isFinite(row.publishedAt) && row.publishedAt <= Date.now()-LIMITS.commentReviewAgeDays*86400000;
    const date = Number.isFinite(row.publishedAt) ? new Date(row.publishedAt).toLocaleDateString() : [t('commentReviewUnknownDate'),row.dateText].filter(Boolean).join(' · ');
    const name = row.name || t('commentReviewUnknownName');
    return `<article><strong>${row.authorUrl ? safeLink(row.authorUrl,name) : esc(name)}</strong><p>${esc(date)}${old ? ` · ${esc(t('commentReviewOld',{days:LIMITS.commentReviewAgeDays}))}` : ''}</p>${review.authorBrands.includes(i) ? `<p>${t('commentReviewAuthorBrand')}</p>` : ''}${review.bodyBrands.includes(i) ? `<p>${t('commentReviewBodyBrand')}</p>` : ''}<p>${esc(row.text)}</p><p>${row.links.length ? t('commentReviewBodyLinks')+row.links.map((a)=>safeLink(a.url,a.text)).join(' · ') : t('commentReviewNoBodyLinks')}</p></article>`;
  }).join('') || `<p class="scope-hint">${t(review.accepted ? 'commentReviewNoSamplesAccepted' : 'commentReviewNoSamples')}</p>`;
  $('#comment-review-actions').hidden = ready;
  $('#comment-review-continue').disabled = !!s.busy || transitionBusy || locked;
  $('#comment-review-skip').disabled = !!s.busy || transitionBusy || locked;
}
function renderWorkspace() {
  const s = session;
  const batch = snapshot?.publishBatch, running = !!localBatchId && batch?.id === localBatchId && batch.active;
  $('#publish-mode').disabled = running || submitting();
  $('#daily-plan-button').disabled = transitionBusy || submitting();
  if (!running && !batchStarting) {
    $('#publish-mode').value = snapshot.settings.publishMode || 'manual';
  }
  $('#start-batch').hidden = running; $('#start-batch').disabled = batchStarting || submitting() || !!s?.busy || transitionBusy || !snapshot.dailyPlan?.remaining;
  $('#stop-batch').hidden = !running && !submitting();
  $('#dock-stop-batch').hidden = !running && !submitting();
  $('#dock-help').textContent = t(running && batch.mode==='auto' ? 'publishModeAuto' : 'manualPublishHint');
  $('#batch-progress').textContent = batch ? t('batchProgress',{done:batch.completed,limit:batch.limit})
    + (!batch.active ? ' · ' + (batch.reason || t(batch.completed >= batch.limit ? 'batchLimitReached' : 'batchStopped')) : '') : '';
  const daily = snapshot.backlinkStats || {today:0,todayDomains:[]};
  const plan = snapshot.dailyPlan;
  $('#daily-summary').textContent = plan ? t('todayProgress',{done:plan.done,total:plan.total}) : '';
  $('#target-progress').innerHTML = (plan?.targets || []).map((r) => `<p><span>${esc(r.targetUrl)}</span><strong>${r.done} / ${r.count}</strong></p>`).join('')
    + (plan?.otherDone ? `<p>${t('otherTargetsDone',{n:plan.otherDone})}</p>` : '');
  const warnings = [daily.todayDomains.includes(host(s?.item.url)) ? t('dailyDuplicate') : ''].filter(Boolean);
  $('#daily-warning').textContent = warnings.join(' '); $('#daily-warning').hidden = !warnings.length;
  $('#current-empty').hidden = !!s; $('#current-content').hidden = !s;
  const project = selectedProject();
  const completed = plan && !plan.remaining;
  $('#workspace-empty-title').textContent = t(completed ? 'todayComplete' : 'readyToPublish');
  $('#workspace-empty-description').textContent = t(completed ? 'todayCompleteHint' : 'continueWorkHint');
  $('#start-project').disabled = transitionBusy || !plan?.remaining || !queue.length;
  $('#upcoming').hidden = !s;
  if (!s) return;
  const upcoming = queue.filter((r) => r.url !== s.item.url).slice(0, 1);
  $('#upcoming').innerHTML = `<div class="queue-heading">${t('upNextHeading')}</div>` + (upcoming.map((r) => `<button class="queue-row" data-queue="${esc(r.url)}" ${transitionBusy ? 'disabled' : ''}><div class="row-copy"><strong>${esc(host(r.url))}</strong><small>${esc(r.url)}</small></div><span class="queue-tag">${t('nextResource')}</span></button>`).join('') || `<p class="queue-empty">${t('noMoreUpcoming')}</p>`);
  $('#resource-host').textContent = host(s.item.url);
  $('#resource-url').textContent = s.item.url;
  $('#current-target').textContent = t('currentTarget',{url:s.targetUrl});
  const resource = snapshot.resources?.find((r) => r.url === s.item.url);
  $('#resource-dr').textContent = resource?.domainRating != null ? `DR ${resource.domainRating}` : '';
  $('#resource-dr').hidden = resource?.domainRating == null;
  $('#current-resource-traits').innerHTML = resource ? annotationBadges(resource.annotations, !resource.enabled, resource.commentLinks) : '';
  const note = resource?.annotations?.note || '';
  $('#current-resource-note').textContent = note ? `${t('resourceNote')}：${note}` : '';
  $('#current-resource-note').hidden = !note;
  $('#annotate-current').disabled = !resource;
  $('#resource-status').textContent = s.status || t('readyToPrepare');
  $('#resource-status').classList.toggle('error', !!s.error);
  $('#prepare').textContent = s.manual?.comment ? t('regenerateAndFill') : t('draftAndFill');
  const locked = submitting() || currentAttempt()?.state === 'confirmed';
  const originalUrl = s.manual?.articleUrl;
  let safeOriginal = '';
  try { const u = new URL(originalUrl);if(/^https?:$/.test(u.protocol) && !u.username && !u.password)safeOriginal=u.href; } catch {}
  $('#article-source-hint').hidden = !safeOriginal;
  $('#article-source-link').href = safeOriginal || '#';
  renderCommentReview(s,locked);
  $('#comment-only-hint').hidden = !s.manual?.commentOnly || s.manual?.manualCommentOnly;
  $('#prepare').disabled = s.busy || transitionBusy || locked;
  $('#body-link-option').hidden = !s.manual?.bodyLinkAvailable;
  $('#body-link-enabled').checked = !!s.manual?.includeBodyLink;
  $('#body-link-enabled').disabled = s.busy || transitionBusy || locked;
  $('#cancel-prepare').hidden = !s.busy;
  $('#comment-editor').contentEditable = String(!s.busy && !transitionBusy && !locked);
  $('#copy-comment').disabled = !getCommentEditor();
  $('#retry-menu-button').disabled = s.busy || transitionBusy || locked;
  $('#translation-section').hidden = !s.manual?.translation;
  $('#comment-translation').textContent = s.manual?.translation || '';
  $('#identity-fields').hidden = !s.manual?.name && !s.manual?.email;
  $('#identity-fields').innerHTML = [s.manual?.name, s.manual?.email].filter(Boolean)
    .map((value) => `<button data-copy="${esc(value)}" title="${t('copy')}">${esc(value)}</button>`).join('');
  $('#article-title').textContent = s.manual?.sumTitle || t('articleNotRead');
  $('#article-summary').textContent = s.manual?.summary || t('articleNotReadHint');
  if (document.activeElement !== $('#locate-domain')) $('#locate-domain').value = s.item.targetDomain || '';
  const automatic = running && batch.mode === 'auto';
  $('#save-next').hidden = automatic;
  $('#result-note').hidden = automatic;
  $('#save-next').disabled = transitionBusy || s.busy || currentAttempt()?.state === 'confirmed' || (submitting() && currentAttempt()?.mode === 'auto');
  $('#record-failure').disabled = transitionBusy || (submitting() && currentAttempt()?.mode === 'auto');
  $('#skip-next').disabled = transitionBusy || submitting();
  $('#invalidate-resource').disabled = transitionBusy || submitting() || !snapshot.resources?.some((r) => r.url === s.item.url && r.enabled);
  $('#dock-saving').textContent = transitionBusy ? t('savingProgress') : '';
  $('#result-dock').setAttribute('aria-busy', String(transitionBusy));
}
async function loadQueue() {
  const request = ++queueRequest, target = ownerId();
  const response = await rpc({type:'getBatchQueue'});
  if (request === queueRequest && target === ownerId()) { queue = response.resources; renderWorkspace(); }
  return response.resources;
}
async function loadLibrary() {
  try { const response = await rpc({type:'getLibraryResources'}); library = response.resources; renderLibrary(); }
  catch (e) { toast(e.message,true); }
}
function annotationBadges(annotation, invalid = false, commentLinks = null) {
  const a = annotation || {};
  const badges = [[invalid ? 'resDisabled' : a.verification === 'verified' ? 'resourceVerified' : 'resourceUnverified', invalid ? 'invalid' : a.verification === 'verified' ? '' : 'unverified']];
  if (a.login === 'yes') badges.push(['resourceLogin', 'pending']);
  if (a.captcha === 'yes') badges.push(['resourceCaptcha', 'captcha']);
  if (a.moderation === 'yes') badges.push(['resourceModeration', 'pending']);
  if (commentLinks) badges.push([commentLinks.found ? 'commentLinksFound' : 'commentLinksNotFound', commentLinks.found ? '' : 'unverified']);
  return badges.map(([label, style]) => `<span class="badge ${style}">${t(label)}</span>`).join('');
}
async function openResourceAnnotations(url) {
  try {
    await loadLibrary();
    const row = library.find((r) => r.url === url);
    if (!row) throw new Error(t('invalidNotInLibrary'));
    annotationUrl = url;
    const a = row.annotations || {};
    $('#annotation-resource-url').textContent = url;
    $('#annotation-verified').checked = a.verification === 'verified';
    $('#annotation-login').value = a.login || 'unknown';
    $('#annotation-captcha').value = a.captcha || 'unknown';
    $('#annotation-moderation').value = a.moderation || 'unknown';
    $('#annotation-note').value = a.note || '';
    $('#resource-annotations-dialog').showModal();
  } catch (e) { toast(e.message, true); }
}
async function saveResourceAnnotations(event) {
  event.preventDefault();
  if (annotationsSaving) return;
  annotationsSaving = true; $('#save-resource-annotations').disabled = true;
  try {
    await rpc({ type: 'setResourceAnnotations', url: annotationUrl, annotations: {
      verification: $('#annotation-verified').checked ? 'verified' : 'unverified',
      login: $('#annotation-login').value, captcha: $('#annotation-captcha').value, moderation: $('#annotation-moderation').value,
      note: $('#annotation-note').value.trim(),
    } });
    $('#resource-annotations-dialog').close(); await loadLibrary(); renderWorkspace(); toast(t('saved'));
  } catch (e) { toast(e.message, true); }
  finally { annotationsSaving = false; $('#save-resource-annotations').disabled = false; }
}
function renderLibrary() {
  const disabled = new Set(library.filter((r) => !r.enabled).map((r) => r.url));
  const byUrl = new Map();
  for (const r of library) if (!byUrl.has(r.url)) byUrl.set(r.url, r);
  const query = $('#resource-search').value.trim().toLowerCase(), filter = $('#resource-filter').value;
  const requirement = $('#resource-requirement').value;
  const rows = [...byUrl.values()].filter((r) => (filter === 'all' || (filter === 'invalid' ? disabled.has(r.url) : !disabled.has(r.url)))
    && (!['unverified', 'verified'].includes(filter) || (r.annotations?.verification || 'unverified') === filter)
    && (requirement !== 'login' || r.annotations?.login === 'yes')
    && (requirement !== 'captcha' || r.annotations?.captcha === 'yes')
    && (requirement !== 'moderation' || r.annotations?.moderation === 'yes')
    && `${r.url} ${r.targetDomain || ''} ${r.annotations?.note || ''}`.toLowerCase().includes(query));
  $('#resource-count').textContent = t('countLine',{n:rows.length});
  $('#library-context').textContent = task().targetUrl ? t('libraryContext',{name:task().name || task().targetUrl}) : t('projectNeedFirst');
  $('#resource-list').innerHTML = rows.slice(0,libraryLimit).map((r) => {
    const invalid = disabled.has(r.url);
    const projectLabel = t(({ submitted: 'resultSubmitted', ok: 'resultOk', pending: 'resultPending', manual: 'resultManual', failed: 'resultFailed', skipped: 'resultSkipped' })[r.projectStatus] || 'projectUnprocessed');
    return `<article class="library-row"><div class="resource-row-head"><strong>${esc(host(r.url))}${r.domainRating != null ? ` <span class="resource-dr">DR ${r.domainRating}</span>` : ''}</strong><span class="resource-badges">${annotationBadges(r.annotations, invalid, r.commentLinks)}</span></div><p>${esc(r.url)}</p>${r.annotations?.note ? `<p class="resource-note">${t('resourceNote')}：${esc(r.annotations.note)}</p>` : ''}${task().targetUrl ? `<p class="project-resource-status">${t('currentProjectState')}：<span class="badge ${esc(r.projectStatus)}">${projectLabel}</span>${r.projectNote ? ` · ${esc(r.projectNote)}` : ''}</p>` : ''}<div class="row-actions"><button class="text-button" data-use="${esc(r.url)}" ${invalid || transitionBusy ? 'disabled' : ''}>${t('useResource')}</button><button class="text-button" data-preview="${esc(r.url)}">${t('openPage')}</button><button class="text-button" data-annotate="${esc(r.url)}">${t('resourceAnnotations')}</button>${invalid?`<button class="text-button" data-toggle-resource="${esc(r.url)}">${t('resEnableUrl')}</button>`:''}<button class="text-button danger" data-delete-resource="${esc(r.url)}">${t('deleteResource')}</button></div></article>`;
  }).join('') || `<div class="empty-state"><p>${t('noResources')}</p></div>`;
  $('#more-resources').hidden = rows.length <= libraryLimit;
}
async function showProjectList() {
  if (showProjectList.busy) return;
  showProjectList.busy = true;
  localBatchId = ''; await rpc({type:'pub:stopBatch'}).catch(() => {});
  const previous = session, wasBusy = previous?.busy;
  const draft = previous?.dirty ? getCommentEditor() : null;
  ++projectSwitch;
  if (previous) previous.controller.abort();
  session = null; transitionBusy = true;
  navigate('projects');
  try {
    if (wasBusy) await rpc({type:'pub:cancel',operationId:previous.operationId,resourceUrl:previous.pageUrl,expectedTabId:previous.tabId},{timeout:4000});
    if (draft !== null) await rpc({type:'pub:updateComment',expectedTabId:previous.tabId,resourceUrl:previous.pageUrl,targetUrl:previous.targetUrl,comment:draft});
  } catch (e) { toast(e.message,true); }
  finally { showProjectList.busy=false;transitionBusy=false;render(); }
}
async function enterProject(id) {
  if (transitionBusy) return;
  const request = ++projectSwitch;
  transitionBusy = true; render();
  try {
    await cancelCurrent();
    if (request !== projectSwitch) return;
    session = null; resetOutcome();
    await rpc({type:'selectProject',id});
    if (request !== projectSwitch) return;
    navigate('workspace');
    await loadQueue();
    if (request !== projectSwitch) return;
    transitionBusy = false;
    const pub = snapshot.publish;
    const savedTab = pub?.tabId ? await chrome.tabs.get(pub.tabId).catch(() => null) : null;
    if (request !== projectSwitch) return;
    if (savedTab && pub.stage === 'awaiting_review') {
      const url = pub.sourceUrl || pub.resourceUrl;
      await chrome.tabs.update(pub.tabId,{active:true});
      if (request !== projectSwitch) return;
      session = makeSession({url,targetDomain:pub.refDomain},pub.tabId);
      session.pageUrl = pub.resourceUrl; session.documentId = pub.pageDocumentId || ''; session.manual = pub.manual;
      session.status = t(pub.stage === 'awaiting_review'?'preparedForReview':'readyToPrepare');
      session.lastComment = pub.manual.comment; setCommentEditor(pub.manual.comment || '');
      render();
    } else await nextResource();
  } catch (e) { toast(e.message,true); }
  finally { transitionBusy=false;render(); }
}
function makeSession(item,tabId=null) {
  return {item,tabId,projectId:ownerId(),targetUrl:projectId(task().targetUrl),pageUrl:item.url,operationId:crypto.randomUUID(),
    controller:new AbortController(),manual:{},busy:false,dirty:false,status:t('openingResource'),startedAt:Date.now()};
}
async function cancelCurrent() {
  const old = session;
  if (!old) return;
  if (submitting()) throw new Error(t('submissionLocked'));
  old.controller.abort(); old.busy = false;
  await rpc({type:'pub:cancel',operationId:old.operationId,resourceUrl:old.pageUrl,expectedTabId:old.tabId},{timeout:4000});
}
async function nextResource(reuseTabId=null) {
  const request = projectSwitch;
  await loadQueue();
  if (request !== projectSwitch) return;
  if (!queue.length) {
    if (localBatchId) {localBatchId='';await rpc({type:'pub:stopBatch'}).catch(()=>{});}
    session = null; resetOutcome(); render(); toast(t('queueFinished')); return;
  }
  await openItem(queue[0],reuseTabId);
}
async function openItem(item,reuseTabId=null) {
  if (!selectedProject()) { toast(t('projectNeedFirst'),true); navigate('projects'); return; }
  const targetUrl = item.targetUrl || snapshot.dailyPlan?.targets.find((r) => r.remaining > 0)?.targetUrl;
  session = null;
  await rpc({type:'dailyPlan:selectTarget',projectId:ownerId(),targetUrl,url:item.url});
  const s = makeSession(item,reuseTabId); session = s; resetOutcome(); setCommentEditor('');
  navigate('workspace'); render();
  try {
    const [active] = await chrome.tabs.query({active:true,currentWindow:true});
    const response = reuseTabId && active?.id === reuseTabId
      ? await rpc({type:'pub:navigate',url:item.url,refDomain:item.targetDomain,expectedTabId:reuseTabId,operationId:s.operationId},{signal:s.controller.signal})
      : await rpc({type:'pub:openResource',url:item.url,refDomain:item.targetDomain,operationId:s.operationId},{signal:s.controller.signal});
    if (!live(s)) return;
    s.tabId = response.tabId || reuseTabId;
    s.previousUrl = response.previousUrl || '';
    s.previousDocumentId = response.previousDocumentId || '';
    if (snapshot.settings.hasKey) void prepareResource(s);
    else { s.status = t('keyBeforePrepare'); renderWorkspace(); }
  } catch(e) { if (live(s)) { s.status=e.message;s.error=true;renderWorkspace(); } }
}
async function waitPageUsable(s, preserveDocument = false) {
  const started = Date.now();
  while (live(s) && Date.now() - started < LIMITS.publishReadyTimeoutMs) {
    try {
      const response = await rpc({type:'pub:ready',expectedTabId:s.tabId,previousUrl:s.previousUrl,previousDocumentId:s.previousDocumentId},{signal:s.controller.signal,timeout:LIMITS.publishProbeTimeoutMs});
      if (!live(s)) return false;
      if (response.ready && response.url) {
        if(preserveDocument && (response.documentId!==s.documentId || response.url.split('#')[0]!==s.pageUrl.split('#')[0]))
          throw Object.assign(new Error(t('reviewPageChanged')),{code:'page_changed'});
        if (s.documentId && s.documentId !== response.documentId) {
          s.manual = {}; s.dirty = false; s.lastComment = ''; setCommentEditor('');
        }
        s.documentId = response.documentId || ''; s.pageUrl = response.url; return true;
      }
    } catch(e) { if (e.name==='AbortError' || e.code==='page_changed') throw e; }
    if (!live(s)) return false;
    s.status=t('loadingSkippable',{seconds:Math.floor((Date.now()-started)/1000)});renderWorkspace();
    await abortable(new Promise((resolve)=>setTimeout(resolve,LIMITS.publishReadyPollMs)),s.controller.signal);
  }
  if (live(s)) throw new Error(t('pageNotReady'));
  return false;
}
async function prepareResource(s,onlyStep=null,resumeAfterReview=false) {
  if (!s || s.busy || transitionBusy || submitting()) return;
  if (onlyStep !== 'checkForm' && !snapshot.settings.hasKey) return chrome.runtime.openOptionsPage();
  if (s.controller.signal.aborted) { s.controller=new AbortController();s.operationId=crypto.randomUUID(); }
  s.busy=true;s.error=false;s.dirty=false;renderWorkspace();
  try {
    if (!await waitPageUsable(s,resumeAfterReview) || !live(s)) return;
    const steps = resumeAfterReview ? resumePublishSteps(s.manual) : missingPublishSteps(s.manual, onlyStep);
    for (let index = 0; index < steps.length; index++) {
      let step = steps[index];
      if (step === 'fill' && s.manual.formKind !== 'profile' && !s.manual.manualCommentOnly && !s.manual.comment) { steps.splice(index, 0, 'genComment'); step = 'genComment'; }
      if (!live(s)) return;
      if (s.manual.formKind === 'profile' && ['summarize', 'genComment'].includes(step)) continue;
      if (s.manual.manualCommentOnly && ['summarize','genComment'].includes(step) && !onlyStep) continue;
      s.status=t(({checkForm:'asstCheckingForm',summarize:'asstSummarizing',genComment:'asstGenerating',detectForm:'asstDetecting',prepareIdentity:'preparingPublishIdentity',fill:'asstFilling'})[step]);
      renderWorkspace();
      const response=await rpc({type:'pub:step',step,expectedTabId:s.tabId,expectedUrl:s.pageUrl,
        operationId:s.operationId,sourceUrl:s.item.url,expectedProjectId:s.projectId,expectedTargetUrl:s.targetUrl,expectedDocumentId:s.documentId},{signal:s.controller.signal,timeout:LIMITS.publishFormWaitMs+(snapshot.settings.aiTimeoutMs || 20000)*4+30000});
      if (!live(s)) return;
      await rpc({type:'getSnapshot'},{signal:s.controller.signal});
      if (!live(s)) return;
    }
    if (live(s)) s.status=t(s.manual.manualCommentOnly ? 'identityFilledManualComment' : onlyStep && onlyStep!=='fill'?'stepFinished':'preparedForReview');
  } catch(e) {
    if (live(s)) {
      if (e.code === 'page_changed') { s.manual = {}; s.dirty = false; s.lastComment = ''; setCommentEditor(''); }
      s.error=true;s.status=e.message;
      if (localBatchId) { localBatchId=''; await rpc({type:'pub:stopBatch'}).catch(() => {}); }
    }
  } finally { if (session===s) {s.busy=false;renderWorkspace();} }
  if (live(s) && !s.error && (!onlyStep || onlyStep === 'fill')) await armSubmission(s);
}
async function armSubmission(s) {
  if (s.manual.manualCommentOnly) { if(localBatchId){localBatchId='';await rpc({type:'pub:stopBatch'}).catch(()=>{});}return; }
  if (!live(s) || view !== 'workspace' || !localBatchId || snapshot.publishBatch?.id !== localBatchId || !snapshot.publishBatch.active) return;
  try {
    s.status = t(snapshot.publishBatch.mode === 'auto' ? 'submissionWaiting' : 'submissionArmed'); renderWorkspace();
    await rpc({type:'pub:armSubmission',batchId:localBatchId,tabId:s.tabId,operationId:s.operationId},{timeout:20000});
    await rpc({type:'getSnapshot'});
  } catch(e) { if (live(s)) {s.error=true;s.status=e.message;} localBatchId='';render(); }
}
async function handleSubmission() {
  const s=session, a=currentAttempt();
  if (!s || !a || a.operationId !== s.operationId || view !== 'workspace') return;
  if (a.state === 'submitting') { s.status=t(a.mode==='manual'?'manualConfirmation':'submissionWaiting');renderWorkspace();return; }
  if (['unknown','failed'].includes(a.state)) {s.status=a.reason;s.error=true;renderWorkspace();return;}
  if (a.state !== 'confirmed' || s.handledAttempt === a.id) return;
  s.handledAttempt=a.id;s.status=t('submissionConfirmed');renderWorkspace();
  if (a.mode === 'manual' || !localBatchId || a.batchId !== localBatchId || !snapshot.publishBatch?.active || transitionBusy) return;
  const [active]=await chrome.tabs.query({active:true,currentWindow:true});
  if (session!==s) return;
  if (active?.id!==s.tabId) {await rpc({type:'pub:stopBatch'});localBatchId='';s.status=t('batchReturnToTab');render();return;}
  transitionBusy=true;
  try {
    await cancelCurrent();
    if (session!==s) return;
    session=null;resetOutcome();transitionBusy=false;await nextResource(s.tabId);
  } catch(e) {toast(e.message,true);await rpc({type:'pub:stopBatch'}).catch(()=>{});localBatchId='';}
  finally {transitionBusy=false;render();}
}
async function startBatch() {
  if (batchStarting || submitting() || session?.busy) return;
  batchStarting=true;
  const mode=$('#publish-mode').value, limit=snapshot.dailyPlan?.remaining || 0;
  try {
    await rpc({type:'pub:startBatch',mode,limit});localBatchId=snapshot.publishBatch.id;
    if (!session || currentAttempt()?.state === 'confirmed' || !snapshot.dailyPlan?.targets.some((r) => r.targetUrl === session.targetUrl && r.remaining > 0)) {
      const reuse=session?.tabId;await cancelCurrent();session=null;await nextResource(reuse);
    } else await prepareResource(session);
  } catch(e) {toast(e.message,true);localBatchId='';await rpc({type:'pub:stopBatch'}).catch(()=>{});}
  finally {batchStarting=false;render();}
}
async function skipOrInvalidate(invalid=false, failed=false) {
  const s=session;
  if (!s || transitionBusy || (submitting() && (!failed || currentAttempt()?.mode === 'auto'))) return;
  transitionBusy=true;renderWorkspace();
  try {
    if (failed) await rpc({type:'project:skip',targetUrl:s.targetUrl,url:s.item.url,status:'failed',note:$('#result-note').value.trim()});
    await cancelCurrent();
    if (invalid) {
      await rpc({type:'deleteLibraryResource',url:s.item.url});
    } else if (!failed) await rpc({type:'project:skip',targetUrl:s.targetUrl,url:s.item.url});
    if (session!==s) return;
    session=null;resetOutcome();transitionBusy=false;
    await nextResource(s.tabId);
    if (view==='library') await loadLibrary();
  } catch(e) { if (session===s) {s.status=e.message;s.error=true;} toast(e.message,true); }
  finally {transitionBusy=false;render();}
}
async function saveAndNext() {
  const s=session;
  if (!s || s.busy || transitionBusy || (submitting() && currentAttempt()?.mode === 'auto')) return;
  const note=$('#result-note').value.trim();
  transitionBusy=true;renderWorkspace();
  try {
      const [active]=await chrome.tabs.query({active:true,currentWindow:true});
      if (active?.id!==s.tabId) throw new Error(t('returnToResource'));
      await rpc({type:'pub:markSubmitted',resourceUrl:s.item.url,expectedTabId:s.tabId,expectedProjectId:s.projectId,expectedTargetUrl:s.targetUrl,
        domain:s.item.targetDomain || '',note,requirePrepared:false});
      await cancelCurrent();
    if (session!==s) return;
    session=null;resetOutcome();transitionBusy=false;await nextResource(s.tabId);
  } catch(e) {toast(e.message,true);}
  finally {transitionBusy=false;render();}
}
async function chooseQueueResource(url) {
  if (transitionBusy || !session || session.item.url===url) return;
  const item=queue.find((r)=>r.url===url);if(!item)return;
  transitionBusy=true;
  try{const tabId=session.tabId;await cancelCurrent();session=null;transitionBusy=false;await openItem(item,tabId);}
  catch(e){toast(e.message,true);}finally{transitionBusy=false;render();}
}
function openProjectEditor(p=null) {
  editingProjectId=p?.id || '';
  $('#project-dialog-title').textContent=t(p?'projectSettings':'projectNew');
  $('#project-name').value=p?.name || '';$('#project-url').value=p?.targetUrl || '';$('#project-url').readOnly=!!p;
  $('#project-intro').value=p?.siteIntro || '';$('#project-keyword').value=p?.mainKeyword || '';
  $('#project-dialog').showModal();$('#project-name').focus();
}
async function loadDailyEditor(date = localDay()) {
  const request = ++dailyRequest, id = ownerId();
  dailyEditor = null; $('#save-daily-plan').disabled = true; $('#add-daily-target').disabled = true;
  try {
    const response = await rpc({type:'dailyPlan:get',date});
    if (request !== dailyRequest || id !== ownerId() || view !== 'daily') return;
    dailyEditor = { ...response.plan, done: response.progress.done, otherDone: response.progress.otherDone,
      savedSignature:JSON.stringify(normalizeDailyTargets(response.plan.targets,id)) };
    $('#daily-date').value = date;
    renderDailyEditor();
    $('#daily-save-status').textContent = t('dailyPlanLoaded');
  } catch (e) { toast(e.message, true); }
  finally { if (request === dailyRequest) { $('#save-daily-plan').disabled = dailySaving || !dailyEditor; $('#add-daily-target').disabled = !dailyEditor; } }
}
function readDailyTargets() {
  return [...$('#daily-targets').querySelectorAll('.daily-target-row')].map((row) => ({
    targetUrl: row.querySelector('[data-target-url]').value.trim(), count: Number(row.querySelector('[data-target-count]').value),
    anchors: readAnchorPicker(row.querySelector('[data-anchor-kind=anchors]')),
  }));
}
function renderDailyTotal() {
  const total = [...$('#daily-targets').querySelectorAll('[data-target-count]')].reduce((sum, input) => sum + Number(input.value), 0);
  $('#daily-total').textContent = t('dailyPlanTotal',{total,done:dailyEditor?.done || 0});
}
function anchorTags(values) {
  return values.map((text) => `<li data-anchor-value="${esc(text)}"><span>${esc(text)}</span><button type="button" data-remove-anchor aria-label="${esc(t('planRemoveAnchor',{text}))}">×</button></li>`).join('');
}
function anchorPicker(kind, values, index) {
  const id = `anchor-${index}-${kind}`;
  return `<div class="anchor-config anchor-picker" data-anchor-kind="${kind}"><label for="${id}">${t('planAnchors')}</label><ul class="anchor-tags">${anchorTags(values)}</ul><div class="anchor-add"><input id="${id}" data-anchor-input type="text" maxlength="${LIMITS.dailyAnchorMaxLength}" placeholder="${esc(t('planAnchorsPlaceholder'))}"><button type="button" class="text-button" data-add-anchor>${t('planAddAnchor')}</button></div></div>`;
}
function readAnchorPicker(group) {
  return normalizeAnchors([...group.querySelectorAll('[data-anchor-value]')].map((tag) => tag.dataset.anchorValue)
    .concat(group.querySelector('[data-anchor-input]').value.split(/\r?\n/)));
}
function commitAnchorPicker(group, text = group.querySelector('[data-anchor-input]').value) {
  const input = group.querySelector('[data-anchor-input]');
  try {
    const values = normalizeAnchors([...group.querySelectorAll('[data-anchor-value]')].map((tag) => tag.dataset.anchorValue).concat(text.split(/\r?\n/)));
    group.querySelector('.anchor-tags').innerHTML = anchorTags(values);
    input.value = ''; input.focus();
    scheduleDailyPlanSave(true);
  } catch(e) { toast(e.message,true); input.focus(); }
}
function renderDailyEditor() {
  $('#daily-targets').innerHTML = dailyEditor.targets.map((row, index) => {
    const home = projectId(row.targetUrl) === selectedProject().id;
    return `<div class="daily-target-row"><label>${t(home?'homePage':'innerPage')}<input data-target-url type="url" required value="${esc(row.targetUrl)}" ${home?'readonly':''} placeholder="https://example.com/page"></label><label>${t('planCount')}<input data-target-count type="number" required min="0" max="${LIMITS.dailyPlanMaxCount}" step="1" value="${row.count}"></label>${anchorPicker('anchors',row.anchors || [],index)}<p class="scope-hint anchor-config">${t('planAnchorHelp')}</p>${home?'':`<button type="button" class="text-button danger" data-remove-target>${t('removeTarget')}</button>`}</div>`;
  }).join('');
  renderDailyTotal();
}
async function openDailySettings(returnView = 'workspace') {
  try {
    if (!selectedProject()) return;
    await cancelCurrent(); session = null; localBatchId = '';
    await rpc({type:'pub:stopBatch'});
    dailyReturnView = returnView;
    $('#daily-back').textContent = t(returnView === 'projects' ? 'backProjects' : 'backToWorkspace');
    navigate('daily'); await loadDailyEditor();
  } catch (e) { toast(e.message, true); }
}
async function saveDailyPlan(event) {
  event.preventDefault();
  try { await persistDailyPlan(true); await loadQueue(); }
  catch(e) { toast(e.message,true); }
}
function scheduleDailyPlanSave(immediate = false) {
  clearTimeout(dailySaveTimer);
  dailySaveRevision++;
  if (immediate) { void persistDailyPlan().catch(()=>{});return; }
  $('#daily-save-status').textContent = t('dailyPlanSaving');
  dailySaveTimer = setTimeout(()=>{void persistDailyPlan().catch(()=>{});},LIMITS.dailyPlanAutosaveMs);
}
async function persistDailyPlan(showSaved = false) {
  clearTimeout(dailySaveTimer);
  if (!dailyEditor) return;
  const editor = dailyEditor;
  let targets;
  try { targets = normalizeDailyTargets(readDailyTargets(),editor.projectId); }
  catch(e) { $('#daily-save-status').textContent=t('dailyPlanUnsaved',{reason:e.message});throw e; }
  const signature=JSON.stringify(targets);
  if(signature===editor.savedSignature && dailySavePending===0){$('#daily-save-status').textContent=t('dailyPlanSaved');if(showSaved)toast(t('saved'));return;}
  const revision = ++dailySaveRevision;
  dailySavePending++;dailySaving=true;$('#save-daily-plan').disabled=true;
  $('#daily-save-status').textContent=t('dailyPlanSaving');
  const pending=dailySaveQueue.then(()=>rpc({type:'dailyPlan:save',projectId:editor.projectId,date:editor.date,targets}));
  dailySaveQueue=pending.catch(()=>{});
  try {
    await pending;
    editor.savedSignature=signature;
    if(editor===dailyEditor && revision===dailySaveRevision) $('#daily-save-status').textContent=t('dailyPlanSaved');
    if(showSaved)toast(t('saved'));
  }catch(e){if(editor===dailyEditor && revision===dailySaveRevision)$('#daily-save-status').textContent=t('dailyPlanUnsaved',{reason:e.message});throw e;}
  finally {dailySavePending--;dailySaving=dailySavePending>0;$('#save-daily-plan').disabled=dailySaving || !dailyEditor;}
}
async function saveProject(event) {
  event.preventDefault();if(projectSaving)return;projectSaving=true;$('#save-project').disabled=true;
  $('#save-project-daily').disabled=true;
  const openDaily = event.submitter?.id === 'save-project-daily';
  const wasEditing = !!editingProjectId;
  try {
    await cancelCurrent();session=null;
    const response=await rpc({type:editingProjectId?'updateProject':'saveProject',id:editingProjectId,
      name:$('#project-name').value.trim(),targetUrl:$('#project-url').value.trim(),
      siteIntro:$('#project-intro').value.trim(),mainKeyword:$('#project-keyword').value.trim()});
    $('#project-dialog').close();
    if (openDaily) { await openDailySettings('projects'); }
    else if (wasEditing) { await showProjectList(); }
    else { navigate('workspace');await loadQueue();if (!queue.length) toast(t('addResourceFirst')); }
  }catch(e){toast(e.message,true);}finally{projectSaving=false;$('#save-project').disabled=false;$('#save-project-daily').disabled=false;render();}
}
function resultLabel(r) {return t(({submitted:'resultSubmitted',ok:'resultOk',pending:'resultPending',failed:'resultFailed',skipped:'resultSkipped'})[r.status] || 'resultManual');}
function renderHistory() {
  const rows=snapshot.projectHistory || [];
  $('#history-list').innerHTML=rows.slice(0,historyLimit).map((r)=>`<article class="history-row"><div class="history-head"><span class="badge ${esc(r.status)}">${resultLabel(r)}</span><small>${esc(r.publishedAt || new Date(r.skippedAt).toLocaleDateString())}</small></div><p>${esc(r.url)}</p><p class="meta">${esc(t('currentTarget',{url:r.targetUrl}))}</p>${r.comment?`<p class="meta">${esc(r.comment)}</p>`:''}${['skipped','failed'].includes(r.status)?`<button class="text-button" data-retry="${esc(r.url)}" data-retry-target="${esc(r.targetUrl)}">${t('projectRetry')}</button>`:''}</article>`).join('') || `<div class="empty-state"><p>${t('projectResultsEmpty')}</p></div>`;
  $('#more-history').hidden=rows.length<=historyLimit;
}
function renderScheduledTasks() {
  if (!scheduledData) return;
  const data = scheduledData, scheduler = data.scheduler;
  $('#scheduled-help').textContent = t('scheduledHelp',{minutes:scheduler.periodMinutes,seconds:LIMITS.scheduledTasksRefreshMs/1000});
  const time = (at) => at ? new Date(at).toLocaleString() : t('schedulerNone');
  const alarmKey = scheduler.registered === true ? 'schedulerRegistered' : scheduler.registered === false ? 'schedulerMissing' : 'schedulerUnknown';
  const scan = scheduler.scanning ? t('schedulerScanning') : scheduler.startedAt && !scheduler.finishedAt && !scheduler.error
    ? t('schedulerInterrupted') : t('schedulerScan', {time:time(scheduler.finishedAt)});
  $('#scheduler-status').innerHTML = `<strong>${esc(t(alarmKey))}</strong><p>${esc(t('schedulerWake',{time:time(scheduler.nextWakeAt)}))}</p><p>${esc(scan)}</p>${scheduler.error ? `<p class="daily-warning">${esc(scheduler.error)}</p>` : ''}<p>${esc(t('scheduledSummary',{pending:data.scheduled,due:data.overdue,running:data.running,errors:data.errors}))}</p>`;
  const rows = data.tasks.filter((r) => $('#scheduled-filter').value === 'all' || r.state !== 'completed' || r.error);
  $('#scheduled-list').innerHTML = rows.slice(0,scheduledLimit).map((r) => `<article class="check-row"><strong>${esc(t('scheduledState_'+r.state))} · ${esc(t('scheduledStage_'+r.stage))}</strong><p>${esc(t('scheduledProject',{name:r.projectName}))}</p><p>${esc(r.url)}</p><p class="meta">${esc(t('currentTarget',{url:r.targetUrl}))}</p><p>${esc(r.nextCheckAt ? t('scheduledAt',{time:time(r.nextCheckAt)}) : t('scheduledNoNext'))}</p><p>${esc(t('scheduledLastAttempt',{time:time(r.lastAttemptAt)}))}</p>${r.error ? `<p class="daily-warning">${esc(r.error)}</p>` : ''}</article>`).join('') || `<p class="scope-hint">${esc(t('scheduledEmpty'))}</p>`;
  $('#more-scheduled').hidden = rows.length <= scheduledLimit;
  $('#scheduled-updated').textContent = t('scheduledUpdated',{time:time(data.updatedAt)});
}
async function loadScheduledTasks() {
  if (scheduledLoading) return;
  scheduledLoading = true; $('#refresh-scheduled').disabled = true;
  try { scheduledData = await rpc({type:'scheduledTasks:get'}); renderScheduledTasks(); }
  catch(e) { $('#scheduled-updated').textContent = t('scheduledReadError',{error:e.message}); }
  finally { scheduledLoading = false; $('#refresh-scheduled').disabled = false; }
}
function renderBacklinks() {
  const stats=snapshot.backlinkStats || {total:0,domains:0,dofollow:0,hidden:0};
  $('#backlink-stats').innerHTML=[['checkTotal',stats.total],['checkDomains',stats.domains],['checkDofollow',stats.dofollow],['checkHidden',stats.hidden]]
    .map(([key,n])=>`<span>${esc(t(key,{n}))}</span>`).join('');
  $('#backlink-warning').hidden=stats.total<=LIMITS.backlinkLogWarning;
  $('#cleanup-checks').disabled=exportedCheckTarget!==task().targetUrl;
  if (document.activeElement?.matches('#backlink-list input')) return;
  const records = (snapshot.backlinkRecords || []).filter((r) => $('#check-filter').value !== 'issues' || ['ineffective','removed','unknown'].includes(r.result));
  $('#more-checks').hidden = records.length <= checkLimit;
  $('#backlink-list').innerHTML=records.slice(0,checkLimit).map((r)=>`<article class="check-row" data-url="${esc(r.url)}" data-target="${esc(r.targetUrl)}"><a href="${esc(r.page_url)}" target="_blank" rel="noopener noreferrer">${esc(r.domain)}</a><p>${esc(r.page_url)}</p><p>${esc(t('currentTarget',{url:r.targetUrl}))}</p><p>${esc(t('checkDetails',{published:r.published_at,checked:r.checked_at || t('checkNever')}))}</p><p><strong>${esc(t('checkResult_'+r.result))}</strong> · ${esc(r.rel_type || '—')} · ${t('indexHint')} ${esc(r.page_indexable)}</p>${r.error?`<p class="daily-warning">${esc(r.error)}</p>`:''}${r.nextCheckAt?`<p>${esc(t('checkNext',{time:new Date(r.nextCheckAt).toLocaleString()}))}</p>`:''}<input type="text" value="${esc(r.note)}" aria-label="${esc(t('resultNoteLabel'))}" maxlength="2000"><div class="action-row"><button class="text-button" data-check-action="recheck">${t('checkAgain')}</button><button class="text-button" data-check-action="site">${t('checkSite')}</button><button class="text-button" data-check-action="note">${t('checkNote')}</button>${r.inLibrary && ['ineffective','removed'].includes(r.result)?`<button class="text-button danger" data-check-action="delete">${t('deleteResource')}</button>`:''}</div></article>`).join('') || `<p class="scope-hint">${t('projectResultsEmpty')}</p>`;
}
function renderCollection() {
  const c=snapshot.collect,busy=c.status!=='idle' || !!c.snowball?.enabled;
  $('#start-collect').textContent=t(busy && c.mode==='collect'?'stopCollect':'collectLinks');
  $('#start-analysis').textContent=t(busy && c.mode==='analyze'?'stopCollect':'analyzePages');
  $('#start-collect').disabled=busy && c.mode!=='collect';$('#start-analysis').disabled=busy && c.mode!=='analyze';
  $('#collect-status').textContent=busy?t(c.phase || 'phaseCapturing'):t('collectionFlow');
  $('#collect-counts').innerHTML=[['stat_discovered',c.discovered],['stat_analyzed',c.analyzed],['stat_queued',c.queued],['stat_matched',c.matched]].map(([key,value])=>`<span>${t(key)} ${value || 0}</span>`).join('');
  $('#scan-seeds').textContent=t(busy && c.mode==='seeds'?'stopCollect':'scanSeeds');$('#scan-seeds').disabled=busy && c.mode!=='seeds';
}
function renderLogs() {
  $('#log-enabled').checked=snapshot.settings.logEnabled;
  $('#log-list').innerHTML=snapshot.logs.map((r)=>`<article class="log-row ${esc(r.level)}"><span class="meta">${fmtTime(r.t)} · ${esc(r.src)}</span><p>${esc(r.msg)}</p></article>`).join('') || `<p>${t('noLogs')}</p>`;
}
function download(content,filename,type='text/csv;charset=utf-8') {
  const url=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function importResources() {
  const file=$('#import-file').files[0];$('#import-file').value='';if(!file)return;
  try {
    let parsed;
    if (/\.json$/i.test(file.name)) {
      let data;
      try { data=JSON.parse((await file.text()).replace(/^\uFEFF/, '')); } catch { throw new Error(t('importJsonInvalid')); }
      try { parsed=mapResourceJson(data); } catch(e) { throw new Error(t(e.message)); }
    } else {
      const rows=/\.xlsx$/i.test(file.name)?await(await import('../lib/xlsx.js')).readXlsxRows(await file.arrayBuffer()):parseDelimited(await file.text());
      parsed=mapResourceRows(rows);
    }
    if(!parsed.resources.length)throw new Error(t('importEmpty'));
    const response=await rpc({type:'importResources',rows:parsed.resources});
    toast(t('importDone',{n:response.imported,skipped:parsed.skipped+parsed.duplicates}));libraryLimit=60;navigate('library');
  }catch(e){toast(e.message,true);}
}
async function refreshActiveTab() {
  [activeTab]=await chrome.tabs.query({active:true,currentWindow:true}).catch(()=>[]);
}
function bind() {
  $('#body-link-enabled').onchange = async () => {
    const s=session; if (!s) return;
    const enabled=$('#body-link-enabled').checked;
    $('#body-link-enabled').disabled=true;
    try {
      await rpc({type:'pub:setBodyLink',enabled,expectedTabId:s.tabId,resourceUrl:s.pageUrl,targetUrl:s.targetUrl});
      if (session===s) { localBatchId='';s.dirty=false;s.lastComment='';setCommentEditor('');s.status=t('bodyLinkChanged');renderWorkspace(); }
    } catch(e) { toast(e.message,true);renderWorkspace(); }
  };

  $('#daily-plan-button').onclick = () => openDailySettings();
  $('#daily-back').onclick = async () => { try {await persistDailyPlan();if (dailyReturnView === 'projects') { await showProjectList(); } else { navigate('workspace'); await loadQueue(); }}catch(e){toast(e.message,true);} };
  $('#daily-date').onchange = async () => { const date=$('#daily-date').value;try{await persistDailyPlan();await loadDailyEditor(date);}catch(e){$('#daily-date').value=dailyEditor?.date || '';toast(e.message,true);} };
  $('#daily-plan-form').onsubmit = saveDailyPlan;
  $('#daily-targets').oninput = () => {renderDailyTotal();scheduleDailyPlanSave();};
  $('#daily-targets').onclick = (event) => {
    const add = event.target.closest('[data-add-anchor]'), remove = event.target.closest('[data-remove-anchor]');
    if (add) { commitAnchorPicker(add.closest('[data-anchor-kind]')); return; }
    if (remove) { const group=remove.closest('[data-anchor-kind]'); remove.closest('[data-anchor-value]').remove(); group.querySelector('[data-anchor-input]').focus(); scheduleDailyPlanSave(true);return; }
    const button = event.target.closest('[data-remove-target]');
    if (button) { button.closest('.daily-target-row').remove(); renderDailyTotal(); scheduleDailyPlanSave(true); }
  };
  $('#daily-targets').onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && event.target.matches('[data-anchor-input]')) {
      event.preventDefault(); commitAnchorPicker(event.target.closest('[data-anchor-kind]'));
    }
  };
  $('#daily-targets').onpaste = (event) => {
    if (!event.target.matches('[data-anchor-input]')) return;
    const text = event.clipboardData.getData('text/plain');
    if (!/[\r\n]/.test(text)) return;
    event.preventDefault();
    const input=event.target;
    commitAnchorPicker(input.closest('[data-anchor-kind]'),input.value.slice(0,input.selectionStart)+text+input.value.slice(input.selectionEnd));
  };
  $('#add-daily-target').onclick = () => { if (!dailyEditor) return; try { dailyEditor.targets = [...readDailyTargets(),{targetUrl:'',count:1}]; renderDailyEditor(); $('#daily-targets .daily-target-row:last-child input').focus(); } catch(e) { toast(e.message,true); } };
  $('#start-batch').onclick=startBatch;
  $('#stop-batch').onclick=async()=>{localBatchId='';try{await rpc({type:'pub:stopBatch'});render();}catch(e){toast(e.message,true);}};
  $('#dock-stop-batch').onclick=()=>$('#stop-batch').click();
  $('#publish-mode').onchange=async()=>{
    try{await rpc({type:'setSettings',patch:{publishMode:$('#publish-mode').value}});}catch(e){toast(e.message,true);}
  };
  $('#check-filter').onchange = () => { checkLimit=60;renderBacklinks(); };
  $('#more-checks').onclick = () => { checkLimit+=60;renderBacklinks(); };
  $('#scheduled-tasks').onclick=()=>{scheduledLimit=60;$('#scheduled-dialog').showModal();void loadScheduledTasks();};
  $('#refresh-scheduled').onclick=()=>{void loadScheduledTasks();};
  $('#scheduled-filter').onchange=()=>{scheduledLimit=60;renderScheduledTasks();};
  $('#more-scheduled').onclick=()=>{scheduledLimit+=60;renderScheduledTasks();};
  $('#show-backlinks').onclick=()=>{renderBacklinks();$('#backlinks-dialog').showModal();};
  $('#export-checks').onclick=async()=>{try{const r=await rpc({type:'backlink:export'});const name=host(task().targetUrl).replace(/\.[^.]+$/,'') || 'project';const date=new Date();const stamp=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('');download(r.csv,`${name}-backlinks-${stamp}.csv`);exportedCheckTarget=task().targetUrl;renderBacklinks();}catch(e){toast(e.message,true);}};
  $('#cleanup-checks').onclick=async()=>{try{await rpc({type:'backlink:cleanup'});exportedCheckTarget='';renderBacklinks();}catch(e){toast(e.message,true);}};
  $('#backlink-list').onclick=async(e)=>{const b=e.target.closest('[data-check-action]'),row=b?.closest('.check-row');if(!row)return;
    b.disabled=true;
    try{
      if(b.dataset.checkAction==='site')await chrome.tabs.create({url:siteQuery(row.dataset.url)});
      else if(b.dataset.checkAction==='recheck'){await rpc({type:'backlink:recheck',url:row.dataset.url,targetUrl:row.dataset.target});toast(t('checkQueued'));}
      else if(b.dataset.checkAction==='delete'){await rpc({type:'deleteLibraryResource',url:row.dataset.url});await loadQueue();renderBacklinks();toast(t('saved'));}
      else {await rpc({type:'backlink:note',url:row.dataset.url,targetUrl:row.dataset.target,note:row.querySelector('input').value});toast(t('saved'));}
    }catch(err){toast(err.message,true);}finally{b.disabled=false;}
  };
  $('#navigation').addEventListener('click',async(e)=>{const b=e.target.closest('[data-view]');if(!b)return;try{if(view==='daily')await persistDailyPlan();if(b.dataset.view==='projects')await showProjectList();else navigate(b.dataset.view);}catch(err){toast(err.message,true);}});
  document.querySelectorAll('[data-go]').forEach((b)=>b.addEventListener('click',()=>navigate(b.dataset.go)));
  document.querySelectorAll('[data-close]').forEach((b)=>b.addEventListener('click',()=>$('#'+b.dataset.close).close()));
  $('#switch-project').onclick=()=>{void showProjectList();};
  $('#new-project').onclick=()=>openProjectEditor();$('#project-settings').onclick=()=>openProjectEditor(selectedProject());
  $('#project-form').onsubmit=saveProject;
  $('#project-list').onclick=(e)=>{const edit=e.target.closest('[data-edit-project]');if(edit){const p=snapshot.projects?.find((row)=>row.id===edit.dataset.editProject);if(p)openProjectEditor(p);return;}const b=e.target.closest('[data-project]');if(b)void enterProject(b.dataset.project);};
  $('#start-project').onclick=()=>nextResource().catch((e)=>toast(e.message,true));
  $('#upcoming').onclick=(e)=>{const b=e.target.closest('[data-queue]');if(b)void chooseQueueResource(b.dataset.queue);};
  $('#prepare').onclick=()=>prepareResource(session);
  $('#comment-review-continue').onclick=async()=>{
    const s=session;if(!s || s.busy || transitionBusy || submitting())return;
    transitionBusy=true;renderWorkspace();
    try {
      await rpc({type:'pub:acceptCommentReview',expectedTabId:s.tabId,resourceUrl:s.pageUrl,targetUrl:s.targetUrl,expectedDocumentId:s.documentId,fingerprint:s.manual.commentReview?.fingerprint});
      if(session!==s)return;
      localBatchId='';s.error=false;s.lastComment='';s.status=t('commentReviewResuming');setCommentEditor('');
      s.controller=new AbortController();s.operationId=crypto.randomUUID();
      transitionBusy=false;await prepareResource(s,null,true);
    }catch(e){toast(e.message,true);}finally{transitionBusy=false;renderWorkspace();}
  };
  $('#comment-review-skip').onclick=()=>skipOrInvalidate();
  $('#cancel-prepare').onclick=async()=>{const s=session;try{await cancelCurrent();if(session===s){session={...s,controller:new AbortController(),operationId:crypto.randomUUID(),busy:false,status:t('preparationStopped')};renderWorkspace();}}catch(e){toast(e.message,true);}};
  $('#skip-next').onclick=()=>skipOrInvalidate();$('#invalidate-resource').onclick=()=>skipOrInvalidate(true);$('#save-next').onclick=saveAndNext;
  $('#record-failure').onclick=()=>skipOrInvalidate(false,true);
  $('#comment-editor').onpaste=(event)=>{
    event.preventDefault();
    const selection=window.getSelection();
    if (!selection.rangeCount || !$('#comment-editor').contains(selection.anchorNode)) return;
    const range=selection.getRangeAt(0),text=document.createTextNode(event.clipboardData.getData('text/plain'));
    range.deleteContents();range.insertNode(text);range.setStartAfter(text);range.collapse(true);
    selection.removeAllRanges();selection.addRange(range);
    if(session)session.dirty=true;
  };
  $('#comment-editor').oninput=()=>{if(session)session.dirty=true;$('#copy-comment').disabled=!getCommentEditor();};
  $('#copy-comment').onclick=()=>navigator.clipboard.writeText(getCommentEditor()).then(()=>toast(t('copied'))).catch((e)=>toast(e.message,true));
  $('#identity-fields').onclick=(e)=>{const b=e.target.closest('[data-copy]');if(b)void navigator.clipboard.writeText(b.dataset.copy).then(()=>toast(t('copied')));};
  $('#retry-menu-button').onclick=()=>{$('#retry-menu').hidden=!$('#retry-menu').hidden;$('#retry-menu-button').setAttribute('aria-expanded',String(!$('#retry-menu').hidden));};
  $('#retry-menu').onclick=async(e)=>{const b=e.target.closest('[data-step]'),s=session;if(!b||!s)return;$('#retry-menu').hidden=true;$('#retry-menu-button').setAttribute('aria-expanded','false');try{if(b.dataset.step==='fill'&&s.dirty){await rpc({type:'pub:updateComment',expectedTabId:s.tabId,resourceUrl:s.pageUrl,targetUrl:s.targetUrl,comment:getCommentEditor()});s.dirty=false;}await prepareResource(s,b.dataset.step);}catch(err){toast(err.message,true);}};
  document.addEventListener('click',(e)=>{if(!e.target.closest('.menu-wrap')){$('#retry-menu').hidden=true;$('#retry-menu-button').setAttribute('aria-expanded','false');}});
  document.addEventListener('keydown',(e)=>{if(e.key==='Escape'){$('#retry-menu').hidden=true;$('#retry-menu-button').setAttribute('aria-expanded','false');}});
  for(const name of ['comment','article'])$('#tab-'+name).onclick=()=>{for(const tab of ['comment','article']){$('#tab-'+tab).setAttribute('aria-selected',String(tab===name));$('#content-'+tab).hidden=tab!==name;}};
  $('#add-resource-url').onclick=()=>{$('#add-resource-url-form').reset();$('#add-resource-url-dialog').showModal();$('#new-resource-url').focus();};
  $('#add-resource-url-form').onsubmit=async(e)=>{
    e.preventDefault();
    const button=$('#save-resource-url');if(button.disabled)return;
    button.disabled=true;
    try {
      await rpc({type:'addResourceUrl',url:$('#new-resource-url').value.trim()});
      $('#add-resource-url-dialog').close();
      $('#resource-search').value='';$('#resource-filter').value='unverified';$('#resource-requirement').value='all';
      libraryLimit=60;await loadLibrary();if(selectedProject())await loadQueue();toast(t('saved'));
    }catch(error){toast(error.code?t(error.code):error.message,true);}
    finally{button.disabled=false;}
  };
  $('#resource-annotations-form').onsubmit=saveResourceAnnotations;
  $('#annotate-current').onclick=()=>session && openResourceAnnotations(session.item.url);
  $('#open-resource').onclick=async()=>{if(!session)return;try{const tab=await chrome.tabs.get(session.tabId);await chrome.tabs.update(tab.id,{active:true});}catch{toast(t('resourceTabClosed'),true);}};
  $('#locate-link').onclick=async()=>{const s=session;if(!s)return;try{await chrome.scripting.executeScript({target:{tabId:s.tabId,frameIds:[0]},files:['content/publisher.js'],injectImmediately:true});const [r]=await chrome.scripting.executeScript({target:{tabId:s.tabId,frameIds:[0]},func:(domain)=>window.__BCM_PUB__?.locateLink({domain}),args:[$('#locate-domain').value.trim()],injectImmediately:true});toast(r.result?.ok?t('asstLocated',{n:r.result.index,m:r.result.total}):t('asstNoLink'));}catch(e){toast(e.message,true);}};
  $('#resource-requirement').onchange=()=>{libraryLimit=60;renderLibrary();};
  $('#resource-search').oninput=()=>{libraryLimit=60;renderLibrary();};$('#resource-filter').onchange=()=>{libraryLimit=60;renderLibrary();};$('#more-resources').onclick=()=>{libraryLimit+=60;renderLibrary();};
  $('#resource-list').onclick=async(e)=>{const b=e.target.closest('button');if(!b)return;try{
    if(b.dataset.annotate){await openResourceAnnotations(b.dataset.annotate);return;}
    if(b.dataset.preview){await chrome.tabs.create({url:b.dataset.preview});return;}
    if(b.dataset.deleteResource){b.disabled=true;await rpc({type:'deleteLibraryResource',url:b.dataset.deleteResource});await loadLibrary();await loadQueue();return;}
    if(b.dataset.use){const item=library.find((r)=>r.url===b.dataset.use);if(!selectedProject()){toast(t('projectNeedFirst'),true);navigate('projects');return;}await cancelCurrent();session=null;await loadQueue();await openItem(item);}
    if(b.dataset.toggleResource){const url=b.dataset.toggleResource,same=library.filter((r)=>r.url===url);b.disabled=true;await rpc({type:'setLibraryEnabled',keys:same.map((r)=>[r.targetDomain,r.url]),enabled:same.some((r)=>!r.enabled)});await loadLibrary();await loadQueue();}
  }catch(err){toast(err.message,true);}finally{renderLibrary();}};
  $('#import-resources').onclick=()=>$('#import-file').click();$('#import-file').onchange=importResources;
  $('#export-resources').onclick=()=>download(toCSV(library),'resources.csv');
  $('#start-collect').onclick=async()=>{try{const c=snapshot.collect;if(c.status!=='idle'||c.snowball?.enabled)await rpc({type:'stopCollect'});else await rpc({type:'startCollect',domain:$('#collect-domain').value.trim(),provider:'semrush',snowball:$('#snowball-enabled').checked,maxDepth:Number($('#snowball-depth').value)});}catch(e){toast(e.message,true);}};
  $('#start-analysis').onclick=async()=>{try{await rpc({type:snapshot.collect.status!=='idle'?'stopCollect':'startAnalysis'});}catch(e){toast(e.message,true);}};
  $('#scan-seeds').onclick=async()=>{try{await rpc({type:snapshot.collect.status!=='idle'?'stopCollect':'scanLibrarySeeds'});}catch(e){toast(e.message,true);}};
  $('#collect-options').onclick=()=>{const s=snapshot.settings;$('#delay-min').value=s.pageDelayMinMs/1000;$('#delay-max').value=s.pageDelayMaxMs/1000;$('#min-ascore').value=s.minAscore;$('#collect-dialog').showModal();};
  $('#save-collect-options').onclick=async()=>{try{await rpc({type:'setSettings',patch:{pageDelayMinMs:Number($('#delay-min').value)*1000,pageDelayMaxMs:Number($('#delay-max').value)*1000,minAscore:Number($('#min-ascore').value)}});$('#collect-dialog').close();}catch(e){toast(e.message,true);}};
  $('#export-backlinks').onclick=async()=>{try{const r=await rpc({type:'getBacklinksCsv'});download(r.csv,'backlinks.csv');}catch(e){toast(e.message,true);}};
  $('#add-current-resource').onclick=async()=>{try{await rpc({type:'pub:addResource',domain:$('#manual-domain').value.trim()});toast(t('saved'));navigate('library');}catch(e){toast(e.message,true);}};
  $('#show-history').onclick=()=>{historyLimit=60;renderHistory();$('#history-dialog').showModal();};$('#more-history').onclick=()=>{historyLimit+=60;renderHistory();};
  $('#history-list').onclick=async(e)=>{const b=e.target.closest('[data-retry]');if(!b)return;try{await rpc({type:'project:retry',targetUrl:b.dataset.retryTarget,url:b.dataset.retry});await loadQueue();}catch(err){toast(err.message,true);}};
  $('#settings').onclick=()=>chrome.runtime.openOptionsPage();$('#activity').onclick=()=>$('#logs-dialog').showModal();$('#reload').onclick=async()=>{try{if(view==='daily')await persistDailyPlan();await dailySaveQueue;chrome.runtime.reload();}catch(e){toast(e.message,true);}};
  $('#copy-logs').onclick=()=>navigator.clipboard.writeText(snapshot.logs.map((r)=>`${fmtTime(r.t)} [${r.src}] ${r.msg}`).join('\n')).then(()=>toast(t('copied')));
  $('#clear-logs').onclick=()=>rpc({type:'clearLogs'}).catch((e)=>toast(e.message,true));$('#log-enabled').onchange=()=>rpc({type:'setSettings',patch:{logEnabled:$('#log-enabled').checked}}).catch((e)=>toast(e.message,true));
  $('#language').onchange=()=>rpc({type:'setSettings',patch:{language:$('#language').value}}).then(()=>renderLibrary()).catch((e)=>toast(e.message,true));
}
async function init() {
  bind();
  chrome.runtime.onMessage.addListener((msg)=>{if(msg.type==='stateChanged')acceptSnapshot(msg.snapshot);});
  chrome.tabs.onActivated.addListener(()=>{void refreshActiveTab();});
  chrome.tabs.onUpdated.addListener((id,info)=>{if(session?.tabId===id && info.url) session.loadingUrl=info.url;});
  // 面板重新打开必须显式开始，避免重载后自动点击网页。
  try{await rpc({type:'pub:stopBatch'});await rpc({type:'getSnapshot'});await refreshActiveTab();navigate('projects');}
  catch(e){toast(e.message,true);}
}
window.addEventListener('pagehide',()=>{void chrome.runtime.sendMessage({type:'pub:stopBatch'}).catch(()=>{});});
setInterval(()=>{if(session && currentAttempt() && ['armed','submitting'].includes(currentAttempt().state))void rpc({type:'getSnapshot'}).catch(()=>{});},2000);
setInterval(()=>{if($('#scheduled-dialog').open)void loadScheduledTasks();},LIMITS.scheduledTasksRefreshMs);
void init();
