/* =========================================================
   Python 课练 · 教-学-评三端系统主逻辑（安全加固版）
   修复范围：H01–H06, M01–M08
   ========================================================= */

const ICON = (id, cls = 'ic') => `<svg class="${cls}"><use href="#${id}"/></svg>`;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const narrowScreen = matchMedia('(max-width: 980px)');
let mobileReviewId = null;
let aiChatPending = false;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(val) {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function formatClock(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mi}:${ss}`;
}

const ROLE_META = {
  student: {
    label: '学生',
    tag: '学生端',
    hint: '学生身份：查看已发布任务、提交代码、查看教师最终成绩与课程知识库辅导',
    defaultView: 's-home',
    nav: [
      { view: 's-home', label: '首页' },
      { view: 's-tasks', label: '课程任务' },
      { view: 's-workspace', label: '答题工作台' },
      { view: 's-feedback', label: '评价反馈' },
      { view: 's-profile', label: '学习情况与AI评价' },
    ],
  },
  teacher: {
    label: '教师',
    tag: '教师端',
    hint: '教师身份：创建并发布课程任务、按班级管理学情、分级批量复核并发布最终成绩',
    defaultView: 't-overview',
    nav: [
      { view: 't-overview', label: '教学概览' },
      { view: 't-kb', label: '课程知识库' },
      { view: 't-tasks', label: '任务管理' },
      { view: 't-reviews', label: '待批改复核' },
      { view: 't-portrait', label: 'AI 学情画像' },
      { view: 't-classes', label: '班级概览' },
    ],
  },
  admin: {
    label: '管理员',
    tag: '管理员端',
    hint: '管理员身份（最高权限）：管理全站用户与班级，并统筹任务、复核与知识库',
    defaultView: 'a-overview',
    nav: [
      { view: 'a-overview', label: '系统总览' },
      { view: 'a-users', label: '用户管理' },
      { view: 'a-classes', label: '班级管理' },
      { view: 'a-portrait', label: 'AI 学情画像' },
      { view: 'a-tasks', label: '全站任务监控' },
      { view: 'a-reviews', label: '复核监管' },
      { view: 'a-kb', label: '知识库管理' },
    ],
  },
};

const STUDENT_STATUS = {
  todo: { label: '待完成', cls: 's-todo' },
  review: { label: '待复核', cls: 's-review' },
  passed: { label: '已出分', cls: 's-passed' },
  locked: { label: '已关闭', cls: 's-locked' },
};

const Q_STATUS_BADGE = {
  draft: { label: '草稿', cls: 'q-draft' },
  published: { label: '已发布', cls: 'q-pub' },
  closed: { label: '已关闭', cls: 'q-closed' },
};

/* ---------- M01：分模块状态工厂 ---------- */
function createSectionStatus() {
  return {
    questions: { state: 'idle', error: '', invalidCount: 0 },
    submissions: { state: 'idle', error: '', source: 'server', fallbackReason: '', invalidCount: 0 },
    reviews: { state: 'idle', error: '', invalidCount: 0 },
    users: { state: 'idle', error: '', invalidCount: 0 },
    classes: { state: 'idle', error: '', source: 'server', fallbackReason: '', invalidCount: 0 },
    kbs: { state: 'idle', error: '', invalidCount: 0 },
    docs: { state: 'idle', error: '', invalidCount: 0 },
  };
}

/* ---------- 全局应用状态 ---------- */
const state = {
  selectedLoginRole: 'student',
  user: null,
  syncing: false,
  lastSyncedAt: null,
  sectionStatus: createSectionStatus(),
  questions: [],
  submissions: [],
  pendingReviews: [],
  reviewDetails: new Map(),
  reviewDrafts: new Map(),
  selectedReviewId: null,
  reviewSearch: '',
  reviewTierFilter: 'all',
  reviewClassFilter: 'all',
  selectedBatchReviews: new Set(),
  batchPublishing: false,
  batchPublishErrors: [],
  users: [],
  classes: [],
  userFilterRole: 'all',
  userSearch: '',
  knowledgeBases: [],
  selectedKbId: null,
  documents: [],
  currentTaskId: null,
  currentSubmissionId: null,
  studentFilter: { s: 'all', q: '' },
  pendingPublishQuestionId: null,
  studentEvaluation: null,
  studentEvalRefreshing: false,
  classPortrait: null,
  classPortraitRefreshing: false,
  portraitClassId: null,
  portraitTierFilter: 'all',
};

/* ---------- H03 / M04：会话代次与请求取消管理器 ---------- */
let sessionEpoch = 0;
let syncRevision = 0;
let workspaceRevision = 0;
let feedbackRevision = 0;
let reviewDetailRevision = 0;
let taskSubsRevision = 0;
let kbDocsRevision = 0;
let aiGenRevision = 0;
let displayedWorkspaceTask = null;
let workspaceReadyForSubmit = false;
let submissionPending = false;
let pendingSubmitIdem = null;
const aiChatHtmlByTask = new Map();
const aiTurnsByTask = new Map();
const lastPreviewRunByTask = new Map();
const TAB_SWITCH_THRESHOLD = 2;
const usedAiByTask = new Map();
const tabSwitchCountByTask = new Map();
const attemptTokenByTask = new Map();
const behaviorByTask = new Map();
const lastSafeCodeByTask = new Map();
const burstEventsByTask = new Map();
let lastTabSwitchAt = 0;
let suppressCodeMonitor = false;
let codeComposing = false;
let watermarkObserver = null;

const activeControllers = new Map();
function abortScoped(scope) {
  const prev = activeControllers.get(scope);
  if (prev) {
    try { prev.abort(); } catch { /* ignore */ }
    activeControllers.delete(scope);
  }
}
function newScopedSignal(scope) {
  abortScoped(scope);
  const ctrl = new AbortController();
  activeControllers.set(scope, ctrl);
  return ctrl.signal;
}
function abortAllRequests() {
  for (const ctrl of activeControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  activeControllers.clear();
}
function isSessionAlive(epoch, userId) {
  return epoch === sessionEpoch && Boolean(state.user) && String(state.user.id) === String(userId);
}

/* ---------- 吐司 ---------- */
let toastTimer;
function toast(text) {
  const t = $('#toast');
  if (!t) return;
  $('span', t).textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

/* ---------- H04 / M07：按 origin + userId + taskId 分区的草稿管理 ---------- */
function draftKey(taskId) {
  const origin = PlatformApi.getOrigin();
  const uid = state.user?.id;
  if (!origin || !uid) return null;
  return `${PlatformApi.STORAGE_KEYS.draftPrefix}::${origin}::uid_${uid}::q_${taskId}`;
}

function draftBackupKey(taskId) {
  const origin = PlatformApi.getOrigin();
  const uid = state.user?.id;
  if (!origin || !uid) return null;
  return `${PlatformApi.STORAGE_KEYS.draftPrefix}_backup::${origin}::uid_${uid}::q_${taskId}`;
}

function attemptStateKey(taskId, originOverride = null, uidOverride = null) {
  const origin = originOverride || PlatformApi.getOrigin();
  const uid = uidOverride ?? state.user?.id;
  if (!origin || !uid) return null;
  return `pyke_attempt_state::${origin}::uid_${uid}::q_${taskId}`;
}

function createFreshAttemptState() {
  return {
    attemptId: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    aiRequested: false,
    aiFailedCount: 0,
    aiHelped: false,
    updatedAt: Date.now(),
  };
}

function loadAttemptState(taskId, originOverride = null, uidOverride = null) {
  const key = attemptStateKey(taskId, originOverride, uidOverride);
  if (key) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.attemptId) {
          const norm = {
            attemptId: String(parsed.attemptId),
            aiRequested: Boolean(parsed.aiRequested),
            aiFailedCount: Number(parsed.aiFailedCount || 0),
            aiHelped: Boolean(parsed.aiHelped),
            updatedAt: Number(parsed.updatedAt || Date.now()),
          };
          if (!originOverride && (uidOverride === null || uidOverride === undefined)) {
            usedAiByTask.set(String(taskId), norm.aiHelped);
          }
          return norm;
        }
      }
    } catch { /* ignore */ }
  }
  const fresh = createFreshAttemptState();
  if (key) {
    try { localStorage.setItem(key, JSON.stringify(fresh)); } catch { /* ignore */ }
  }
  if (!originOverride && (uidOverride === null || uidOverride === undefined)) {
    usedAiByTask.set(String(taskId), false);
  }
  return fresh;
}

function saveAttemptState(taskId, stateObj, originOverride = null, uidOverride = null) {
  const key = attemptStateKey(taskId, originOverride, uidOverride);
  const next = { ...stateObj, updatedAt: Date.now() };
  if (key) {
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* ignore */ }
  }
  if (!originOverride && (uidOverride === null || uidOverride === undefined)) {
    usedAiByTask.set(String(taskId), Boolean(next.aiHelped));
  }
  return next;
}

function hasEffectiveAiHelp(taskId) {
  const att = loadAttemptState(taskId);
  return Boolean(att.aiHelped);
}

function startNewAttemptRound(taskId) {
  const fresh = createFreshAttemptState();
  saveAttemptState(taskId, fresh);
  aiTurnsByTask.delete(String(taskId));
  lastPreviewRunByTask.delete(String(taskId));
  pendingSubmitIdem = null;
  return fresh;
}

function readDraftBackup(taskId) {
  const k = draftBackupKey(taskId);
  if (!k) return null;
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.code === 'string' ? parsed : null;
  } catch { return null; }
}

function writeDraftBackup(taskId, code, attemptState) {
  const k = draftBackupKey(taskId);
  if (!k) return false;
  try {
    localStorage.setItem(k, JSON.stringify({
      code: String(code ?? ''),
      attemptState: attemptState || loadAttemptState(taskId),
      savedAt: Date.now(),
    }));
    return true;
  } catch { return false; }
}

function syncRestoreDraftButton(task) {
  const btn = $('#restoreDraftBtn');
  if (!btn) return;
  const hasBackup = Boolean(task && readDraftBackup(task.id));
  btn.hidden = !hasBackup;
  btn.disabled = !hasBackup;
  btn.setAttribute('aria-hidden', hasBackup ? 'false' : 'true');
  if ($('#edMoreDot')) $('#edMoreDot').hidden = !hasBackup;
}

function loadDraft(task) {
  const key = draftKey(task.id);
  if (key) {
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) return saved;
    } catch { /* ignore */ }
  }
  return task.starter || '# 在此处编写你的 Python 代码\n';
}

function lastDraftMetaKey() {
  const origin = PlatformApi.getOrigin();
  const uid = state.user?.id;
  if (!origin || !uid) return null;
  return `pyke_last_draft_meta::${origin}::uid_${uid}`;
}

function readLastDraftMeta() {
  const k = lastDraftMetaKey();
  if (!k) return null;
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.taskId ? parsed : null;
  } catch { return null; }
}

function saveDraft(taskId, code) {
  const key = draftKey(taskId);
  let ok = false;
  if (key) {
    try {
      localStorage.setItem(key, code);
      ok = true;
      const metaKey = lastDraftMetaKey();
      if (metaKey) {
        const firstLine = String(code || '').split('\n').map(l => l.trim()).find(Boolean) || '';
        localStorage.setItem(metaKey, JSON.stringify({
          taskId: String(taskId),
          savedAt: Date.now(),
          preview: firstLine.slice(0, 80),
        }));
      }
    } catch { ok = false; }
  }
  if ($('#edSaved')) {
    $('#edSaved').textContent = ok
      ? `本机草稿已保存 · ${formatClock()}`
      : '本机草稿保存失败（浏览器存储不可用）';
  }
  return ok;
}

function updateGutter() {
  const ta = $('#codeInput');
  if (!ta) return;
  const lines = (ta.value || '').split('\n').length;
  let out = '';
  for (let i = 1; i <= Math.max(lines, 12); i++) out += `${i}\n`;
  $('#codeGutter').textContent = out;
}

/* ---------- H03：彻底清理内存状态与所有敏感 DOM ---------- */
function closeAllModals() {
  $$('.modal-backdrop.open').forEach(m => closeModal(m.id, false));
}

function clearSensitiveDOM() {
  closeAllModals();
  const clearIds = [
    '#sHeroStats', '#sTodoGrid', '#sHomeFeedback', '#sHomeProgress',
    '#sTaskTable', '#wsDesc', '#wsReq', '#wsSig', '#caseTabs', '#caseBox',
    '#wsRubrics', '#wsLesson', '#wsHist', '#steps', '#subResult', '#aiBody',
    '#sFbContent', '#sProfKpis', '#sProfTaskTable', '#sAiEvaluationMount',
    '#tHeroStats', '#tOverviewPending', '#tOverviewTasks', '#teacherReviewBoard',
    '#tTaskManageTable', '#tKbContainer', '#tClassesContainer', '#tPortraitContainer',
    '#aHeroStats', '#aRoleBreakdown', '#aOverviewPending', '#aUsersTable',
    '#aTaskManageTable', '#adminReviewBoard', '#aKbContainer', '#aClassesContainer', '#aPortraitContainer',
    '#taskSubsBody', '#qCaseRows', '#qRubricRows', '#runOut',
  ];
  for (const sel of clearIds) {
    const el = $(sel);
    if (el) el.innerHTML = '';
  }
  if ($('#codeInput')) {
    $('#codeInput').value = '';
    $('#codeInput').readOnly = true;
  }
  if ($('#aiInput')) $('#aiInput').value = '';
  if ($('#aiIncludeCode')) $('#aiIncludeCode').checked = true;
  if ($('#aiPrivacyNote')) $('#aiPrivacyNote').hidden = false;
}

function resetAppData() {
  sessionEpoch++;
  syncRevision++;
  workspaceRevision++;
  feedbackRevision++;
  reviewDetailRevision++;
  taskSubsRevision++;
  kbDocsRevision++;
  aiGenRevision++;
  abortAllRequests();

  state.lastSyncedAt = null;
  state.sectionStatus = createSectionStatus();
  state.questions = [];
  state.submissions = [];
  state.pendingReviews = [];
  state.reviewDetails.clear();
  state.reviewDrafts.clear();
  state.selectedReviewId = null;
  mobileReviewId = null;
  setAiChatPending(false);
  setMobileNav(false);
  setWorkspacePanel('question');
  state.reviewSearch = '';
  state.reviewTierFilter = 'all';
  state.reviewClassFilter = 'all';
  state.selectedBatchReviews.clear();
  state.batchPublishing = false;
  state.batchPublishErrors = [];
  pendingSubmitIdem = null;
  aiChatHtmlByTask.clear();
  aiTurnsByTask.clear();
  lastPreviewRunByTask.clear();
  usedAiByTask.clear();
  tabSwitchCountByTask.clear();
  attemptTokenByTask.clear();
  behaviorByTask.clear();
  lastSafeCodeByTask.clear();
  burstEventsByTask.clear();
  lastTabSwitchAt = 0;
  if (watermarkObserver) { try { watermarkObserver.disconnect(); } catch { /* ignore */ } watermarkObserver = null; }
  if ($('#wsPrivacyCurtain')) $('#wsPrivacyCurtain').hidden = true;
  if ($('#wsWatermarkLayer')) $('#wsWatermarkLayer').style.backgroundImage = '';
  if ($('#wsChallengeBanner')) {
    $('#wsChallengeBanner').hidden = true;
    $('#wsChallengeBanner').innerHTML = '';
  }
  state.users = [];
  state.classes = [];
  state.userFilterRole = 'all';
  state.userSearch = '';
  state.knowledgeBases = [];
  state.selectedKbId = null;
  state.documents = [];
  state.currentTaskId = null;
  state.currentSubmissionId = null;
  state.pendingPublishQuestionId = null;
  state.studentEvaluation = null;
  state.studentEvalRefreshing = false;
  state.classPortrait = null;
  state.classPortraitRefreshing = false;
  state.portraitClassId = null;
  state.portraitTierFilter = 'all';
  displayedWorkspaceTask = null;
  workspaceReadyForSubmit = false;
  submissionPending = false;
  clearSensitiveDOM();
}

/* ---------- M01：通用区段状态提示渲染 ---------- */
function renderSectionBanner(sec, retryLabel = '重试同步') {
  if (!sec) return '';
  if (sec.state === 'error') {
    return `<div class="state-banner err"><span>加载失败：${esc(sec.error)}</span><button class="btn btn-ghost btn-sm" type="button" data-retry-sync>${esc(retryLabel)}</button></div>`;
  }
  const warnings = [];
  if (sec.source === 'local_fallback' && sec.fallbackReason) warnings.push(sec.fallbackReason);
  if (sec.invalidCount > 0) warnings.push(`已跳过 ${sec.invalidCount} 条缺少合法业务 ID 的异常记录`);
  if (warnings.length) {
    return `<div class="state-banner warn"><span>${esc(warnings.join('；'))}</span></div>`;
  }
  return '';
}

/* =========================================================
   登录门禁与角色守卫
   ========================================================= */
function updateHttpWarn(urlText) {
  const banner = $('#httpWarnBanner');
  if (!banner) return;
  const check = PlatformApi.validateBaseUrl(urlText);
  banner.hidden = !(check.valid && check.isInsecureHttp);
}

function setLoginRole(role) {
  if (!ROLE_META[role]) return;
  state.selectedLoginRole = role;
  $$('[data-login-role]').forEach(btn => {
    const active = btn.dataset.loginRole === role;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#loginRoleHint').textContent = ROLE_META[role].hint;
  $('#loginErr').classList.remove('show');
}

function showLoginScreen(errMsg = '') {
  document.body.classList.add('unauthenticated');
  closeAllModals();
  const baseUrl = PlatformApi.getBaseUrl();
  $('#loginApiBase').value = baseUrl;
  if ($('#apiConfigFold')) $('#apiConfigFold').hidden = !PlatformApi.ALLOW_CUSTOM_API_BASE;
  updateHttpWarn(baseUrl);
  $('#loginUsername').value = '';
  $('#loginPassword').value = '';
  if (errMsg) {
    $('#loginErr').textContent = errMsg;
    $('#loginErr').classList.add('show');
  } else {
    $('#loginErr').classList.remove('show');
  }
}

function enterAuthenticatedShell() {
  document.body.classList.remove('unauthenticated');
  renderNav();
  const roleCfg = ROLE_META[state.user?.role] || ROLE_META.student;
  const currentHash = (location.hash.replace(/^#\/?/, '').split('?')[0]) || '';
  const allowed = roleCfg.nav.map(n => n.view);
  if (!allowed.includes(currentHash)) {
    location.hash = `#/${roleCfg.defaultView}`;
  } else {
    route();
  }
}

function renderNav() {
  const user = state.user;
  if (!user) return;
  const cfg = ROLE_META[user.role] || ROLE_META.student;

  $('#brandRoleTag').textContent = cfg.tag;
  $('#brandHomeLink').href = `#/${cfg.defaultView}`;
  $('#roleNavLinks').innerHTML = cfg.nav
    .map(item => `<a href="#/${item.view}" data-nav="${item.view}">${esc(item.label)}</a>`)
    .join('');

  $('#navAvatar').textContent = (user.username || 'U').slice(0, 1).toUpperCase();
  $('#navUserName').textContent = user.username || '—';
  $('#navUserRole').textContent = `${cfg.label} · ID #${user.id ?? '—'}`;

  $$('.footer-source').forEach(el => {
    el.textContent = `后端服务：${PlatformApi.getOrigin()}`;
  });
}

function updateServerStatusPill() {
  const pill = $('#serverStatusPill');
  if (!pill) return;
  if (state.syncing) {
    pill.textContent = '同步中…';
    pill.classList.remove('live');
    return;
  }
  const hasError = Object.values(state.sectionStatus).some(s => s.state === 'error');
  if (hasError) {
    pill.textContent = '部分接口异常';
    pill.classList.remove('live');
  } else if (state.lastSyncedAt) {
    pill.textContent = `已同步 ${formatClock(state.lastSyncedAt)}`;
    pill.classList.add('live');
  } else {
    pill.textContent = '待同步';
    pill.classList.remove('live');
  }
}

function setMobileNav(open) {
  $('#mainNav').classList.toggle('menu-open', open);
  $('#mobileNavToggle').setAttribute('aria-expanded', String(open));
}

$('#mobileNavToggle').addEventListener('click', () => {
  setMobileNav($('#mobileNavToggle').getAttribute('aria-expanded') === 'false');
});
$('#roleNavLinks').addEventListener('click', e => {
  if (e.target.closest('[data-nav]') && narrowScreen.matches) {
    setMobileNav(false);
    $('#mobileNavToggle').focus();
  }
});
$('#mainNav').addEventListener('keydown', e => {
  if (e.key === 'Escape' && narrowScreen.matches && $('#mainNav').classList.contains('menu-open')) {
    setMobileNav(false);
    $('#mobileNavToggle').focus();
  }
});

function route() {
  if (!state.user || !PlatformApi.getToken()) {
    document.body.classList.add('unauthenticated');
    return;
  }

  const role = state.user.role;
  const cfg = ROLE_META[role] || ROLE_META.student;
  const allowedViews = cfg.nav.map(n => n.view);

  const hash = location.hash.replace(/^#\/?/, '') || cfg.defaultView;
  const [rawName, queryStr] = hash.split('?');
  const viewName = allowedViews.includes(rawName) ? rawName : cfg.defaultView;
  if (rawName !== viewName) {
    location.hash = `#/${viewName}`;
    return;
  }
  const params = new URLSearchParams(queryStr || '');

  $$('.view').forEach(v => v.classList.toggle('active', v.dataset.view === viewName));
  $$('[data-nav]').forEach(a => {
    const current = a.dataset.nav === viewName;
    a.classList.toggle('active', current);
    if (current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  $('#mobileNavCurrent').textContent = cfg.nav.find(item => item.view === viewName).label;
  setMobileNav(false);
  const wasInMobileReviewDetail = mobileReviewId !== null;
  if (viewName !== 't-reviews' && viewName !== 'a-reviews') mobileReviewId = null;

  let preserveScrollOnReviewBack = false;
  if (viewName === 's-workspace') {
    const qid = params.get('qid');
    openWorkspace(qid || state.currentTaskId);
  } else if (viewName === 's-feedback') {
    const sid = params.get('sid');
    renderStudentFeedback(sid || state.currentSubmissionId);
  } else if (viewName === 't-reviews' || viewName === 'a-reviews') {
    const boardSel = viewName === 'a-reviews' ? '#adminReviewBoard' : '#teacherReviewBoard';
    const rid = params.get('rid');
    if (rid) {
      state.selectedReviewId = rid;
      mobileReviewId = rid;
    } else if (narrowScreen.matches) {
      mobileReviewId = null;
      preserveScrollOnReviewBack = wasInMobileReviewDetail;
    }
    renderReviewBoard(boardSel);
    if (preserveScrollOnReviewBack) {
      requestAnimationFrame(() => {
        const row = $('[data-select-review].selected', $(boardSel));
        row?.scrollIntoView({ block: 'center', behavior: 'instant' });
        row?.focus({ preventScroll: true });
      });
    }
  } else if (viewName === 't-kb') {
    renderKbManager('#tKbContainer');
  } else if (viewName === 'a-kb') {
    renderKbManager('#aKbContainer');
  } else if (viewName === 't-classes') {
    renderClassesView('#tClassesContainer', '#tClassesSummary', false);
  } else if (viewName === 'a-classes') {
    renderClassesView('#aClassesContainer', '#aClassesSummary', true);
  } else if (viewName === 's-profile') {
    renderStudentProfile();
    loadStudentEvaluation({ refreshAi: false });
  } else if (viewName === 't-portrait' || viewName === 'a-portrait') {
    const cid = params.get('cid');
    if (cid !== null) state.portraitClassId = cid || null;
    loadClassPortrait({ refreshAi: false, isAdmin: viewName === 'a-portrait' });
  }
  if (!preserveScrollOnReviewBack) window.scrollTo({ top: 0, behavior: 'instant' });
}

window.addEventListener('hashchange', route);

// H03：监听跨标签页登出/登录事件，保持会话一致
window.addEventListener('storage', e => {
  if (e.key !== PlatformApi.STORAGE_KEYS.authEvent || !e.newValue) return;
  try {
    const evt = JSON.parse(e.newValue);
    if (evt.type === 'logout' && state.user) {
      PlatformApi.clearAuth();
      state.user = null;
      resetAppData();
      location.hash = '';
      showLoginScreen('已在其他标签页退出登录，请重新登录');
    }
  } catch { /* ignore */ }
});

/* =========================================================
   按角色同步真实后端数据（M01：显式记录每模块错误与契约状态）
   ========================================================= */
function mergeStudentSubmissionsIntoQuestions() {
  const ordered = PlatformApi.sortSubmissionsDesc(state.submissions);
  state.submissions = ordered;
  const byQ = new Map();
  for (const s of ordered) {
    if (!s.questionId) continue;
    const key = String(s.questionId);
    if (!byQ.has(key)) byQ.set(key, []);
    byQ.get(key).push(s);
  }
  for (const q of state.questions) {
    if (q.backendStatus === 'closed') {
      q.status = 'locked';
      continue;
    }
    const subs = byQ.get(String(q.id));
    if (!subs || !subs.length) {
      q.status = 'todo';
      q.score = '—';
      continue;
    }
    const latest = subs[0]; // M03：已按时间与 ID 显式降序排列
    const latestPublished = subs.find(s => s.published && typeof s.finalScore === 'number') || null;
    if (latest.published) {
      q.status = 'passed';
      q.score = latest.finalScore !== null ? `${latest.finalScore} 分` : '已出分';
    } else if (latestPublished) {
      q.status = 'review';
      q.score = `${latestPublished.finalScore} 分（重交待审）`;
    } else {
      q.status = 'review';
      q.score = '待复核';
    }
  }
}

async function runSectionFetch(sectionKey, fn) {
  state.sectionStatus[sectionKey] = { ...state.sectionStatus[sectionKey], state: 'loading', error: '' };
  try {
    const res = await fn();
    state.sectionStatus[sectionKey] = {
      state: 'ready',
      error: '',
      source: res.source || 'server',
      fallbackReason: res.fallbackReason || '',
      invalidCount: res.invalidCount || 0,
    };
    return res.items;
  } catch (err) {
    if (err?.abortedByCaller) throw err;
    if (err?.status === 401) throw err;
    state.sectionStatus[sectionKey] = {
      state: 'error',
      error: err.message || '请求失败',
      source: 'server',
      fallbackReason: '',
      invalidCount: 0,
    };
    return null;
  }
}

async function syncAllData({ silent = false } = {}) {
  if (!PlatformApi.getToken() || !state.user) return;
  const epoch = sessionEpoch;
  const uid = state.user.id;
  const revision = ++syncRevision;
  const signal = newScopedSignal('sync');
  state.syncing = true;
  updateServerStatusPill();

  try {
    const me = await PlatformApi.getMe({ signal });
    if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;
    state.user = me;
    PlatformApi.setSavedUser(me);

    const role = me.role;
    if (role === 'student') {
      const [questions, submissions, kbs] = await Promise.all([
        runSectionFetch('questions', () => PlatformApi.getQuestions({ signal })),
        runSectionFetch('submissions', () => PlatformApi.getMySubmissions({ signal })),
        runSectionFetch('kbs', () => PlatformApi.getKnowledgeBases({ signal })),
      ]);
      if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;

      if (questions !== null) state.questions = questions.filter(q => q.backendStatus === 'published');
      if (submissions !== null) state.submissions = submissions;
      if (kbs !== null) {
        state.knowledgeBases = kbs;
        if (kbs.length && !kbs.some(k => String(k.id) === String(state.selectedKbId))) {
          state.selectedKbId = kbs[0].id;
        }
      }

      // 仅对未发布提交查询一次真实复核结果
      const pendingSubs = state.submissions.filter(s => !s.published).slice(0, 10);
      await Promise.all(pendingSubs.map(async s => {
        try {
          const res = await PlatformApi.getSubmissionResult(s.id, { signal });
          if (!isSessionAlive(epoch, uid)) return;
          if (res.published) {
            s.published = true;
            s.finalScore = res.finalScore;
            s.teacherFeedback = res.teacherFeedback;
            if (res.testLog) s.testLog = res.testLog;
          }
        } catch { /* ignore individual pending check */ }
      }));

      mergeStudentSubmissionsIntoQuestions();
      if (state.questions.length && !state.questions.some(q => String(q.id) === String(state.currentTaskId))) {
        state.currentTaskId = state.questions[0].id;
      }
      if (state.submissions.length && !state.submissions.some(s => String(s.id) === String(state.currentSubmissionId))) {
        state.currentSubmissionId = state.submissions[0].id;
      }

      if (state.selectedKbId) {
        const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(state.selectedKbId, { signal }));
        if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;
        if (docs !== null) state.documents = docs;
      } else {
        state.documents = [];
        state.sectionStatus.docs = { state: 'ready', error: '', invalidCount: 0 };
      }
    } else if (role === 'teacher' || role === 'admin') {
      const promises = [
        runSectionFetch('questions', () => PlatformApi.getQuestions({ signal })),
        runSectionFetch('reviews', () => PlatformApi.getPendingReviews({ signal })),
        runSectionFetch('kbs', () => PlatformApi.getKnowledgeBases({ signal })),
        runSectionFetch('classes', () => PlatformApi.getClasses({ signal })),
      ];
      if (role === 'admin') {
        promises.push(runSectionFetch('users', () => PlatformApi.getUsers({ signal })));
      } else {
        promises.push(PlatformApi.getUsers({ signal }).then(r => r.items).catch(() => null));
      }
      const [questions, reviews, kbs, classes, users] = await Promise.all(promises);
      if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;

      if (questions !== null) state.questions = questions;
      if (reviews !== null) {
        state.pendingReviews = reviews;
        // 清理已不在待复核队列中的勾选
        const validSet = new Set(reviews.map(r => String(r.reviewId)));
        for (const id of [...state.selectedBatchReviews]) {
          if (!validSet.has(id)) state.selectedBatchReviews.delete(id);
        }
        if (reviews.length && !reviews.some(r => String(r.reviewId) === String(state.selectedReviewId))) {
          state.selectedReviewId = reviews[0].reviewId;
        }
      }
      if (kbs !== null) {
        state.knowledgeBases = kbs;
        if (kbs.length && !kbs.some(k => String(k.id) === String(state.selectedKbId))) {
          state.selectedKbId = kbs[0].id;
        }
      }
      if (classes !== null) state.classes = classes;
      if (users !== null) state.users = users;

      if (state.selectedKbId) {
        const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(state.selectedKbId, { signal }));
        if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;
        if (docs !== null) state.documents = docs;
      } else {
        state.documents = [];
        state.sectionStatus.docs = { state: 'ready', error: '', invalidCount: 0 };
      }
    }

    if (!isSessionAlive(epoch, uid) || revision !== syncRevision) return;
    state.lastSyncedAt = new Date();
    state.syncing = false;
    updateServerStatusPill();
    renderCurrentRoleViews();
    if (!silent) toast('已完成与后端的数据同步');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid) || revision !== syncRevision) return;
    state.syncing = false;
    if (err.status === 401) {
      PlatformApi.clearAuth();
      state.user = null;
      resetAppData();
      showLoginScreen('登录凭证已失效，请重新登录');
    } else {
      updateServerStatusPill();
      toast(`同步异常：${err.message}`);
    }
  }
}

function renderCurrentRoleViews() {
  renderNav();
  const role = state.user?.role;
  if (role === 'student') {
    renderStudentHome();
    renderStudentTasks();
    renderStudentKbSelect();
    initAiWelcome();
    renderStudentProfile();
  } else if (role === 'teacher') {
    renderTeacherOverview();
    renderClassesView('#tClassesContainer', '#tClassesSummary', false);
    renderManageTaskTable('#tTaskManageTable', '#tTasksSummary', false);
    renderReviewBoard('#teacherReviewBoard');
    renderKbManager('#tKbContainer');
  } else if (role === 'admin') {
    renderAdminOverview();
    renderAdminUsers();
    renderClassesView('#aClassesContainer', '#aClassesSummary', true);
    renderManageTaskTable('#aTaskManageTable', '#aTasksSummary', true);
    renderReviewBoard('#adminReviewBoard');
    renderKbManager('#aKbContainer');
  }
  route();
}

/* =========================================================
   一、学生端渲染与交互
   ========================================================= */
function statusTag(s) {
  const cfg = STUDENT_STATUS[s] || STUDENT_STATUS.todo;
  return `<span class="status ${cfg.cls}">${cfg.label}</span>`;
}

function taskLevelBadge(level) {
  return level === 'challenge'
    ? '<span class="level-badge level-challenge" title="挑战任务：要求脱机独立完成，禁止使用 AI 辅助">独立完成</span>'
    : '<span class="level-badge level-basic" title="基础任务：允许使用 AI 学伴辅助">可辅助 AI</span>';
}

function usedAiBadge(usedAi) {
  return usedAi
    ? '<span class="ai-used-badge used" title="过程性记录：本次提交前在站内使用过 AI 辅导">使用过站内 AI 辅导</span>'
    : '<span class="ai-used-badge solo" title="过程性记录：未观察到站内 AI 辅导记录（仅表示站内未求助，不作为独立完成证明）">未观察到站内求助</span>';
}

function clearDraft(taskId) {
  const k = draftKey(taskId);
  if (!k) return;
  try { localStorage.removeItem(k); } catch { /* ignore */ }
}

function clearTaskDraftAndResetEditor(task) {
  if (!task) return;
  const tid = String(task.id);
  clearDraft(task.id);
  pendingSubmitIdem = null;
  if (displayedWorkspaceTask && String(displayedWorkspaceTask.id) === tid) {
    const starter = task.starter || '# 在此处编写你的 Python 代码\n';
    suppressCodeMonitor = true;
    $('#codeInput').value = starter;
    suppressCodeMonitor = false;
    lastSafeCodeByTask.set(tid, starter);
    burstEventsByTask.set(tid, []);
    updateGutter();
    if ($('#edSaved')) $('#edSaved').textContent = '已清空本地草稿，请重新独立编写';
  }
}

function getOrCreateBehavior(taskId) {
  const tid = String(taskId);
  if (!behaviorByTask.has(tid)) {
    behaviorByTask.set(tid, {
      startedAt: Date.now(),
      keyCount: 0,
      backspaceCount: 0,
      lastKeyAt: 0,
      intervals: [],
      pasteBlockedCount: 0,
      burstCount: 0,
      anomalyNotes: [],
    });
  }
  return behaviorByTask.get(tid);
}

function buildBehaviorPayload(taskId) {
  const tid = String(taskId);
  const bm = getOrCreateBehavior(tid);
  const ints = bm.intervals || [];
  let avgMs = null;
  let stdMs = null;
  if (ints.length >= 5) {
    avgMs = ints.reduce((a, b) => a + b, 0) / ints.length;
    const variance = ints.reduce((s, x) => s + (x - avgMs) ** 2, 0) / ints.length;
    stdMs = Math.round(Math.sqrt(variance) * 10) / 10;
    avgMs = Math.round(avgMs * 10) / 10;
  }
  return {
    key_count: bm.keyCount,
    backspace_count: bm.backspaceCount,
    avg_interval_ms: avgMs,
    interval_std_ms: stdMs,
    duration_sec: Math.round(((Date.now() - bm.startedAt) / 1000) * 10) / 10,
    paste_blocked_count: bm.pasteBlockedCount,
    burst_count: bm.burstCount,
    tab_switch_count: tabSwitchCountByTask.get(tid) || 0,
    webdriver_detected: Boolean(navigator.webdriver),
    anomaly_note: bm.anomalyNotes.slice(-3).join('；'),
  };
}

function renderChallengeWatermark(task) {
  const wsEl = $('#ws');
  if (!wsEl) return;
  if (watermarkObserver) {
    try { watermarkObserver.disconnect(); } catch { /* ignore */ }
    watermarkObserver = null;
  }
  let layer = $('#wsWatermarkLayer');
  if (!task || task.taskLevel !== 'challenge') {
    if (layer) layer.style.backgroundImage = '';
    return;
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'wsWatermarkLayer';
    layer.className = 'ws-watermark-layer';
    layer.setAttribute('aria-hidden', 'true');
    wsEl.prepend(layer);
  }
  const label = `${state.user?.username || 'student'} · #${task.id} · 挑战题禁止截图传播`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='300' height='160'>
    <text x='14' y='88' transform='rotate(-22 150 80)' fill='rgba(220,38,38,0.22)' font-family='sans-serif' font-size='13.5' font-weight='700'>${label.replace(/[<>&'"]/g, '')}</text>
  </svg>`;
  const bgUrl = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
  layer.style.backgroundImage = bgUrl;
  layer.style.display = 'block';
  layer.style.opacity = '1';

  // 防 F12 删除或隐藏水印层：节点被改立刻重建
  watermarkObserver = new MutationObserver(() => {
    const cur = getCurrentTask();
    if (!cur || cur.taskLevel !== 'challenge') return;
    const el = $('#wsWatermarkLayer');
    if (!el || el.style.display === 'none' || el.style.opacity === '0' || !el.style.backgroundImage) {
      renderChallengeWatermark(cur);
    }
  });
  watermarkObserver.observe(wsEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
}

let privacyCurtainTimer = null;

function setChallengePrivacyCurtain(show, { holdMs = 0, reason = '' } = {}) {
  const curtain = $('#wsPrivacyCurtain');
  const wsEl = $('#ws');
  if (!curtain) return;
  if (privacyCurtainTimer) {
    clearTimeout(privacyCurtainTimer);
    privacyCurtainTimer = null;
  }
  const isChallengeActive = Boolean(
    show &&
    state.user?.role === 'student' &&
    $('.view.active')?.dataset.view === 's-workspace' &&
    displayedWorkspaceTask?.taskLevel === 'challenge'
  );
  if (isChallengeActive && reason) {
    const subEl = curtain.querySelector('.curtain-box span');
    if (subEl) subEl.textContent = reason;
  } else if (!isChallengeActive) {
    const subEl = curtain.querySelector('.curtain-box span');
    if (subEl) subEl.textContent = '检测到切屏、失焦或截屏尝试，题面与代码已自动遮蔽；返回当前答题区后恢复显示。';
  }
  curtain.hidden = !isChallengeActive;
  wsEl?.classList.toggle('privacy-shield', isChallengeActive);
  if (isChallengeActive && holdMs > 0) {
    privacyCurtainTimer = setTimeout(() => {
      privacyCurtainTimer = null;
      if (document.hasFocus() && !document.hidden) {
        setChallengePrivacyCurtain(false);
      }
    }, holdMs);
  }
}

async function ensureAttemptToken(task, { force = false } = {}) {
  if (!task || state.user?.role !== 'student') return null;
  const tid = String(task.id);
  if (!force && attemptTokenByTask.has(tid)) return attemptTokenByTask.get(tid);
  try {
    const res = await PlatformApi.issueAttemptToken(task.id);
    if (res?.attempt_token) {
      const info = { token: res.attempt_token, issuedAt: Date.now(), minDurationSec: Number(res.min_duration_sec || 0) };
      attemptTokenByTask.set(tid, info);
      return info;
    }
  } catch { /* ignore if remote backend has no attempt-token route */ }
  return null;
}

function showSubmitBlockModal({ title, message, hint = '', showReset = false }) {
  if ($('#submitBlockTitle')) $('#submitBlockTitle').textContent = title || '提交已被拦截';
  if ($('#submitBlockMsg')) $('#submitBlockMsg').textContent = message || '';
  if ($('#submitBlockHint')) $('#submitBlockHint').textContent = hint || '';
  const resetBtn = $('#submitBlockResetBtn');
  if (resetBtn) {
    resetBtn.hidden = !showReset;
    resetBtn.disabled = !showReset;
    resetBtn.setAttribute('aria-hidden', showReset ? 'false' : 'true');
  }
  openModal('submitBlockModal');
}

function renderChallengeGuardBanner(task) {
  const banner = $('#wsChallengeBanner');
  if (!banner) return;
  if (!task || task.taskLevel !== 'challenge') {
    banner.hidden = true;
    banner.classList.remove('violated');
    banner.innerHTML = '';
    return;
  }
  const tid = String(task.id);
  const count = tabSwitchCountByTask.get(tid) || 0;
  const hasNotice = count >= TAB_SWITCH_THRESHOLD;
  banner.hidden = false;
  banner.classList.toggle('violated', hasNotice);
  banner.innerHTML = `
    <div class="challenge-rule-main">🔒 挑战任务：请脱机独立完成，禁止使用 AI 辅助</div>
    <div class="challenge-rule-sub">站内 AI 学伴已关闭；交卷与回传方式请按任课教师课堂要求执行。</div>
    <div class="challenge-guard-meta">
      <span class="challenge-guard-pill">窗口离开记录 ${count} 次</span>
      <span>本机草稿自动保存，断网可恢复</span>
    </div>`;
}

function applyWorkspaceTaskLevel(task) {
  const wsEl = $('#ws');
  const aiToggleBtn = $('#aiToggle');
  const mobileAiBtn = $('[data-workspace-panel="ai"]');
  const isChallenge = task?.taskLevel === 'challenge';
  if (wsEl) wsEl.classList.toggle('challenge-locked', isChallenge);
  if (isChallenge) {
    setAI(false);
    if (aiToggleBtn) {
      aiToggleBtn.hidden = true;
      aiToggleBtn.disabled = true;
    }
    if (mobileAiBtn) {
      mobileAiBtn.hidden = true;
      mobileAiBtn.disabled = true;
    }
    if ($('#aiBody')) $('#aiBody').innerHTML = '';
    if (wsEl?.dataset.panel === 'ai') setWorkspacePanel('question');
  } else {
    if (aiToggleBtn) {
      aiToggleBtn.hidden = false;
      aiToggleBtn.disabled = false;
    }
    if (mobileAiBtn) {
      mobileAiBtn.hidden = false;
      mobileAiBtn.disabled = false;
    }
  }
  renderChallengeGuardBanner(task);
  renderChallengeWatermark(task);
  setChallengePrivacyCurtain(false);
}

function resetChallengeAttempt(task, { requireConfirm = true } = {}) {
  if (!task) return false;
  if (requireConfirm) {
    const ok = confirm('确认要清空当前编辑器并开启新的作答轮次吗？\n\n原草稿与本轮求助状态将自动保存为可恢复副本，稍后可点击「恢复重置前草稿」撤销。');
    if (!ok) return false;
  }
  const tid = String(task.id);
  const prevCode = $('#codeInput')?.value ?? loadDraft(task);
  const prevAttempt = loadAttemptState(tid);
  writeDraftBackup(tid, prevCode, prevAttempt);
  tabSwitchCountByTask.set(tid, 0);
  startNewAttemptRound(tid);
  behaviorByTask.delete(tid);
  getOrCreateBehavior(tid);
  clearTaskDraftAndResetEditor(task);
  renderChallengeGuardBanner(task);
  syncRestoreDraftButton(task);
  ensureAttemptToken(task, { force: true });
  closeModal('submitBlockModal');
  toast('已开启新轮次并备份原草稿，可随时点击「恢复重置前草稿」撤销');
  return true;
}

function restoreResetDraftBackup(task) {
  if (!task) return false;
  const tid = String(task.id);
  const backup = readDraftBackup(tid);
  if (!backup) {
    toast('暂无可恢复的草稿副本');
    return false;
  }
  suppressCodeMonitor = true;
  if ($('#codeInput')) $('#codeInput').value = backup.code;
  suppressCodeMonitor = false;
  saveDraft(task.id, backup.code);
  lastSafeCodeByTask.set(tid, backup.code);
  burstEventsByTask.set(tid, []);
  if (backup.attemptState && backup.attemptState.attemptId) {
    // F2 要求：恢复副本时一并恢复原轮次的求助记录，不得丢失
    saveAttemptState(tid, backup.attemptState);
  }
  updateGutter();
  syncRestoreDraftButton(task);
  toast('已恢复重置前的草稿副本及原轮次求助记录');
  return true;
}

let studentHomeFilter = 'all';

function renderStudentHome() {
  const qErr = state.sectionStatus.questions.state === 'error';
  const total = state.questions.length;
  const passed = state.questions.filter(q => q.status === 'passed').length;
  const review = state.questions.filter(q => q.status === 'review').length;
  const todo = state.questions.filter(q => q.status === 'todo').length;

  $('#sHeroEyebrow').textContent = `学生学习空间 · ${state.user?.username || ''}`;
  $('#sHeroTitle').innerHTML = qErr
    ? '题目列表加载失败'
    : (total ? `你好，${esc(state.user?.username || '同学')}` : '等待教师发布课程任务');
  $('#sHeroSub').textContent = qErr
    ? `无法读取题目列表：${state.sectionStatus.questions.error}。请点击右上角刷新重试。`
    : (total
      ? `当前共 ${total} 项任务（${todo} 项待完成 · ${review} 项待教师复核 · ${passed} 项已出分）。`
      : '目前教师尚未发布可提交的题目。教师发布后，点击右上角刷新按钮即可同步。');

  $('#sHeroStats').innerHTML = `
    <div><b>${qErr ? '—' : passed}<small>${qErr ? '' : ` / ${total}`}</small></b><span>已出分任务</span></div>
    <div><b>${qErr ? '—' : todo + review}</b><span>待完成 / 待复核</span></div>
    <div><b>${state.sectionStatus.submissions.state === 'error' ? '—' : state.submissions.length}</b><span>累计提交</span></div>
    <div><b>${state.sectionStatus.kbs.state === 'error' ? '—' : state.knowledgeBases.length}</b><span>可用知识库</span></div>
  `;

  // 「继续上次作答」一键直达卡
  const lastMeta = readLastDraftMeta();
  const resumeTask = (lastMeta && state.questions.find(q => String(q.id) === String(lastMeta.taskId)))
    || state.questions.find(q => q.status === 'todo')
    || state.questions[0];
  const resumeSlot = $('#sResumeCard');
  if (resumeSlot) {
    if (resumeTask) {
      const isFromDraft = Boolean(lastMeta && String(lastMeta.taskId) === String(resumeTask.id));
      const timeTxt = isFromDraft && lastMeta.savedAt
        ? `上次保存 ${new Date(lastMeta.savedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
        : '推荐下一步';
      resumeSlot.innerHTML = `
        <a class="s-resume-card" href="#/s-workspace?qid=${encodeURIComponent(resumeTask.id)}">
          <div class="s-resume-meta">
            <span class="s-resume-badge">${isFromDraft ? '继续上次作答' : '开始下一道题'}</span>
            <span>${esc(timeTxt)}</span>
          </div>
          <h3>#${esc(resumeTask.no)} ${esc(resumeTask.title)}</h3>
          <pre class="s-resume-preview">${esc(isFromDraft && lastMeta.preview ? lastMeta.preview : (resumeTask.desc || resumeTask.signature || '点击直接进入代码工作台'))}</pre>
          <div class="s-resume-foot">
            <div style="display:flex;gap:6px;align-items:center">${taskLevelBadge(resumeTask.taskLevel)} ${statusTag(resumeTask.status)}</div>
            <span class="link">一键进入 ${ICON('i-arrow', 'ic sm')}</span>
          </div>
        </a>`;
    } else {
      resumeSlot.innerHTML = `
        <div class="s-resume-card">
          <div class="s-resume-meta"><span class="s-resume-badge">今日学习台</span></div>
          <h3>暂无进行中的草稿</h3>
          <p style="margin:0;font-size:13px;color:var(--text-2)">教师发布任务后，你的代码草稿会自动保存在本机并显示在这里。</p>
        </div>`;
    }
  }

  const nextTask = resumeTask;
  if (nextTask) {
    $('#sHeroContinue').href = `#/s-workspace?qid=${encodeURIComponent(nextTask.id)}`;
    $('#sHeroContinue').innerHTML = `进入答题：${esc(nextTask.title)} ${ICON('i-arrow')}`;
  } else {
    $('#sHeroContinue').href = '#/s-tasks';
    $('#sHeroContinue').innerHTML = `查看课程任务 ${ICON('i-arrow')}`;
  }

  if (qErr) {
    $('#sTodoGrid').innerHTML = `<div style="grid-column:1/-1">${renderSectionBanner(state.sectionStatus.questions)}</div>`;
  } else {
    const filteredQs = studentHomeFilter === 'all'
      ? state.questions
      : state.questions.filter(q => q.status === studentHomeFilter);
    const cards = filteredQs.slice(0, 6);
    $('#sTodoGrid').innerHTML = cards.length ? cards.map(q => `
      <a class="card todo" href="#/s-workspace?qid=${encodeURIComponent(q.id)}">
        <div class="todo-top"><span class="todo-no">#${esc(q.no)} · ${esc(q.language)}</span><div style="display:flex;gap:6px;align-items:center">${taskLevelBadge(q.taskLevel)}<span class="pill p-open">满分 ${esc(q.maxScore)}</span></div></div>
        <h3>${esc(q.title)}</h3>
        <p>${esc(q.desc || q.requirement || '点击进入答题工作台查看完整要求')}</p>
        <div class="todo-foot">
          <span class="due">${esc(q.score)}</span>
          ${statusTag(q.status)}
        </div>
      </a>`).join('') : '<div class="card empty" style="grid-column:1/-1">当前筛选状态下暂无任务</div>';
  }

  const subSec = state.sectionStatus.submissions;
  if (subSec.state === 'error') {
    $('#sHomeFeedback').innerHTML = `<li>${renderSectionBanner(subSec)}</li>`;
  } else {
    const recentSubs = state.submissions.slice(0, 5);
    const warnHtml = renderSectionBanner(subSec);
    $('#sHomeFeedback').innerHTML = (warnHtml ? `<li>${warnHtml}</li>` : '') + (recentSubs.length ? recentSubs.map(s => `
      <li class="fb-item" data-student-sub-id="${esc(s.id)}">
        <h4>${esc(s.questionTitle)}${s.isLocalCache ? ' <span class="tag">本机缓存</span>' : ''}</h4>
        <div class="meta">
          ${s.published ? '<span class="src src-teacher">教师已发布成绩</span>' : '<span class="src src-ai">等待教师复核</span>'}
          提交 #${esc(s.id)} · ${esc(formatTime(s.createdAt))}
        </div>
        <div class="score">
          <b>${s.published && s.finalScore !== null ? esc(s.finalScore) : '复核中'}</b>
          <small>${s.published ? '最终成绩' : '等待教师确认'}</small>
        </div>
      </li>`).join('') : '<li class="empty" style="padding:28px 0">暂无提交记录</li>');
  }

  const pct = total ? Math.round((passed / total) * 100) : 0;
  const subPct = total ? Math.round(((passed + review) / total) * 100) : 0;
  $('#sHomeProgress').innerHTML = `
    <div class="chap-row">
      <div class="row1">已提交覆盖率<span>${passed + review} / ${total}</span></div>
      <div class="progress brand"><i style="width:${subPct}%"></i></div>
    </div>
    <div class="chap-row">
      <div class="row1">教师已出分进度<span>${passed} / ${total}</span></div>
      <div class="progress"><i style="width:${pct}%"></i></div>
    </div>
  `;
}

function renderStudentTasks() {
  const sec = state.sectionStatus.questions;
  const banner = renderSectionBanner(sec);
  if (sec.state === 'error') {
    $('#sTasksSummary').textContent = '题目列表加载失败';
    $('#sTaskTable').innerHTML = `<div style="padding:20px">${banner}</div>`;
    return;
  }

  const total = state.questions.length;
  const passed = state.questions.filter(q => q.status === 'passed').length;
  const review = state.questions.filter(q => q.status === 'review').length;
  const todo = state.questions.filter(q => q.status === 'todo').length;
  $('#sTasksSummary').textContent = `共 ${total} 项已发布任务 · ${passed} 项已出分 · ${review} 项待复核 · ${todo} 项待完成`;

  const kw = state.studentFilter.q.trim().toLowerCase();
  const list = state.questions.filter(q => {
    const matchStatus = state.studentFilter.s === 'all' || q.status === state.studentFilter.s;
    const matchKw = !kw || `${q.title} ${q.desc} ${q.requirement}`.toLowerCase().includes(kw);
    return matchStatus && matchKw;
  });

  $('#sTaskTable').innerHTML = (banner ? `<div style="padding:16px 20px 0">${banner}</div>` : '') + (list.length ? list.map(q => `
    <a class="task-row student-task-row" href="#/s-workspace?qid=${encodeURIComponent(q.id)}">
      <span class="no">#${esc(q.no)}</span>
      <div>
        <h4>${esc(q.title)}</h4>
        <div class="tags">
          ${taskLevelBadge(q.taskLevel)}
          <span class="tag">${esc(q.language)}</span>
          <span class="tag">满分 ${esc(q.maxScore)} 分</span>
          ${q.entryPoint ? `<span class="tag mono">${esc(q.entryPoint)}</span>` : ''}
        </div>
      </div>
      <span class="st">${statusTag(q.status)}</span>
      <span class="pts">${esc(q.score)}</span>
      <span class="go">${ICON('i-chev', 'ic sm')}</span>
    </a>`).join('') : '<div class="empty">没有符合条件的已发布任务</div>');
}

function getCurrentTask() {
  return state.questions.find(q => String(q.id) === String(state.currentTaskId)) || state.questions[0] || null;
}

function renderCaseTabs(task) {
  const cases = task.cases || [];
  if (!cases.length) {
    $('#caseTabs').innerHTML = '';
    $('#caseBox').innerHTML = `<div><span>说明</span><span style="color:var(--text-2)">本题未公开示例，提交后由服务端沙箱运行测试用例</span></div>`;
    return;
  }
  $('#caseTabs').innerHTML = cases.map((c, idx) =>
    `<button class="${idx === 0 ? 'on' : ''}" data-c="${idx}">${esc(c.label || `样例 ${idx + 1}`)}</button>`
  ).join('');
  renderCaseBox(task, 0);
}

function renderCaseBox(task, idx) {
  const c = task.cases?.[idx];
  if (!c) return;
  $('#caseBox').innerHTML = `
    <div><span>输入</span><code>${esc(c.input || '（无标准输入）')}</code></div>
    <div><span>期望</span><code>${esc(c.expected || '（以评测判定为准）')}</code></div>`;
}

function renderWorkspaceDocs() {
  const kbSec = state.sectionStatus.kbs;
  const docSec = state.sectionStatus.docs;
  if (kbSec.state === 'error') {
    $('#wsLesson').innerHTML = renderSectionBanner(kbSec);
    return;
  }
  if (!state.knowledgeBases.length) {
    $('#wsLesson').innerHTML = `<div class="empty" style="padding:36px 0">当前暂无可用课程知识库</div>`;
    return;
  }
  if (docSec.state === 'error') {
    $('#wsLesson').innerHTML = renderSectionBanner(docSec);
    return;
  }
  if (!state.documents.length) {
    $('#wsLesson').innerHTML = `<h3>课程知识库资料</h3><p>当前所选知识库（#${esc(state.selectedKbId)}）暂无已上传文档。</p>`;
    return;
  }
  $('#wsLesson').innerHTML = `
    <h3>课程知识库资料</h3>
    <p>以下文档来自所选知识库（ID: ${esc(state.selectedKbId)}），右侧 AI 辅导将基于这些内容回答。</p>
    <ul class="doc-list">
      ${state.documents.map(d => `
        <li class="doc-item">
          ${ICON('i-file', 'ic sm')}
          <span>${esc(d.name)}</span>
          <small>${d.createdAt ? esc(formatTime(d.createdAt)) : `#${esc(d.id)}`}</small>
        </li>`).join('')}
    </ul>`;
}

function renderWorkspaceHistory(task) {
  const list = state.submissions.filter(s => String(s.questionId) === String(task.id));
  $('#wsHist').innerHTML = list.length ? list.map(s => `
    <div class="hist-item" data-student-sub-id="${esc(s.id)}">
      <span class="no">#${esc(s.id)}</span>
      <div>
        ${esc(formatTime(s.createdAt))}${s.isLocalCache ? ' · 本机缓存' : ''}
        <div style="color:var(--text-3);font-size:12px">${s.published ? '教师已发布最终成绩' : '等待教师复核'}</div>
      </div>
      <div class="r"><b>${s.published && s.finalScore !== null ? `${esc(s.finalScore)} 分` : '待复核'}</b></div>
    </div>`).join('') : '<div class="empty" style="padding:36px 0">本题暂无提交记录</div>';
}

/* ---------- H02：纯 DOM textContent 渲染提交步骤，杜绝 HTML 注入 ---------- */
function paintStepsSafe(items) {
  const container = $('#steps');
  if (!container) return;
  container.textContent = '';
  for (const item of items) {
    const div = document.createElement('div');
    div.className = `step${item.state ? ` ${item.state}` : ''}`;
    const b = document.createElement('b');
    b.textContent = String(item.title ?? '');
    div.appendChild(b);
    div.appendChild(document.createTextNode(String(item.detail ?? '')));
    container.appendChild(div);
  }
}

function renderWorkspaceConsoleIdle(task) {
  const latest = state.submissions.find(s => String(s.questionId) === String(task.id));
  if (!latest) {
    paintStepsSafe([
      { title: '提交代码', detail: '待提交' },
      { title: '沙箱测试', detail: '未运行' },
      { title: 'AI 初评', detail: '未生成' },
      { title: '教师复核', detail: '未开始' },
    ]);
    $('#subResult').innerHTML = `
      <span class="big">—</span>
      <div class="txt"><b>尚未提交本题代码。</b>编写完成后点击右上角「提交代码」，后端将执行沙箱测试与 AI 初评，并送交教师复核。</div>`;
    return;
  }
  paintStepsSafe([
    { title: '已提交', detail: `#${latest.id}`, state: 'done' },
    { title: '沙箱测试', detail: latest.testScore !== null ? `${latest.testScore} 分` : '已完成', state: 'done' },
    { title: 'AI 初评', detail: latest.aiTotalScore !== null ? `建议 ${latest.aiTotalScore} 分` : '已生成', state: 'done' },
    { title: '教师复核', detail: latest.published && latest.finalScore !== null ? `${latest.finalScore} 分` : '等待中', state: latest.published ? 'done' : '' },
  ]);
  $('#subResult').innerHTML = `
    <span class="big">${latest.published && latest.finalScore !== null ? `${esc(latest.finalScore)}分` : '待复核'}</span>
    <div class="txt"><b>${latest.published ? '教师已发布最终成绩。' : '代码已提交，等待教师复核。'}</b>${latest.published && latest.teacherFeedback ? ` 评语：${esc(latest.teacherFeedback)}` : ''}</div>
    <a class="link" href="#/s-feedback?sid=${encodeURIComponent(latest.id)}">查看详情 ${ICON('i-arrow', 'ic sm')}</a>`;
}

async function openWorkspace(taskId) {
  if (taskId !== undefined && taskId !== null) state.currentTaskId = taskId;
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const revision = ++workspaceRevision;
  const signal = newScopedSignal('workspace');
  displayedWorkspaceTask = null;
  workspaceReadyForSubmit = false;
  $('#subBtn').disabled = true;

  const task = getCurrentTask();
  const previousId = $('#ws').dataset.taskId;
  const currentId = String(task?.id ?? '');
  if (previousId !== currentId) {
    if (previousId && $('#aiBody')) aiChatHtmlByTask.set(previousId, $('#aiBody').innerHTML);
    abortScoped('aiChat');
    setAiChatPending(false);
    $('#ws').dataset.taskId = currentId;
    setWorkspacePanel('question');
    if (currentId && aiChatHtmlByTask.has(currentId) && $('#aiBody')) {
      $('#aiBody').innerHTML = aiChatHtmlByTask.get(currentId);
    } else {
      initAiWelcome();
    }
  }
  state.currentTaskId = task?.id ?? null;
  $('#runPreviewBtn').disabled = true;
  if (!task) {
    $('#wsCrumb').innerHTML = '<a href="#/s-tasks">课程任务</a>';
    $('#wsTitle').textContent = '暂无已发布题目';
    $('#wsStatus').innerHTML = '';
    $('#wsDesc').textContent = '教师发布任务后，点击刷新同步即可在此答题。';
    $('#wsReqBlock').style.display = 'none';
    $('#wsSig').style.display = 'none';
    $('#caseTabs').innerHTML = '';
    $('#caseBox').innerHTML = '';
    $('#wsRubrics').innerHTML = '';
    $('#wsHist').innerHTML = '';
    $('#codeInput').value = '';
    $('#codeInput').readOnly = true;
    $('#steps').textContent = '';
    $('#subResult').innerHTML = '';
    renderWorkspaceDocs();
    updateGutter();
    return;
  }

  $('#codeInput').readOnly = true;
  // M07：必须成功获取最新题目详情且题目为 published 状态才允许编辑和提交
  try {
    const detail = await PlatformApi.getQuestionDetail(task.id, { signal });
    if (!isSessionAlive(epoch, uid) || revision !== workspaceRevision) return;
    const effectiveBackendStatus = detail.hasStatus ? detail.backendStatus : (task.backendStatus || 'published');
    const mergedCases = detail.cases.length
      ? detail.cases.map((c, idx) => ({
          ...c,
          expected: c.expected || task.cases?.[idx]?.expected || '',
        }))
      : task.cases;
    Object.assign(task, {
      title: detail.title,
      desc: detail.desc,
      requirement: detail.requirement,
      maxScore: detail.maxScore,
      taskLevel: detail.taskLevel || task.taskLevel || 'basic',
      entryPoint: detail.entryPoint,
      language: detail.language,
      backendStatus: effectiveBackendStatus,
      cases: mergedCases,
      rubrics: detail.rubrics.length ? detail.rubrics : task.rubrics,
      starter: detail.starter,
      signature: detail.signature,
    });
    if (effectiveBackendStatus === 'closed') {
      task.status = 'locked';
    }
    workspaceReadyForSubmit = effectiveBackendStatus !== 'closed';
  } catch (e) {
    if (e?.abortedByCaller || !isSessionAlive(epoch, uid) || revision !== workspaceRevision) return;
    $('#wsTitle').textContent = `${task.title}（详情加载失败）`;
    $('#wsDesc').textContent = `无法获取最新题目详情：${e.message}。为防止基于过期题面误提交，已暂停编辑与提交，请稍后刷新重试。`;
    $('#codeInput').value = loadDraft(task);
    $('#codeInput').readOnly = true;
    $('#subBtn').disabled = true;
    updateGutter();
    toast(`获取题目详情失败：${e.message}`);
    return;
  }

  $('#wsCrumb').innerHTML = `<a href="#/s-tasks">课程任务</a>${ICON('i-chev', 'ic sm')}题目 #${esc(task.id)}`;
  $('#wsTitle').innerHTML = `${esc(task.title)} ${taskLevelBadge(task.taskLevel)} <span class="ver">满分 ${esc(task.maxScore)}</span>`;
  $('#wsStatus').innerHTML = statusTag(task.status);
  loadAttemptState(task.id);
  syncRestoreDraftButton(task);
  applyWorkspaceTaskLevel(task);
  $('#wsDesc').textContent = task.desc || '暂无描述';
  $('#wsDesc').style.whiteSpace = 'pre-line';

  if (task.requirement) {
    $('#wsReqBlock').style.display = 'block';
    $('#wsReq').textContent = task.requirement;
    $('#wsReq').style.whiteSpace = 'pre-line';
  } else {
    $('#wsReqBlock').style.display = 'none';
  }

  $('#wsSig').style.display = 'block';
  $('#wsSig').textContent = task.signature;

  renderCaseTabs(task);

  if (task.rubrics?.length) {
    $('#wsRubrics').innerHTML = `
      <h4>评分量规</h4>
      <ul class="bullets">${task.rubrics.map(r => {
        const pts = r.score !== undefined ? `（${esc(r.score)} 分）` : '';
        const detail = r.description ? `：${esc(r.description)}` : '';
        return `<li><b>${esc(r.criterion || '评分项')}</b>${pts}${detail}</li>`;
      }).join('')}</ul>`;
  } else {
    $('#wsRubrics').innerHTML = '';
  }

  renderWorkspaceDocs();
  renderWorkspaceHistory(task);
  renderWorkspaceConsoleIdle(task);
  if (previousId !== currentId) {
    $('#runOut').innerHTML = `<div class="idle">${ICON('i-cpu')}点击「运行样例」可在浏览器本地 Python 沙箱预览输出（不计入正式提交）</div>`;
  }

  const initialCode = loadDraft(task);
  suppressCodeMonitor = true;
  $('#codeInput').value = initialCode;
  suppressCodeMonitor = false;
  lastSafeCodeByTask.set(String(task.id), initialCode);
  burstEventsByTask.set(String(task.id), []);
  getOrCreateBehavior(task.id);
  ensureAttemptToken(task, { force: previousId !== currentId });

  $('#codeInput').readOnly = !workspaceReadyForSubmit;
  displayedWorkspaceTask = task;
  $('#subBtn').disabled = submissionPending || !workspaceReadyForSubmit;
  if ($('#runPreviewBtn')) $('#runPreviewBtn').disabled = !workspaceReadyForSubmit;
  updateGutter();
  $('#edSaved').textContent = workspaceReadyForSubmit ? '本机草稿自动保存' : '当前任务已关闭，仅可只读查看';
}

function renderStudentFeedback(submissionId) {
  return _renderStudentFeedbackImpl(submissionId);
}

function buildLineAnnotatedCodeHtml(codeText, suggestions) {
  const lines = String(codeText || '# 服务端未返回源码内容').replace(/\r\n/g, '\n').split('\n');
  const byLine = new Map();
  for (const item of (Array.isArray(suggestions) ? suggestions : [])) {
    const ln = Math.max(1, Math.min(lines.length, Number(item?.line || 1)));
    if (!byLine.has(ln)) byLine.set(ln, []);
    byLine.get(ln).push(item);
  }
  const sevLabel = { error: '❌ 必须修改', warn: '⚠ 边界/优化提醒', tip: '💡 写得不错 / 小提示' };
  const sevRank = { error: 3, warn: 2, tip: 1 };

  return `<div class="fb-annot-code">${lines.map((src, idx) => {
    const ln = idx + 1;
    const notes = byLine.get(ln) || [];
    let topSev = '';
    for (const n of notes) {
      const s = n.severity || 'tip';
      if (!topSev || (sevRank[s] || 0) > (sevRank[topSev] || 0)) topSev = s;
    }
    const rowCls = topSev ? ` has-${topSev}` : '';
    const notesHtml = notes.map(n => {
      const s = ['error', 'warn', 'tip'].includes(n.severity) ? n.severity : 'tip';
      return `
        <div class="fb-line-note sev-${s}">
          <div class="fb-line-note-head">${sevLabel[s]} · 第 ${ln} 行</div>
          ${n.issue ? `<div>${renderMdInline(n.issue)}</div>` : ''}
          ${n.suggestion ? `<div class="fb-line-note-fix">👉 <b>怎么改：</b>${renderMdInline(n.suggestion)}</div>` : ''}
          ${n.example ? `<pre class="fb-line-note-ex">${esc(n.example)}</pre>` : ''}
        </div>`;
    }).join('');
    return `
      <div class="fb-code-line-row${rowCls}" data-fb-code-line="${ln}">
        <span class="fb-line-no">${ln}</span>
        <span class="fb-line-src">${esc(src || ' ')}</span>
      </div>${notesHtml}`;
  }).join('')}</div>`;
}

async function _renderStudentFeedbackImpl(submissionId) {
  if (submissionId !== undefined && submissionId !== null) state.currentSubmissionId = submissionId;
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const revision = ++feedbackRevision;
  const signal = newScopedSignal('feedback');

  const subSec = state.sectionStatus.submissions;
  if (subSec.state === 'error' && !state.submissions.length) {
    $('#sFbContent').innerHTML = `<div class="page-head"><h1>评价反馈</h1></div>${renderSectionBanner(subSec)}`;
    return;
  }

  const sub = state.submissions.find(s => String(s.id) === String(state.currentSubmissionId)) || state.submissions[0];
  if (!sub) {
    $('#sFbContent').innerHTML = `
      <div class="page-head">
        <span class="eyebrow">评价与最终成绩</span>
        <h1>暂无提交记录</h1>
        <p>完成一道题目并提交代码后，可在此刷新查看教师复核发布的最终成绩与逐行改进建议。</p>
      </div>
      <a class="btn btn-dark" href="#/s-tasks">前往课程任务 ${ICON('i-arrow', 'ic sm')}</a>`;
    return;
  }

  state.currentSubmissionId = sub.id;
  $('#sFbContent').innerHTML = `<div class="empty" style="padding:120px 0">正在向后端查询提交 #${esc(sub.id)} 的复核状态…</div>`;

  let result = {
    published: sub.published,
    finalScore: sub.finalScore,
    teacherFeedback: sub.teacherFeedback,
    testLog: sub.testLog || '',
    aiLineSuggestions: sub.aiLineSuggestions || [],
    appealStatus: sub.appealStatus || '',
    appealReason: sub.appealReason || '',
    canAppeal: Boolean(sub.canAppeal),
    pendingMessage: '教师正在复核中，请稍后刷新查看最终成绩',
    queryError: '',
  };

  try {
    const apiRes = await PlatformApi.getSubmissionResult(sub.id, { signal });
    // M04 / H03：慢响应回来前如已切换提交或登出，直接丢弃
    if (!isSessionAlive(epoch, uid) || revision !== feedbackRevision) return;
    result = { ...result, ...apiRes };
    sub.published = apiRes.published;
    sub.finalScore = apiRes.finalScore;
    sub.teacherFeedback = apiRes.teacherFeedback;
    sub.appealStatus = apiRes.appealStatus || sub.appealStatus || '';
    sub.appealReason = apiRes.appealReason || sub.appealReason || '';
    sub.canAppeal = Boolean(apiRes.canAppeal);
    if (apiRes.testLog) sub.testLog = apiRes.testLog;
    if (apiRes.aiLineSuggestions?.length) sub.aiLineSuggestions = apiRes.aiLineSuggestions;
    mergeStudentSubmissionsIntoQuestions();
    renderStudentHome();
    renderStudentTasks();
    renderStudentProfile();
  } catch (e) {
    if (e?.abortedByCaller || !isSessionAlive(epoch, uid) || revision !== feedbackRevision) return;
    result.queryError = e.message;
  }

  const lineSuggestions = (result.aiLineSuggestions?.length ? result.aiLineSuggestions : (sub.aiLineSuggestions || []));
  const criteriaHtml = sub.criterionScores?.length
    ? `<details style="margin-top:8px"><summary style="cursor:pointer;font-size:12.5px;color:var(--brand);font-weight:500">查看分项得分与逻辑细则 (${sub.criterionScores.length} 项)</summary><ul class="bullets" style="margin-top:8px">${sub.criterionScores.map(c =>
        `<li><b>${esc(c.criterion)}</b>（${esc(c.score)} / ${esc(c.max_score)} 分）：${esc(c.reason || c.comment || '')}</li>`
      ).join('')}</ul>${sub.aiLogicAnalysis ? `<p style="margin-top:6px;font-size:12.5px;color:var(--text-2)">${esc(sub.aiLogicAnalysis)}</p>` : ''}</details>`
    : '';

  const jumpChipsHtml = lineSuggestions.length
    ? `<div class="fb-jump-chips">${lineSuggestions.map(item => {
        const s = ['error', 'warn', 'tip'].includes(item.severity) ? item.severity : 'tip';
        const icon = s === 'error' ? '❌' : (s === 'warn' ? '⚠' : '💡');
        const shortText = String(item.issue || item.suggestion || '').slice(0, 26);
        return `<button type="button" class="fb-jump-chip sev-${s}" data-jump-code-line="${esc(item.line)}">${icon} 第 ${esc(item.line)} 行 · ${esc(shortText)}${shortText.length >= 26 ? '…' : ''}</button>`;
      }).join('')}</div>`
    : '';

  let appealBarHtml = '';
  if (result.appealStatus === 'pending') {
    appealBarHtml = `<div class="fb-appeal-bar"><span>📣 <b>已提交成绩复议</b>（理由：${esc(result.appealReason || '申请人工复核')}），教师端已置顶标红，请等待重新复核。</span></div>`;
  } else if (result.appealStatus === 'resolved') {
    appealBarHtml = `<div class="fb-appeal-bar"><span>✅ 本次提交的成绩复议已由教师复核完成并更新。</span></div>`;
  } else if (result.canAppeal) {
    appealBarHtml = `<div class="fb-appeal-bar"><span>对本次批改成绩有疑问？成绩发布 48 小时内可发起一次复议申请。</span><button class="btn btn-ghost btn-sm" type="button" data-open-appeal="${esc(sub.id)}">申请成绩复议</button></div>`;
  }

  const timelineHtml = state.submissions.map(item => `
    <li class="${String(item.id) === String(sub.id) ? 'cur' : ''}" data-student-sub-id="${esc(item.id)}" style="cursor:pointer">
      <div class="t1">
        <span>#${esc(item.id)} · ${esc(item.questionTitle)}</span>
        ${item.published && item.finalScore !== null ? `<span class="src src-teacher">${esc(item.finalScore)} 分</span>` : `<span class="src src-ai">${item.appealStatus === 'pending' ? '复议中' : '待复核'}</span>`}
      </div>
      <div class="t2">${esc(formatTime(item.createdAt))}${item.isLocalCache ? ' · 本机缓存' : ''}</div>
    </li>`).join('');

  $('#sFbContent').innerHTML = `
    ${renderSectionBanner(subSec)}
    <div class="fb-summary-card">
      <div style="min-width:0;flex:1">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
          <span class="pill p-open">提交 #${esc(sub.id)}${sub.questionId ? ` · 题目 #${esc(sub.questionId)}` : ''}</span>
          <span class="status ${result.published ? 's-passed' : 's-review'}">${result.published ? '教师已发布最终成绩' : (result.appealStatus === 'pending' ? '复议复核中' : '等待教师复核')}</span>
          ${usedAiBadge(sub.usedAi)}
        </div>
        <h1 style="margin:0;font-size:24px;letter-spacing:-0.02em">${esc(sub.questionTitle)}</h1>
        <div class="meta" style="margin-top:6px">
          <span>${ICON('i-clock', 'ic sm')}${esc(formatTime(sub.createdAt))} 提交</span>
          ${sub.testScore !== null ? `<span>沙箱机测：${esc(sub.testScore)} 分</span>` : ''}
          ${sub.aiTotalScore !== null ? `<span>AI 建议：${esc(sub.aiTotalScore)} 分</span>` : ''}
        </div>
        ${result.queryError ? `<div class="state-banner err" style="margin-top:10px"><span>查询复核结果失败：${esc(result.queryError)}</span></div>` : ''}
        <div class="fb-summary-teacher"><b>教师复核评语：</b>${esc(result.published ? (result.teacherFeedback || '教师已发布最终成绩，未填写额外文字评语。') : result.pendingMessage)}</div>
        ${appealBarHtml}
        <div class="fb-actions" style="margin-top:14px">
          ${sub.questionId ? `<a class="btn btn-primary btn-sm" href="#/s-workspace?qid=${encodeURIComponent(sub.questionId)}">回到答题页修改 ${ICON('i-arrow', 'ic sm')}</a>` : ''}
          <button class="btn btn-ghost btn-sm" type="button" id="refreshResultBtn">刷新复核状态</button>
        </div>
      </div>
      <div class="fb-score${result.published ? '' : ' pending'}" style="flex-shrink:0">
        <b>${result.published && result.finalScore !== null ? esc(result.finalScore) : (result.appealStatus === 'pending' ? '复议中' : '待复核')}</b>
        <div>${result.published ? '教师最终成绩' : '等待教师发布'}</div>
      </div>
    </div>

    <div class="fb-grid">
      <div>
        <div class="card diag">
          <div class="fb-tabs-bar" role="tablist" aria-label="反馈详情分类">
            <button type="button" class="fb-tab-btn on" role="tab" aria-selected="true" data-fb-tab="diag">代码逐行诊断与改进建议</button>
            <button type="button" class="fb-tab-btn" role="tab" aria-selected="false" data-fb-tab="tests">测试样例详情</button>
          </div>

          <div class="fb-tab-panel on" data-fb-panel="diag">
            <div class="fb-plain-summary">
              <div class="ai-flag"><span class="src src-ai">AI 逐行白话诊断</span>已把改进建议直接挂到你的对应代码行下方</div>
              ${sub.aiFeedback ? `<p>${renderMdInline(sub.aiFeedback)}</p>` : '<p>已展示你本次提交的带行号源码；如有报错或扣分点，下方代码行将直接标注修改建议。</p>'}
              ${sub.aiIssues && sub.aiIssues !== '无' ? `<p style="color:var(--err);font-size:13px"><b>重点排查：</b>${renderMdInline(sub.aiIssues)}</p>` : ''}
              ${jumpChipsHtml}
              ${criteriaHtml}
            </div>
            ${buildLineAnnotatedCodeHtml(sub.code, lineSuggestions)}
          </div>

          <div class="fb-tab-panel" data-fb-panel="tests">
            ${result.testLog
              ? `<pre class="fb-code-pre" style="margin:0;white-space:pre-wrap">${esc(result.testLog)}</pre>`
              : '<div class="empty" style="padding:28px 0">暂无沙箱测试日志</div>'}
          </div>
        </div>
      </div>
      <div>
        <div class="card diag">
          <h3>我的提交历史</h3>
          <ul class="timeline">${timelineHtml}</ul>
        </div>
      </div>
    </div>`;

  $('#refreshResultBtn')?.addEventListener('click', () => renderStudentFeedback(sub.id));
  $$('[data-fb-tab]', $('#sFbContent')).forEach(tabBtn => {
    tabBtn.addEventListener('click', () => {
      const key = tabBtn.dataset.fbTab;
      $$('[data-fb-tab]', $('#sFbContent')).forEach(b => {
        const active = b.dataset.fbTab === key;
        b.classList.toggle('on', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      $$('[data-fb-panel]', $('#sFbContent')).forEach(p => {
        p.classList.toggle('on', p.dataset.fbPanel === key);
      });
    });
  });
  $$('[data-jump-code-line]', $('#sFbContent')).forEach(btn => {
    btn.addEventListener('click', () => {
      const target = $(`[data-fb-code-line="${btn.dataset.jumpCodeLine}"]`, $('#sFbContent'));
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('flash-hit');
      setTimeout(() => target.classList.remove('flash-hit'), 1200);
    });
  });
}

function renderStudentProfile() {
  const user = state.user;
  if (!user) return;
  $('#sProfAvatar').textContent = (user.username || 'S').slice(0, 1).toUpperCase();
  $('#sProfName').textContent = user.username;
  $('#sProfSub').textContent = `身份：学生 · 用户 ID #${user.id ?? '—'} · 服务域：${PlatformApi.getOrigin()}`;

  const totalTasks = state.questions.length;
  const submittedTaskIds = new Set(state.submissions.map(s => String(s.questionId)).filter(Boolean));
  // F1 统一计分口径：每题仅取最新一条有效已发布成绩计入均分，历史多次发布保留留档不重复计入分母
  const orderedSubs = PlatformApi.sortSubmissionsDesc(state.submissions);
  const allPublishedSubs = orderedSubs.filter(s => s.published && typeof s.finalScore === 'number');
  const effectivePubByQuestion = new Map();
  for (const s of allPublishedSubs) {
    const qk = String(s.questionId || s.id);
    if (!effectivePubByQuestion.has(qk)) effectivePubByQuestion.set(qk, s);
  }
  const effectivePublishedList = [...effectivePubByQuestion.values()];
  const historicalExtraPubCount = Math.max(0, allPublishedSubs.length - effectivePublishedList.length);
  const avgScore = effectivePublishedList.length
    ? (effectivePublishedList.reduce((sum, s) => sum + Number(s.finalScore), 0) / effectivePublishedList.length).toFixed(1)
    : '—';

  $('#sProfKpis').innerHTML = `
    <div><span>已发布任务数</span><b>${totalTasks}</b><em>当前可参与任务</em></div>
    <div><span>已参与任务数</span><b>${submittedTaskIds.size}</b><em>至少提交过一次</em></div>
    <div><span>累计提交次数</span><b>${state.submissions.length}</b><em>${state.sectionStatus.submissions.source === 'local_fallback' ? '含本机缓存' : '服务端记录'}</em></div>
    <div><span>已出分平均分</span><b>${avgScore}</b><em>共 ${effectivePublishedList.length} 题有效成绩${historicalExtraPubCount ? `（另 ${historicalExtraPubCount} 份历史评分仅留档）` : ''}</em></div>
  `;

  if (!state.questions.length) {
    $('#sProfTaskTable').innerHTML = '<div class="empty" style="padding:36px 0">暂无已发布任务</div>';
    return;
  }

  $('#sProfTaskTable').innerHTML = `
    <div class="table-scroll" tabindex="0" role="region" aria-label="学习记录">
    <table class="clean-table">
      <thead><tr><th>编号</th><th>任务名称</th><th>满分</th><th>我的提交次数</th><th>当前状态</th><th>最终成绩</th></tr></thead>
      <tbody>
        ${state.questions.map(q => {
          const count = state.submissions.filter(s => String(s.questionId) === String(q.id)).length;
          return `<tr>
            <td class="mono">#${esc(q.id)}</td>
            <td><a class="link" href="#/s-workspace?qid=${encodeURIComponent(q.id)}">${esc(q.title)}</a></td>
            <td>${esc(q.maxScore)}</td>
            <td>${count}</td>
            <td>${statusTag(q.status)}</td>
            <td><b>${esc(q.score)}</b></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
    </div>`;

  if (state.studentEvaluation && globalThis.AnalyticsUI) {
    const mount = $('#sAiEvaluationMount');
    if (mount) {
      mount.innerHTML = globalThis.AnalyticsUI.renderStudentEvaluationHtml(state.studentEvaluation, {
        refreshing: state.studentEvalRefreshing,
      });
    }
  }
}

let studentEvalRevision = 0;
async function loadStudentEvaluation({ refreshAi = false } = {}) {
  const mount = $('#sAiEvaluationMount');
  if (!mount || state.user?.role !== 'student') return;
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const rev = ++studentEvalRevision;
  const signal = newScopedSignal('studentEval');

  if (refreshAi) {
    state.studentEvalRefreshing = true;
    if (state.studentEvaluation && globalThis.AnalyticsUI) {
      mount.innerHTML = globalThis.AnalyticsUI.renderStudentEvaluationHtml(state.studentEvaluation, { refreshing: true });
    }
  } else if (!state.studentEvaluation) {
    mount.innerHTML = '<div class="card panel empty" style="padding:36px 0">正在汇总你的编程学习情况与 AI 评价画像…</div>';
  }

  try {
    const data = await PlatformApi.getStudentEvaluation({ refreshAi, signal });
    if (!isSessionAlive(epoch, uid) || rev !== studentEvalRevision) return;
    state.studentEvaluation = data;
    state.studentEvalRefreshing = false;
    if (globalThis.AnalyticsUI) {
      mount.innerHTML = globalThis.AnalyticsUI.renderStudentEvaluationHtml(data, { refreshing: false });
    }
    if (refreshAi) toast('已重新生成最新学习情况 AI 评价');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid) || rev !== studentEvalRevision) return;
    state.studentEvalRefreshing = false;
    if (!state.studentEvaluation) {
      mount.innerHTML = `<div class="state-banner warn"><span>暂无法加载 AI 学习画像：${esc(err.message)}</span></div>`;
    } else if (globalThis.AnalyticsUI) {
      mount.innerHTML = globalThis.AnalyticsUI.renderStudentEvaluationHtml(state.studentEvaluation, { refreshing: false });
      toast(`刷新 AI 评价失败：${err.message}`);
    }
  }
}

let classPortraitRevision = 0;
async function loadClassPortrait({ refreshAi = false, isAdmin = false } = {}) {
  const mount = $(isAdmin ? '#aPortraitContainer' : '#tPortraitContainer');
  if (!mount || !state.user || (state.user.role !== 'teacher' && state.user.role !== 'admin')) return;
  const epoch = sessionEpoch;
  const uid = state.user.id;
  const rev = ++classPortraitRevision;
  const signal = newScopedSignal('classPortrait');

  if (refreshAi) {
    state.classPortraitRefreshing = true;
    if (state.classPortrait && globalThis.AnalyticsUI) {
      mount.innerHTML = globalThis.AnalyticsUI.renderClassPortraitHtml(state.classPortrait, {
        tierFilter: state.portraitTierFilter,
        refreshing: true,
        isAdmin,
      });
    }
  } else if (!state.classPortrait) {
    mount.innerHTML = '<div class="card panel empty" style="padding:48px 0">正在聚合全班沙箱评测日志、知识模块掌握度与 AI 学情画像…</div>';
  }

  try {
    const data = await PlatformApi.getClassPortrait({
      classId: state.portraitClassId,
      refreshAi,
      signal,
    });
    if (!isSessionAlive(epoch, uid) || rev !== classPortraitRevision) return;
    state.classPortrait = data;
    state.classPortraitRefreshing = false;
    renderClassPortraitMount(isAdmin);
    if (refreshAi) toast('班级 AI 学情画像报告已刷新');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid) || rev !== classPortraitRevision) return;
    state.classPortraitRefreshing = false;
    mount.innerHTML = `<div class="state-banner err"><span>加载班级 AI 学情画像失败：${esc(err.message)}</span></div>`;
  }
}

function renderClassPortraitMount(isAdmin = false) {
  const mount = $(isAdmin ? '#aPortraitContainer' : '#tPortraitContainer');
  if (!mount || !state.classPortrait || !globalThis.AnalyticsUI) return;
  mount.innerHTML = globalThis.AnalyticsUI.renderClassPortraitHtml(state.classPortrait, {
    tierFilter: state.portraitTierFilter,
    refreshing: state.classPortraitRefreshing,
    isAdmin,
  });
  $('#portraitClassSelect', mount)?.addEventListener('change', e => {
    state.portraitClassId = e.target.value || null;
    state.classPortrait = null;
    loadClassPortrait({ refreshAi: false, isAdmin });
  });
}

function renderStudentKbSelect() {
  const sel = $('#kbSelect');
  if (!sel) return;
  if (!state.knowledgeBases.length) {
    sel.innerHTML = '<option value="">暂无可用知识库</option>';
    return;
  }
  sel.innerHTML = state.knowledgeBases.map(kb =>
    `<option value="${esc(kb.id)}" ${String(kb.id) === String(state.selectedKbId) ? 'selected' : ''}>${esc(kb.name)} (#${esc(kb.id)})</option>`
  ).join('');
}

function renderMdInline(raw) {
  const inlineCodes = [];
  const withPlaceholders = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.push(code) - 1;
    return `\u0000IC${idx}\u0000`;
  });
  let html = esc(withPlaceholders);
  html = html.replace(/\*\*((?:[^*\n]|\*(?!\*))+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^\w*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\w)/g, '$1<em>$2</em>');
  html = html.replace(/\u0000IC(\d+)\u0000/g, (_, i) => `<code class="md-inline-code">${esc(inlineCodes[Number(i)] || '')}</code>`);
  return html;
}

function renderMdBlocks(chunk) {
  const lines = String(chunk || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let para = [];
  let listType = null;
  let listItems = [];
  let quoteLines = [];

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p class="md-p">${para.map(renderMdInline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!listType || !listItems.length) return;
    out.push(`<${listType} class="md-list">${listItems.map(item => `<li>${renderMdInline(item)}</li>`).join('')}</${listType}>`);
    listType = null;
    listItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    out.push(`<blockquote class="md-quote">${quoteLines.map(renderMdInline).join('<br>')}</blockquote>`);
    quoteLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      flushQuote();
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      flushPara();
      flushList();
      flushQuote();
      const cls = hMatch[1].length <= 2 ? 'md-h md-h2' : 'md-h md-h3';
      const tag = hMatch[1].length <= 2 ? 'h4' : 'h5';
      out.push(`<${tag} class="${cls}">${renderMdInline(hMatch[2].trim())}</${tag}>`);
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushPara();
      flushList();
      flushQuote();
      out.push('<hr class="md-hr">');
      continue;
    }
    const qMatch = line.match(/^\s*>\s?(.*)$/);
    if (qMatch) {
      flushPara();
      flushList();
      quoteLines.push(qMatch[1]);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*•]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      flushQuote();
      if (listType && listType !== 'ul') flushList();
      listType = 'ul';
      listItems.push(ulMatch[1]);
      continue;
    }
    const olMatch = line.match(/^\s*\d+[.)、]\s+(.+)$/);
    if (olMatch) {
      flushPara();
      flushQuote();
      if (listType && listType !== 'ol') flushList();
      listType = 'ol';
      listItems.push(olMatch[1]);
      continue;
    }
    flushList();
    flushQuote();
    para.push(trimmed);
  }
  flushPara();
  flushList();
  flushQuote();
  return out.join('');
}

function renderAiAnswer(answer) {
  const src = String(answer || '').replace(/\r\n/g, '\n');
  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  const parts = [];
  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIndex) {
      parts.push(renderMdBlocks(src.slice(lastIndex, match.index)));
    }
    const lang = (match[1] || 'python').trim();
    const code = match[2].replace(/\n+$/, '');
    parts.push(
      `<div class="ai-code-block"><div class="ai-code-head"><span>${esc(lang)}</span><button type="button" class="ai-copy-code">复制</button></div><pre tabindex="0"><code>${esc(code)}</code></pre></div>`
    );
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < src.length) {
    parts.push(renderMdBlocks(src.slice(lastIndex)));
  }
  return `<div class="ai-md">${parts.join('')}</div>`;
}

function initAiWelcome() {
  if (!$('#aiBody')) return;
  $('#aiBody').innerHTML = `
    <div class="msg ai">
      <div class="bubble">${state.knowledgeBases.length ? '你好！我已连通当前题目要求、你的代码与公开样例测试结果。直接点击下方快捷问题或简单提问即可，未运行样例时我会自动帮你试跑公开样例。' : '当前后端尚未创建课程知识库，待教师或管理员创建并上传资料后可使用 AI 辅导。'}</div>
      <div class="ai-meta">课程智能辅导</div>
    </div>`;
}

function setAiChatPending(pending) {
  aiChatPending = pending;
  $$('#aiSend, #workspaceAi .chips button').forEach(button => { button.disabled = pending; });
}

function buildAiRunBadgeHtml(runSummary) {
  if (!runSummary || typeof runSummary !== 'object') return '';
  const execBy = runSummary.executed_by;
  const passed = Number(runSummary.passed_count || 0);
  const total = Number(runSummary.total_count || 0);
  const allOk = total > 0 && passed === total && !runSummary.return_none_with_print && runSummary.status !== 'runtime_error';
  if (execBy === 'server_auto') {
    const cls = allOk ? 'ai-run-badge ok' : 'ai-run-badge';
    return `<div class="${cls}">⚡ AI 已自动试跑公开样例：${passed} / ${total} 通过（已同步至试运行预览）</div>`;
  }
  if (execBy === 'client_cache') {
    const cls = allOk ? 'ai-run-badge ok' : 'ai-run-badge';
    return `<div class="${cls}">👁 已结合最新公开样例结果：${passed} / ${total} 通过</div>`;
  }
  if (execBy === 'skipped' && runSummary.reason === 'starter_or_empty') {
    return `<div class="ai-run-badge info">👁 已读取本题描述与要求（尚未编写核心代码）</div>`;
  }
  return '';
}

async function askAi(text) {
  const q = text.trim();
  if (!q || aiChatPending) return false;
  const curTask = getCurrentTask();
  if (curTask?.taskLevel === 'challenge') {
    setAI(false);
    toast('挑战任务要求脱机独立完成，禁止使用 AI 辅助');
    return false;
  }
  // M04 / F3：请求发起前快照知识库 ID、题目 ID、服务域、作答轮次与会话代次
  const reqKbId = state.selectedKbId;
  const reqTaskId = String(state.currentTaskId ?? '');
  const reqOrigin = PlatformApi.getOrigin();
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  if (!reqKbId) {
    toast('当前没有可用的课程知识库');
    return false;
  }
  const reqAttempt = reqTaskId ? loadAttemptState(reqTaskId, reqOrigin, uid) : null;
  if (reqTaskId && reqAttempt) {
    // F3：仅标记已发起请求，不提前将 used_ai (aiHelped) 置为 true
    saveAttemptState(reqTaskId, { ...reqAttempt, aiRequested: true }, reqOrigin, uid);
  }

  setAiChatPending(true);
  const body = $('#aiBody');
  const meEl = document.createElement('div');
  meEl.className = 'msg me';
  meEl.textContent = q;
  body.appendChild(meEl);

  const aiEl = document.createElement('div');
  aiEl.className = 'msg ai';
  aiEl.innerHTML = `<div class="bubble typing"><span></span><span></span><span></span></div>`;
  body.appendChild(aiEl);
  body.scrollTop = body.scrollHeight;

  const includeContext = Boolean($('#aiIncludeCode')?.checked);
  const codeSnapshot = includeContext ? ($('#codeInput')?.value ?? '') : null;
  const chatOpts = { signal: newScopedSignal('aiChat') };
  if (includeContext && curTask) {
    chatOpts.questionId = curTask.id;
    chatOpts.codeContent = codeSnapshot;
    chatOpts.autoRun = true;
    const cachedRun = lastPreviewRunByTask.get(reqTaskId);
    if (cachedRun && cachedRun.code === codeSnapshot && Array.isArray(cachedRun.results) && cachedRun.results.length) {
      chatOpts.clientRun = {
        mode: cachedRun.mode || 'pyodide',
        code_matched: true,
        results: cachedRun.results,
      };
    }
    const turns = aiTurnsByTask.get(reqTaskId);
    if (Array.isArray(turns) && turns.length) {
      chatOpts.history = turns.slice(-6);
    }
  }

  try {
    const res = await PlatformApi.knowledgeChat(reqKbId, q, chatOpts);
    if (!isSessionAlive(epoch, uid)) return false;
    const answerText = String(res?.answer || '').trim();
    if (!answerText) {
      // 空答复不计为有效帮助，也不抹去本轮已有有效帮助记录
      if (reqTaskId && reqAttempt) {
        const curAtt = loadAttemptState(reqTaskId, reqOrigin, uid);
        if (curAtt.attemptId === reqAttempt.attemptId) {
          saveAttemptState(reqTaskId, { ...curAtt, aiFailedCount: (curAtt.aiFailedCount || 0) + 1 }, reqOrigin, uid);
        }
      }
      if (String(state.currentTaskId ?? '') === reqTaskId) {
        aiEl.innerHTML = `<div class="bubble" style="background:var(--err-weak);color:var(--err)">知识库未返回有效答复，请稍后重试。</div>`;
      }
      return false;
    }
    // F3：收到非空有效答复才置原题原轮次 aiHelped = true（即使已切题也归属原题原轮，不污染当前界面）
    if (reqTaskId && reqAttempt) {
      const curAtt = loadAttemptState(reqTaskId, reqOrigin, uid);
      if (curAtt.attemptId === reqAttempt.attemptId) {
        saveAttemptState(reqTaskId, { ...curAtt, aiRequested: true, aiHelped: true }, reqOrigin, uid);
      }
    }
    if (reqTaskId) {
      const prevTurns = aiTurnsByTask.get(reqTaskId) || [];
      aiTurnsByTask.set(reqTaskId, [
        ...prevTurns,
        { role: 'user', content: q.slice(0, 1200) },
        { role: 'assistant', content: answerText.slice(0, 1200) },
      ].slice(-6));
    }
    // 若后端自动试跑了公开样例，同步缓存并刷新下方「试运行预览」面板
    const runSummary = res.runSummary;
    if (
      reqTaskId &&
      includeContext &&
      runSummary &&
      runSummary.executed_by === 'server_auto' &&
      Array.isArray(runSummary.results) &&
      runSummary.results.length
    ) {
      const autoModeLabel = 'AI 辅导自动试跑公开样例 · 不计入正式提交 · 不含隐藏用例';
      lastPreviewRunByTask.set(reqTaskId, {
        code: codeSnapshot,
        mode: 'server_auto',
        modeLabel: autoModeLabel,
        results: runSummary.results,
        ranAt: Date.now(),
      });
      if (displayedWorkspaceTask && String(displayedWorkspaceTask.id) === reqTaskId) {
        renderPreviewRunResults(displayedWorkspaceTask, runSummary.results, autoModeLabel);
      }
    }
    if (String(state.currentTaskId ?? '') !== reqTaskId) return false;
    const runBadge = buildAiRunBadgeHtml(runSummary);
    const cites = res.sources.length
      ? `<div class="cite">${res.sources.map(s => `<a href="javascript:void(0)">${ICON('i-quote', 'ic sm')}<span><b>${esc(s.title || s.name || '课程资料')}</b>${esc(s.excerpt || s.content || '')}</span></a>`).join('')}</div>`
      : '';
    aiEl.innerHTML = `
      <div class="bubble">${runBadge}${renderAiAnswer(answerText)}</div>
      ${cites}
      <div class="ai-meta">知识库 #${esc(reqKbId)} · ${formatClock()}</div>`;
    if (reqTaskId) aiChatHtmlByTask.set(reqTaskId, body.innerHTML);
  } catch (e) {
    if (isSessionAlive(epoch, uid) && reqTaskId && reqAttempt && !e?.abortedByCaller) {
      // F3：失败累加失败计数，绝不将未获助置为 true，也绝不抹去已有 true
      const curAtt = loadAttemptState(reqTaskId, reqOrigin, uid);
      if (curAtt.attemptId === reqAttempt.attemptId) {
        saveAttemptState(reqTaskId, { ...curAtt, aiFailedCount: (curAtt.aiFailedCount || 0) + 1 }, reqOrigin, uid);
      }
    }
    if (e?.abortedByCaller || !isSessionAlive(epoch, uid) || String(state.currentTaskId ?? '') !== reqTaskId) return false;
    aiEl.innerHTML = `
      <div class="bubble" style="background:var(--err-weak);color:var(--err)">知识库问答失败：${esc(e.message)}</div>`;
    return false;
  } finally {
    if (isSessionAlive(epoch, uid)) {
      setAiChatPending(false);
      if (String(state.currentTaskId ?? '') === reqTaskId) body.scrollTop = body.scrollHeight;
    }
  }
  return true;
}

/* =========================================================
   二、教师端 & 管理员端：任务管理、复核与知识库模块
   ========================================================= */
function renderTeacherOverview() {
  const qSec = state.sectionStatus.questions;
  const rSec = state.sectionStatus.reviews;
  const totalQ = state.questions.length;
  const pubQ = state.questions.filter(q => q.backendStatus === 'published').length;
  const draftQ = state.questions.filter(q => q.backendStatus === 'draft').length;
  const pendingCount = state.pendingReviews.length;

  $('#tHeroChip').innerHTML = `${ICON('i-clipboard', 'ic sm')}教师：${esc(state.user?.username || '')}`;
  $('#tHeroCopy').textContent = rSec.state === 'error'
    ? `待复核队列加载失败：${rSec.error}`
    : (pendingCount
      ? `当前共有 ${pendingCount} 份学生提交等待复核，${pubQ} 项任务正在对学生开放。`
      : `当前暂无待复核提交，已发布 ${pubQ} 项课程任务（另有 ${draftQ} 项草稿）。`);

  $('#tHeroStats').innerHTML = `
    <div class="t-hero-stat"><b>${qSec.state === 'error' ? '—' : totalQ}</b><span>全部任务</span></div>
    <div class="t-hero-stat"><b>${qSec.state === 'error' ? '—' : pubQ}</b><span>已发布任务</span></div>
    <div class="t-hero-stat"><b>${rSec.state === 'error' ? '—' : pendingCount}</b><span>待复核提交</span></div>
    <div class="t-hero-stat"><b>${state.sectionStatus.kbs.state === 'error' ? '—' : state.knowledgeBases.length}</b><span>课程知识库</span></div>
  `;

  if (rSec.state === 'error') {
    $('#tOverviewPending').innerHTML = renderSectionBanner(rSec);
  } else {
    const topPending = state.pendingReviews.slice(0, 5);
    $('#tOverviewPending').innerHTML = renderSectionBanner(rSec) + (topPending.length ? `
      <div class="table-scroll" tabindex="0" role="region" aria-label="教学概览待复核提交">
      <table class="clean-table">
        <thead><tr><th>复核 ID</th><th>学生</th><th>题目</th><th>沙箱分 / AI 建议分</th><th>提交时间</th><th>操作</th></tr></thead>
        <tbody>
          ${topPending.map(r => `<tr>
            <td class="mono">#${esc(r.reviewId)}</td>
            <td><b>${esc(r.studentName)}</b></td>
            <td>${esc(r.questionTitle)}</td>
            <td>${r.testScore !== null ? esc(r.testScore) : '—'} / ${r.aiTotalScore !== null ? esc(r.aiTotalScore) : '—'}</td>
            <td>${esc(formatTime(r.createdAt))}</td>
            <td><button class="link" type="button" data-jump-review="${esc(r.reviewId)}">去复核 ${ICON('i-arrow', 'ic sm')}</button></td>
          </tr>`).join('')}
        </tbody>
      </table>
      </div>` : '<div class="empty" style="padding:36px 0">当前没有待复核的学生提交</div>');
  }

  if (qSec.state === 'error') {
    $('#tOverviewTasks').innerHTML = `<div style="grid-column:1/-1">${renderSectionBanner(qSec)}</div>`;
  } else {
    const topTasks = state.questions.slice(0, 3);
    $('#tOverviewTasks').innerHTML = topTasks.map(q => {
      const st = Q_STATUS_BADGE[q.backendStatus] || Q_STATUS_BADGE.draft;
      return `<article class="t-task-item">
        <div class="t-task-item-top">
          <div><h4>${esc(q.title)}</h4><span class="t-chapter">题目 #${esc(q.id)} · 满分 ${esc(q.maxScore)} ${taskLevelBadge(q.taskLevel)}</span></div>
          <span class="q-badge ${st.cls}">${st.label}</span>
        </div>
        <p class="t-task-desc">${esc(q.desc || '暂无题目描述')}</p>
        <div class="t-task-foot">
          <button class="link" type="button" data-view-q-subs="${esc(q.id)}">查看学生提交</button>
          ${q.backendStatus !== 'published'
            ? `<button class="btn btn-primary btn-sm" type="button" data-q-publish="${esc(q.id)}">立即发布</button>`
            : `<button class="btn btn-ghost btn-sm" type="button" data-q-close="${esc(q.id)}">关闭任务</button>`}
        </div>
      </article>`;
    }).join('') + `
      <div class="t-new-task-card">
        <span class="t-new-task-mark">${ICON('i-plus')}</span>
        <b>发布新任务</b>
        <p>发布后学生端刷新即可见</p>
        <button class="btn btn-ghost btn-sm" type="button" data-open-question-modal>新建任务</button>
      </div>`;
  }
}

function renderManageTaskTable(containerSel, summarySel, showCreator) {
  const sec = state.sectionStatus.questions;
  const container = $(containerSel);
  if (!container) return;

  if (sec.state === 'error') {
    if ($(summarySel)) $(summarySel).textContent = '题目列表加载失败';
    container.innerHTML = `<div style="padding:20px">${renderSectionBanner(sec)}</div>`;
    return;
  }

  const total = state.questions.length;
  const pub = state.questions.filter(q => q.backendStatus === 'published').length;
  const draft = state.questions.filter(q => q.backendStatus === 'draft').length;
  const closed = state.questions.filter(q => q.backendStatus === 'closed').length;
  if ($(summarySel)) {
    $(summarySel).textContent = `共 ${total} 项任务 · ${pub} 项已发布 · ${draft} 项草稿 · ${closed} 项已关闭`;
  }

  const banner = renderSectionBanner(sec);
  if (!total) {
    container.innerHTML = `${banner}<div class="empty">当前后端暂无任何题目，点击右上角「新建任务」创建并发布第一道题目。</div>`;
    return;
  }

  container.innerHTML = (banner ? `<div style="padding:16px 20px 0">${banner}</div>` : '') + `
    <div class="table-scroll" tabindex="0" role="region" aria-label="任务管理">
    <table class="clean-table">
      <thead>
        <tr>
          <th>ID</th>
          <th>任务标题与要求</th>
          ${showCreator ? '<th>创建者</th>' : ''}
          <th>满分</th>
          <th>状态</th>
          <th style="text-align:right">操作</th>
        </tr>
      </thead>
      <tbody>
        ${state.questions.map(q => {
          const st = Q_STATUS_BADGE[q.backendStatus] || Q_STATUS_BADGE.draft;
          return `<tr>
            <td class="mono">#${esc(q.id)}</td>
            <td>
              <div class="tbl-title">${esc(q.title)} ${taskLevelBadge(q.taskLevel)}</div>
              <div class="tbl-sub">${esc(q.desc || q.requirement || '')}</div>
            </td>
            ${showCreator ? `<td class="mono">用户 #${esc(q.creatorId ?? '—')}</td>` : ''}
            <td>${esc(q.maxScore)} 分</td>
            <td><span class="q-badge ${st.cls}">${st.label}</span></td>
            <td>
              <div class="row-actions">
                <button class="btn btn-ghost btn-sm" type="button" data-view-q-subs="${esc(q.id)}">查看提交</button>
                <button class="btn btn-ghost btn-sm" type="button" data-q-edit="${esc(q.id)}">编辑</button>
                ${q.backendStatus !== 'published'
                  ? `<button class="btn btn-primary btn-sm" type="button" data-q-publish="${esc(q.id)}">发布</button>`
                  : `<button class="btn btn-ghost btn-sm" type="button" data-q-close="${esc(q.id)}">关闭</button>`}
                <button class="btn btn-danger btn-sm" type="button" data-q-delete="${esc(q.id)}">删除</button>
              </div>
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
    </div>`;
}

function resolveReviewMaxScore(detail) {
  if (typeof detail.maxScore === 'number' && detail.maxScore > 0) return detail.maxScore;
  if (detail.questionId) {
    const q = state.questions.find(item => String(item.id) === String(detail.questionId));
    if (q && q.maxScore > 0) return q.maxScore;
  }
  return 100;
}

function getStudentNameMap() {
  const map = new Map();
  for (const u of state.users) {
    if (u.id) map.set(String(u.id), u.username);
  }
  for (const r of state.pendingReviews) {
    if (r.studentId && r.studentName) map.set(String(r.studentId), r.studentName);
  }
  return map;
}

function getReviewClassIds(review) {
  const matched = [];
  for (const c of state.classes) {
    const ids = (c.studentIds || []).map(String);
    if (review.studentId && ids.includes(String(review.studentId))) {
      matched.push(String(c.id));
      continue;
    }
    // 若待复核记录仅返回 studentName，按用户表反查 ID
    const u = state.users.find(x => x.username && x.username === review.studentName);
    if (u && ids.includes(String(u.id))) matched.push(String(c.id));
  }
  return matched;
}

function renderClassesView(containerSel, summarySel, isAdmin) {
  const root = $(containerSel);
  if (!root) return;
  const cSec = state.sectionStatus.classes;
  if (cSec.state === 'error') {
    if ($(summarySel)) $(summarySel).textContent = '班级数据加载失败';
    root.innerHTML = renderSectionBanner(cSec);
    return;
  }

  const classes = isAdmin
    ? state.classes
    : state.classes.filter(c => !c.teacherId || String(c.teacherId) === String(state.user?.id));
  const totalStudents = new Set(classes.flatMap(c => (c.studentIds || []).map(String))).size;
  if ($(summarySel)) {
    $(summarySel).textContent = `共 ${classes.length} 个班级 · 覆盖 ${totalStudents} 名学生 · 当前已发布 ${state.questions.filter(q => q.backendStatus === 'published').length} 项任务`;
  }

  const banner = renderSectionBanner(cSec);
  if (!classes.length) {
    root.innerHTML = `${banner}<div class="card empty">当前尚未创建班级，点击右上角「新建班级」即可把学生按班级分组管理。</div>`;
    return;
  }

  const nameMap = getStudentNameMap();
  const pubTasks = state.questions.filter(q => q.backendStatus === 'published').length;
  root.innerHTML = `${banner}<div class="class-grid">${classes.map(c => {
    const memberIds = (c.studentIds || []).map(String);
    const pendingInClass = state.pendingReviews.filter(r => getReviewClassIds(r).includes(String(c.id))).length;
    const teacherObj = state.users.find(u => String(u.id) === String(c.teacherId));
    const teacherDisplay = teacherObj?.username || c.teacherName || (c.teacherId ? `教师 #${c.teacherId}` : '未指定教师');
    return `<article class="class-card">
      <div class="class-card-head">
        <div>
          <h3>${esc(c.name)}</h3>
          <span>${esc(c.term || '当前学期')} · 授课教师：${esc(teacherDisplay)}${c.inviteCode ? ` · 邀请码 <b style="font-family:var(--mono);color:var(--brand)">${esc(c.inviteCode)}</b>` : ''}</span>
        </div>
        <span class="tag">${memberIds.length} 人</span>
      </div>
      <div class="class-kpis">
        <div><span>班级人数</span><b>${memberIds.length}</b></div>
        <div><span>待复核提交</span><b>${pendingInClass}</b></div>
        <div><span>已发布任务</span><b>${pubTasks}</b></div>
      </div>
      <div class="class-members">
        ${memberIds.length
          ? memberIds.slice(0, 12).map(id => `<span class="tag">${esc(nameMap.get(id) || `学生 #${id}`)}</span>`).join('') + (memberIds.length > 12 ? `<span class="tag">+${memberIds.length - 12} 人</span>` : '')
          : '<span style="font-size:12px;color:var(--text-3)">暂未添加学生成员</span>'}
      </div>
      <div class="class-card-foot">
        <div style="display:flex;gap:12px;flex-wrap:wrap">
          <button class="link" type="button" data-open-class-portrait="${esc(c.id)}">${ICON('i-spark', 'ic sm')}AI 学情画像</button>
          <button class="link" type="button" data-filter-class-reviews="${esc(c.id)}">待复核队列 ${ICON('i-arrow', 'ic sm')}</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" type="button" data-invite-class="${esc(c.id)}">邀请学生(二维码)</button>
          <button class="btn btn-ghost btn-sm" type="button" data-edit-class="${esc(c.id)}">管理成员</button>
          <button class="btn btn-danger btn-sm" type="button" data-del-class="${esc(c.id)}">删除</button>
        </div>
      </div>
    </article>`;
  }).join('')}</div>`;
}

function openClassModal(editClassId = null) {
  $('#classModalErr').classList.remove('show');
  $('#classForm').reset();
  const existing = editClassId !== null
    ? state.classes.find(c => String(c.id) === String(editClassId))
    : null;

  $('#classModalTitle').textContent = existing ? `管理班级 · ${existing.name}` : '新建班级';
  $('#classEditId').value = existing ? String(existing.id) : '';
  $('#classNameInput').value = existing?.name || '';
  $('#classTermInput').value = existing?.term || '';

  const teachers = state.users.filter(u => u.role === 'teacher' || u.role === 'admin');
  const teacherSel = $('#classTeacherSelect');
  if (teachers.length) {
    const defaultTid = existing?.teacherId || (state.user?.role === 'teacher' ? state.user.id : teachers[0].id);
    teacherSel.innerHTML = teachers.map(t =>
      `<option value="${esc(t.id)}" ${String(t.id) === String(defaultTid) ? 'selected' : ''}>${esc(t.username)} (${esc(t.role)})</option>`
    ).join('');
  } else {
    teacherSel.innerHTML = `<option value="${esc(state.user?.id || '')}">${esc(state.user?.username || '当前教师')}</option>`;
  }

  const students = state.users.filter(u => u.role === 'student');
  const selectedSet = new Set((existing?.studentIds || []).map(String));
  const listEl = $('#classStudentChecklist');
  if (students.length) {
    listEl.innerHTML = students.map(s => `
      <label class="student-check-item">
        <input type="checkbox" name="class_student" value="${esc(s.id)}" ${selectedSet.has(String(s.id)) ? 'checked' : ''}>
        <span>${esc(s.username)} (#${esc(s.id)})</span>
      </label>`).join('');
  } else {
    listEl.innerHTML = '<div style="grid-column:1/-1;font-size:12.5px;color:var(--text-3);padding:8px">当前账号无权限拉取全站用户表，请由管理员在「班级管理」中批量关联学生，或先确保后端返回学生列表。</div>';
  }
  openModal('classModal');
}

function getEnrichedPendingReviews() {
  const tierOrder = { red: 0, yellow: 1, green: 2 };
  const flagPriority = ['script_suspected', 'security_or_injection', 'student_appeal', 'score_gap', 'sudden_jump', 'zero_with_code', 'random_audit'];
  return state.pendingReviews
    .map(r => {
      const maxScore = resolveReviewMaxScore(r);
      const tierInfo = PlatformApi.classifyReviewTier(r, maxScore);
      const flags = Array.isArray(r.riskFlags) ? r.riskFlags : [];
      const topFlagIdx = flags.length ? Math.min(...flags.map(f => { const i = flagPriority.indexOf(f); return i >= 0 ? i : 99; })) : 99;
      return { ...r, maxScore, tierInfo, _sortTier: tierOrder[tierInfo.tier] ?? 2, _sortFlag: topFlagIdx };
    })
    .sort((a, b) => (a._sortTier - b._sortTier) || (a._sortFlag - b._sortFlag) || (Number(b.reviewId) - Number(a.reviewId)));
}

function renderReviewRiskBadges(r) {
  const badges = Array.isArray(r.riskBadges) && r.riskBadges.length
    ? r.riskBadges
    : (r.tierInfo?.tier === 'red' ? [{ code: 'warn', label: r.tierInfo.label, severity: 'red' }] : []);
  if (!badges.length) return '';
  return badges.map(b => `<span class="risk-badge risk-${b.severity === 'yellow' ? 'yellow' : 'red'}">${esc(b.label)}</span>`).join('');
}

function renderReviewRowHtml(r, selectedId) {
  const flags = Array.isArray(r.riskFlags) ? r.riskFlags : [];
  const isScript = flags.includes('script_suspected') || /疑似脚本/.test(r.tierInfo?.label || '');
  const riskHtml = renderReviewRiskBadges(r);
  return `
    <div class="t-sub-wrap">
      <input type="checkbox" class="t-sub-check" data-batch-check="${esc(r.reviewId)}" ${state.selectedBatchReviews.has(String(r.reviewId)) ? 'checked' : ''} aria-label="勾选复核 #${esc(r.reviewId)}">
      <button class="t-submission-row${String(r.reviewId) === String(selectedId) ? ' selected' : ''}" type="button" data-select-review="${esc(r.reviewId)}">
        <span class="t-student-avatar blue">${esc((r.studentName || 'S').slice(0, 1).toUpperCase())}</span>
        <span class="t-submission-main">
          <b>${esc(r.studentName)} · ${esc(r.questionTitle)}</b>
          <span>#${esc(r.reviewId)} · 沙箱 ${r.testScore !== null ? esc(r.testScore) : '—'} · AI ${r.aiTotalScore !== null ? esc(r.aiTotalScore) : '—'}${isScript ? '' : ` · ${r.usedAi ? '用过AI辅导' : '独立作答'}`}</span>
          ${riskHtml ? `<div class="review-row-badges">${riskHtml}</div>` : ''}
        </span>
        <span class="tier-badge tier-${esc(r.tierInfo.tier)}" title="${esc(r.tierInfo.reason)}">${esc(r.tierInfo.tier === 'green' ? '免审绿灯' : (r.tierInfo.tier === 'red' ? '必复核' : '抽检/核对'))}</span>
        ${ICON('i-chev', 'ic sm t-row-chevron')}
      </button>
    </div>`;
}

function getVisiblePendingReviews(enriched = getEnrichedPendingReviews()) {
  return PlatformApi.filterPendingReviews(enriched, {
    tierFilter: state.reviewTierFilter,
    classFilter: state.reviewClassFilter,
    search: state.reviewSearch,
    getClassIds: getReviewClassIds,
    resolveMaxScore: resolveReviewMaxScore,
  });
}

function pruneBatchSelection(visibleReviews) {
  const visibleIdSet = new Set((visibleReviews || []).map(r => String(r.reviewId)));
  for (const id of [...state.selectedBatchReviews]) {
    if (!visibleIdSet.has(String(id))) state.selectedBatchReviews.delete(id);
  }
}

function renderReviewBoard(containerSel) {
  const root = $(containerSel);
  if (!root) return;

  const rSec = state.sectionStatus.reviews;
  if (rSec.state === 'error') {
    root.innerHTML = `<div style="grid-column:1/-1">${renderSectionBanner(rSec)}</div>`;
    return;
  }

  const enriched = getEnrichedPendingReviews();

  const counts = {
    all: enriched.length,
    green: enriched.filter(r => r.tierInfo.tier === 'green').length,
    yellow: enriched.filter(r => r.tierInfo.tier === 'yellow').length,
    red: enriched.filter(r => r.tierInfo.tier === 'red').length,
  };

  const visible = getVisiblePendingReviews(enriched);
  pruneBatchSelection(visible);
  const visibleGreenCount = PlatformApi.selectGreenReviewIds(visible, resolveReviewMaxScore).length;

  if (visible.length && !visible.some(r => String(r.reviewId) === String(state.selectedReviewId))) {
    state.selectedReviewId = visible[0].reviewId;
  }
  const currentId = visible.length ? state.selectedReviewId : null;
  if (mobileReviewId !== null && String(currentId) !== String(mobileReviewId)) mobileReviewId = null;
  root.classList.toggle('show-review-detail', mobileReviewId !== null);
  const selectedCount = state.selectedBatchReviews.size;

  root.innerHTML = `
    <section class="t-card t-card-pad review-list-card" aria-label="待复核提交列表">
      <div class="t-card-title">
        <div><h3>待复核队列（智能分级分流）</h3><p>高置信绿灯可一键批量采纳，黄/红灯优先人工核对</p></div>
        <span class="t-count-badge">${visible.length} 份</span>
      </div>
      ${renderSectionBanner(rSec)}

      <div class="t-review-tools" style="flex-wrap:wrap;margin-bottom:10px">
        <div class="t-filter-row" role="group" aria-label="按置信度分级筛选">
          <button class="t-filter-btn ${state.reviewTierFilter === 'all' ? 'active' : ''}" type="button" data-tier-filter="all">全部 (${counts.all})</button>
          <button class="t-filter-btn ${state.reviewTierFilter === 'red' ? 'active' : ''}" type="button" data-tier-filter="red">必复核红灯 (${counts.red})</button>
          <button class="t-filter-btn ${state.reviewTierFilter === 'yellow' ? 'active' : ''}" type="button" data-tier-filter="yellow">抽检/核对 (${counts.yellow})</button>
          <button class="t-filter-btn ${state.reviewTierFilter === 'green' ? 'active' : ''}" type="button" data-tier-filter="green">免审绿灯 (${counts.green})</button>
        </div>
        ${state.classes.length ? `
          <select class="review-class-select" style="height:34px;padding:0 10px;border:1px solid var(--line-strong);border-radius:999px;font-size:12px;background:#fff">
            <option value="all">全部班级</option>
            ${state.classes.map(c => `<option value="${esc(c.id)}" ${String(state.reviewClassFilter) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>` : ''}
        <label class="t-searchbox" style="max-width:none;flex:1;min-width:140px">
          ${ICON('i-search', 'ic sm')}
          <input class="review-search-input" type="search" value="${esc(state.reviewSearch)}" placeholder="搜索学生、题目或编号">
        </label>
      </div>

      ${state.batchPublishErrors.length ? `
        <div class="state-banner err review-batch-err">
          <span>批量发布有 ${state.batchPublishErrors.length} 份失败：${state.batchPublishErrors.map(item => `#${esc(item.reviewId)}(${esc(item.studentName || '学生')})：${esc(item.error)}`).join('；')}</span>
          <button class="btn btn-ghost btn-sm" type="button" data-dismiss-batch-err>关闭提示</button>
        </div>` : ''}

      <div class="review-list-body">
      ${visible.length ? `
        <div class="batch-bar">
          <span>已选 <b>${selectedCount}</b> 份</span>
          <div class="batch-bar-actions">
            <button class="btn btn-ghost btn-sm" type="button" data-select-all-green>全选绿灯 (${visibleGreenCount})</button>
            ${selectedCount ? `<button class="btn btn-ghost btn-sm" type="button" data-clear-batch-sel>清空</button>` : ''}
            <button class="btn btn-primary btn-sm" type="button" data-batch-publish-reviews ${selectedCount && !state.batchPublishing ? '' : 'disabled'}>
              ${state.batchPublishing ? '发布中…' : `一键发布 (${selectedCount})`}
            </button>
          </div>
        </div>
        <div class="t-submission-list">
          ${visible.map(r => renderReviewRowHtml(r, currentId)).join('')}
        </div>` : `
        <div class="t-empty-state">
          ${ICON('i-check')}
          <b>当前筛选条件下没有待复核提交</b>
          <span>可切换分级/班级筛选，或点击右上角刷新同步最新队列</span>
        </div>`}
      </div>
    </section>

    <aside class="t-card t-card-pad t-detail-card" aria-label="复核详情">
      <div class="t-card-title">
        <div><button class="btn btn-ghost btn-sm review-back" type="button" data-review-back>返回提交列表</button><h3>复核工作台</h3><p>左看代码与日志，右看风险诊断并直接打分（Ctrl+Enter 快速发布）</p></div>
      </div>
      <div class="t-detail-body review-detail-slot">
        ${currentId ? '<div class="empty" style="padding:48px 0">正在加载复核详情…</div>' : '<div class="t-empty-state"><b>未选择提交</b><span>从左侧选择一份待复核记录查看详情</span></div>'}
      </div>
    </aside>
  `;

  let searchComposing = false;
  const searchInput = $('.review-search-input', root);
  const applyReviewSearchFilter = () => {
    const filtered = getVisiblePendingReviews(enriched);
    pruneBatchSelection(filtered);
    const filteredGreenCount = PlatformApi.selectGreenReviewIds(filtered, resolveReviewMaxScore).length;
    const badge = $('.t-count-badge', root);
    if (badge) badge.textContent = `${filtered.length} 份`;
    const listBody = $('.review-list-body', root);
    if (!listBody) return;
    const selId = filtered.some(r => String(r.reviewId) === String(state.selectedReviewId))
      ? state.selectedReviewId
      : (filtered[0]?.reviewId ?? null);
    const selCnt = state.selectedBatchReviews.size;
    listBody.innerHTML = filtered.length ? `
      <div class="batch-bar">
        <span>已选 <b>${selCnt}</b> 份</span>
        <div class="batch-bar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-select-all-green>全选绿灯 (${filteredGreenCount})</button>
          ${selCnt ? `<button class="btn btn-ghost btn-sm" type="button" data-clear-batch-sel>清空</button>` : ''}
          <button class="btn btn-primary btn-sm" type="button" data-batch-publish-reviews ${selCnt && !state.batchPublishing ? '' : 'disabled'}>
            ${state.batchPublishing ? '发布中…' : `一键发布 (${selCnt})`}
          </button>
        </div>
      </div>
      <div class="t-submission-list">
        ${filtered.map(r => renderReviewRowHtml(r, selId)).join('')}
      </div>` : `
      <div class="t-empty-state">
        ${ICON('i-check')}
        <b>当前筛选条件下没有待复核提交</b>
        <span>可切换分级/班级筛选，或点击右上角刷新同步最新队列</span>
      </div>`;
  };
  searchInput?.addEventListener('compositionstart', () => { searchComposing = true; });
  searchInput?.addEventListener('compositionend', e => {
    searchComposing = false;
    state.reviewSearch = e.target.value;
    applyReviewSearchFilter();
  });
  searchInput?.addEventListener('input', e => {
    state.reviewSearch = e.target.value;
    if (searchComposing || e.isComposing) return;
    applyReviewSearchFilter();
  });
  $('.review-class-select', root)?.addEventListener('change', e => {
    state.reviewClassFilter = e.target.value;
    renderReviewBoard(containerSel);
  });

  if (currentId) {
    loadAndRenderReviewDetail(containerSel, currentId);
  }
}

async function loadAndRenderReviewDetail(containerSel, reviewId) {
  const root = $(containerSel);
  const slot = root ? $('.review-detail-slot', root) : null;
  if (!slot) return;

  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const revision = ++reviewDetailRevision;
  const signal = newScopedSignal('reviewDetail');

  let detail = state.reviewDetails.get(String(reviewId));
  const listItem = state.pendingReviews.find(r => String(r.reviewId) === String(reviewId));
  if (!detail) {
    try {
      const remote = await PlatformApi.getReviewDetail(reviewId, { signal });
      if (!isSessionAlive(epoch, uid) || revision !== reviewDetailRevision) return;
      detail = listItem ? {
        ...listItem,
        ...remote,
        studentName: listItem.studentName || remote.studentName,
        questionTitle: listItem.questionTitle || remote.questionTitle,
        warningMessage: remote.warningMessage || listItem.warningMessage || '',
      } : remote;
      state.reviewDetails.set(String(reviewId), detail);
    } catch (e) {
      if (e?.abortedByCaller || !isSessionAlive(epoch, uid) || revision !== reviewDetailRevision) return;
      if (!listItem) {
        slot.innerHTML = `<div class="state-banner err"><span>加载详情失败：${esc(e.message)}</span></div>`;
        return;
      }
      detail = listItem;
    }
  }

  if (!isSessionAlive(epoch, uid) || String(state.selectedReviewId) !== String(reviewId)) return;

  const maxScore = resolveReviewMaxScore(detail);
  const tierInfo = PlatformApi.classifyReviewTier(detail, maxScore);
  const flags = Array.isArray(detail.riskFlags) ? detail.riskFlags : [];
  const isScript = flags.includes('script_suspected') || /疑似脚本/.test(tierInfo.label || '');
  const riskBadgesHtml = renderReviewRiskBadges({ ...detail, tierInfo });
  const savedDraft = state.reviewDrafts.get(String(reviewId)) || { score: '', feedback: '' };
  const criteriaHtml = detail.criterionScores?.length
    ? `<details><summary>展开评分细则 (${detail.criterionScores.length} 项)</summary><ul class="bullets" style="margin-top:6px">${detail.criterionScores.map(c =>
        `<li><b>${esc(c.criterion)}</b>（${esc(c.score)} / ${esc(c.max_score)} 分）：${esc(c.reason || c.comment || '')}</li>`
      ).join('')}</ul></details>`
    : '';
  const codeLines = String(detail.code || '# 无源码内容').replace(/\r\n/g, '\n').split('\n');
  const numberedCodeHtml = `<div class="review-code-lines">${codeLines.map((ln, idx) =>
    `<div class="review-code-line"><span class="ln">${idx + 1}</span><span class="src">${esc(ln || ' ')}</span></div>`
  ).join('')}</div>`;
  const conciseWarn = detail.warningSummary || detail.warningMessage || '';

  slot.innerHTML = `
    <div class="review-wb-top">
      <div class="review-wb-head-meta">
        <div class="t-detail-student">
          <span class="t-student-avatar blue">${esc((detail.studentName || 'S').slice(0, 1).toUpperCase())}</span>
          <div>
            <b>${esc(detail.studentName)} · ${esc(detail.questionTitle)}</b>
            <span>复核 #${esc(detail.reviewId)}${detail.submissionId ? ` · 提交 #${esc(detail.submissionId)}` : ''}${detail.createdAt ? ` · ${esc(formatTime(detail.createdAt))}` : ''}</span>
            <div class="review-wb-title-row">
              ${taskLevelBadge(detail.taskLevel)}
              ${isScript ? '' : usedAiBadge(detail.usedAi)}
              ${riskBadgesHtml}
            </div>
          </div>
        </div>
      </div>
      <div class="review-wb-scores">
        <div class="review-score-pill"><span>沙箱分</span><b>${detail.testScore !== null ? esc(detail.testScore) : '—'}</b></div>
        <div class="review-score-pill"><span>AI 建议</span><b>${detail.aiTotalScore !== null ? esc(detail.aiTotalScore) : '—'}</b></div>
        <div class="review-score-pill"><span>满分</span><b>${esc(maxScore)}</b></div>
      </div>
    </div>

    <div class="review-wb-split">
      <div class="review-wb-left">
        <div class="review-code-tabs">
          <div class="seg" role="tablist">
            <button type="button" class="on" data-rev-code-tab="code">学生源码 (${codeLines.length} 行)</button>
            <button type="button" data-rev-code-tab="log">沙箱运行日志</button>
          </div>
        </div>
        <div data-rev-code-panel="code">${numberedCodeHtml}</div>
        <div data-rev-code-panel="log" hidden>
          <pre class="t-code-sample review-wb-code"><code>${esc(detail.testLog || '暂无沙箱运行日志')}</code></pre>
        </div>
      </div>

      <div class="review-wb-right">
        ${isScript ? `
          <div class="review-risk-card">
            <b>🤖 判定为疑似脚本 / Computer Use 代写</b>
            <div>${esc(conciseWarn || '检测到异常输入突增或自动化特征，请结合左侧代码重点核验。')}</div>
          </div>` : (conciseWarn ? `
          <div class="review-risk-card ${tierInfo.tier === 'yellow' ? 'yellow' : ''}">
            <b>⚠ 复核触发提醒（${esc(tierInfo.label)}）</b>
            <div>${esc(conciseWarn)}</div>
          </div>` : '')}

        ${detail.appealStatus === 'pending' ? `
          <div class="review-risk-card">
            <b>📣 学生发起 48h 成绩复议</b>
            <div>申诉理由：${esc(detail.appealReason || '申请复核')}</div>
          </div>` : ''}

        ${(detail.aiFeedback || detail.aiIssues || criteriaHtml) ? `
          <div class="review-ai-compact">
            <div class="ai-flag"><span class="src src-ai">AI 初评参考</span>${detail.aiTotalScore !== null ? `建议 ${esc(detail.aiTotalScore)} 分` : ''}</div>
            ${detail.aiFeedback ? `<p>${esc(detail.aiFeedback)}</p>` : ''}
            ${detail.aiIssues && detail.aiIssues !== '无' ? `<p style="color:var(--err)"><b>问题：</b>${esc(detail.aiIssues)}</p>` : ''}
            ${criteriaHtml}
          </div>` : ''}

        ${detail.published ? `
          <div class="t-resolved-note">
            ${ICON('i-check', 'ic sm')}
            <span>该提交已发布最终成绩（${detail.finalScore !== null ? esc(detail.finalScore) : '—'} 分），不可重复发布。</span>
          </div>` : `
          <div class="review-grade-card">
            <div class="review-quick-actions">
              <button type="button" data-apply-ai-ref="${esc(detail.reviewId)}">一键采纳 AI (${detail.aiTotalScore ?? detail.testScore ?? '—'}分)</button>
              <button type="button" class="danger-quick" data-quick-zero-script>判 0 分（疑似脚本代写）</button>
              <button type="button" data-quick-revise>建议订正重交</button>
            </div>
            <form class="review-publish-form" data-publish-review-form="${esc(detail.reviewId)}" data-max-score="${esc(maxScore)}">
              <div class="form-row-2">
                <div class="field">
                  <label>最终成绩（0 – ${esc(maxScore)} 整数）*</label>
                  <input name="final_score" type="number" step="1" min="0" max="${esc(maxScore)}" value="${esc(savedDraft.score)}" required placeholder="输入整数分">
                </div>
                <div class="field">
                  <label>快捷评语</label>
                  <select class="feedback-preset-select">
                    <option value="">自定义填写</option>
                    <option value="代码逻辑清晰，测试用例与边界处理完整，确认通过。">逻辑清晰，确认通过</option>
                    <option value="核心思路正确，但边界条件或代码规范仍有改进空间，建议复盘优化。">核心正确，建议优化边界</option>
                    <option value="部分用例未通过，请结合沙箱日志排查分支与边界条件后重新提交。">未通过，请订正后重交</option>
                    <option value="检测到高度疑似脚本或外部 AI 代写行为，本次记 0 分，请联系教师进行口头代码复述核验。">疑似脚本代写（判0分）</option>
                  </select>
                </div>
              </div>
              <div class="field">
                <label>教师评语 *</label>
                <textarea name="teacher_feedback" rows="3" required placeholder="输入评语（Ctrl+Enter 快速发布并切换下一份）">${esc(savedDraft.feedback)}</textarea>
              </div>
              <div class="t-detail-foot" style="margin-top:6px">
                <span class="t-detail-foot-note">Ctrl+Enter 发布 · ↑/↓ 切题</span>
                <button class="btn btn-primary btn-sm" type="submit">${ICON('i-check', 'ic sm')}发布最终成绩</button>
              </div>
            </form>
          </div>`}
      </div>
    </div>
  `;

  $$('[data-rev-code-tab]', slot).forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.revCodeTab;
      $$('[data-rev-code-tab]', slot).forEach(b => b.classList.toggle('on', b.dataset.revCodeTab === target));
      $$('[data-rev-code-panel]', slot).forEach(p => { p.hidden = p.dataset.revCodePanel !== target; });
    });
  });

  const scoreInput = $('input[name="final_score"]', slot);
  const fbTa = $('textarea[name="teacher_feedback"]', slot);
  const preset = $('.feedback-preset-select', slot);
  const saveReviewDraft = () => {
    state.reviewDrafts.set(String(reviewId), {
      score: scoreInput?.value ?? '',
      feedback: fbTa?.value ?? '',
    });
  };
  scoreInput?.addEventListener('input', saveReviewDraft);
  fbTa?.addEventListener('input', saveReviewDraft);
  fbTa?.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      $('[data-publish-review-form]', slot)?.requestSubmit();
    }
  });
  preset?.addEventListener('change', () => {
    if (preset.value && fbTa) {
      fbTa.value = preset.value;
      saveReviewDraft();
    }
  });
  $('[data-quick-zero-script]', slot)?.addEventListener('click', () => {
    if (scoreInput) scoreInput.value = '0';
    if (fbTa) fbTa.value = '检测到高度疑似脚本或外部 AI 代写行为，本次记 0 分，请联系任课教师进行代码思路复述核验。';
    saveReviewDraft();
    toast('已填入「疑似脚本代写 0 分」方案，核对后可按 Ctrl+Enter 发布');
  });
  $('[data-quick-revise]', slot)?.addEventListener('click', () => {
    const base = detail.testScore !== null ? Math.round(detail.testScore) : 0;
    if (scoreInput) scoreInput.value = String(Math.max(0, Math.min(maxScore, base)));
    if (fbTa) fbTa.value = '部分用例或边界条件未通过，请结合页面中的逐行改进建议订正代码后重新提交。';
    saveReviewDraft();
  });
  const applyRefBtn = $('[data-apply-ai-ref]', slot);
  applyRefBtn?.addEventListener('click', () => {
    const refScore = detail.aiTotalScore ?? detail.testScore;
    if (refScore !== null && scoreInput) {
      const clamped = Math.max(0, Math.min(maxScore, Math.round(refScore)));
      scoreInput.value = String(clamped);
    }
    if (detail.aiFeedback && fbTa) {
      fbTa.value = detail.aiFeedback;
    }
    saveReviewDraft();
    toast('已填入 AI 建议，核对后可按 Ctrl+Enter 发布');
  });
}

function renderKbManager(containerSel) {
  const root = $(containerSel);
  if (!root) return;

  const kbSec = state.sectionStatus.kbs;
  if (kbSec.state === 'error') {
    root.innerHTML = renderSectionBanner(kbSec);
    return;
  }
  if (!state.knowledgeBases.length) {
    root.innerHTML = `${renderSectionBanner(kbSec)}<div class="card empty">当前暂无课程知识库，点击右上角「新建知识库」开始创建。</div>`;
    return;
  }

  const currentKb = state.knowledgeBases.find(k => String(k.id) === String(state.selectedKbId)) || state.knowledgeBases[0];
  state.selectedKbId = currentKb.id;
  const docSec = state.sectionStatus.docs;

  root.innerHTML = `
    ${renderSectionBanner(kbSec)}
    <div class="kb-manage-grid">
      <div class="card panel">
        <div class="panel-head"><h3>知识库列表</h3><span class="tag">${state.knowledgeBases.length} 个</span></div>
        <div class="kb-list">
          ${state.knowledgeBases.map(kb => `
            <button type="button" class="kb-list-item ${String(kb.id) === String(currentKb.id) ? 'active' : ''}" data-select-kb="${esc(kb.id)}">
              <b>${esc(kb.name)}</b>
              <span>ID #${esc(kb.id)}${kb.description ? ` · ${esc(kb.description)}` : ''}</span>
            </button>`).join('')}
        </div>
      </div>

      <div class="card panel">
        <div class="panel-head">
          <div>
            <h3>${esc(currentKb.name)}</h3>
            <p style="font-size:12px;color:var(--text-3);margin-top:2px">${esc(currentKb.description || `知识库 ID #${currentKb.id}`)}</p>
          </div>
          <label class="btn btn-primary btn-sm" style="cursor:pointer">
            ${ICON('i-upload', 'ic sm')}上传文档
            <input type="file" class="kb-upload-input" data-kb-id="${esc(currentKb.id)}" hidden>
          </label>
        </div>
        ${docSec.state === 'error' ? renderSectionBanner(docSec) : (renderSectionBanner(docSec) + (state.documents.length ? `
          <div class="table-scroll" tabindex="0" role="region" aria-label="课程知识库文档">
          <table class="clean-table">
            <thead><tr><th>ID</th><th>文件名</th><th>类型</th><th>状态</th><th>上传时间</th><th style="text-align:right">操作</th></tr></thead>
            <tbody>
              ${state.documents.map(doc => `<tr>
                <td class="mono">#${esc(doc.id)}</td>
                <td><b>${esc(doc.name)}</b></td>
                <td class="mono">${esc(doc.filetype || '—')}</td>
                <td><span class="tag">${esc(doc.status || '已入库')}</span></td>
                <td>${esc(formatTime(doc.createdAt))}</td>
                <td style="text-align:right"><button class="btn btn-danger btn-sm" type="button" data-del-doc="${esc(doc.id)}">${ICON('i-trash', 'ic sm')}删除</button></td>
              </tr>`).join('')}
            </tbody>
          </table>
          </div>` : '<div class="empty" style="padding:48px 0">该知识库暂无已上传文档，点击右上角「上传文档」添加课程讲义。</div>'))}
      </div>
    </div>`;
}

/* =========================================================
   三、管理员专属视图
   ========================================================= */
function renderAdminOverview() {
  const uSec = state.sectionStatus.users;
  const qSec = state.sectionStatus.questions;
  const rSec = state.sectionStatus.reviews;
  const totalUsers = state.users.length;
  const studentCnt = state.users.filter(u => u.role === 'student').length;
  const teacherCnt = state.users.filter(u => u.role === 'teacher').length;
  const adminCnt = state.users.filter(u => u.role === 'admin').length;

  $('#aHeroChip').innerHTML = `${ICON('i-shield', 'ic sm')}管理员：${esc(state.user?.username || '')}`;
  $('#aHeroStats').innerHTML = `
    <div class="t-hero-stat"><b>${uSec.state === 'error' ? '—' : totalUsers}</b><span>全站用户总数</span></div>
    <div class="t-hero-stat"><b>${qSec.state === 'error' ? '—' : state.questions.length}</b><span>全站题目总数</span></div>
    <div class="t-hero-stat"><b>${rSec.state === 'error' ? '—' : state.pendingReviews.length}</b><span>全站待复核</span></div>
    <div class="t-hero-stat"><b>${state.sectionStatus.kbs.state === 'error' ? '—' : state.knowledgeBases.length}</b><span>全站知识库</span></div>
  `;

  if (uSec.state === 'error') {
    $('#aRoleBreakdown').innerHTML = renderSectionBanner(uSec);
  } else {
    const pct = n => (totalUsers ? Math.round((n / totalUsers) * 100) : 0);
    $('#aRoleBreakdown').innerHTML = `
      <div class="chap-list">
        <div class="chap-row"><div class="row1">学生账号 (student)<span>${studentCnt} 人</span></div><div class="progress brand"><i style="width:${pct(studentCnt)}%"></i></div></div>
        <div class="chap-row"><div class="row1">教师账号 (teacher)<span>${teacherCnt} 人</span></div><div class="progress"><i style="width:${pct(teacherCnt)}%"></i></div></div>
        <div class="chap-row"><div class="row1">管理员账号 (admin)<span>${adminCnt} 人</span></div><div class="progress"><i style="width:${pct(adminCnt)}%"></i></div></div>
      </div>`;
  }

  if (rSec.state === 'error') {
    $('#aOverviewPending').innerHTML = renderSectionBanner(rSec);
  } else {
    const topPending = state.pendingReviews.slice(0, 5);
    $('#aOverviewPending').innerHTML = topPending.length ? `
      <ul class="fb-list">
        ${topPending.map(r => `
          <li class="fb-item" data-jump-review="${esc(r.reviewId)}">
            <h4>${esc(r.studentName)} · ${esc(r.questionTitle)}</h4>
            <div class="meta"><span class="src src-ai">待复核</span>复核 #${esc(r.reviewId)}</div>
            <div class="score"><b>${r.aiTotalScore !== null ? esc(r.aiTotalScore) : '—'}</b><small>AI 建议分</small></div>
          </li>`).join('')}
      </ul>` : '<div class="empty" style="padding:36px 0">全站暂无待复核提交</div>';
  }
}

function renderAdminUsers() {
  const uSec = state.sectionStatus.users;
  if (uSec.state === 'error') {
    $('#aUsersSummary').textContent = '用户列表加载失败';
    $('#aUsersTable').innerHTML = `<div style="padding:20px">${renderSectionBanner(uSec)}</div>`;
    return;
  }

  const kw = state.userSearch.trim().toLowerCase();
  const list = state.users.filter(u => {
    const matchRole = state.userFilterRole === 'all' || u.role === state.userFilterRole;
    const matchKw = !kw || `${u.username} ${u.id} ${u.role}`.toLowerCase().includes(kw);
    return matchRole && matchKw;
  });

  $('#aUsersSummary').textContent = `全站共 ${state.users.length} 个账号 · 当前筛选显示 ${list.length} 个`;
  $('#aUsersTable').innerHTML = renderSectionBanner(uSec) + (list.length ? `
    <div class="table-scroll" tabindex="0" role="region" aria-label="账号管理">
    <table class="clean-table">
      <thead><tr><th>用户 ID</th><th>用户名</th><th>角色权限</th><th>权限说明</th></tr></thead>
      <tbody>
        ${list.map(u => {
          const roleCfg = ROLE_META[u.role] || { label: u.role, hint: '' };
          return `<tr>
            <td class="mono">#${esc(u.id)}</td>
            <td><b>${esc(u.username)}</b>${String(u.id) === String(state.user?.id) ? ' <span class="tag">当前登录</span>' : ''}</td>
            <td><span class="role-badge role-${esc(u.role)}">${esc(roleCfg.label)} (${esc(u.role)})</span></td>
            <td style="color:var(--text-2);font-size:13px">${esc(roleCfg.hint)}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
    </div>` : '<div class="empty">没有符合条件的用户账号</div>');
}

/* =========================================================
   弹窗：新建 / 编辑题目（H06 完整详情保护 + M05 两阶段发布重试）
   ========================================================= */
const modalOpeners = new Map();

function fitOpenModals() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  $$('.modal-backdrop.open').forEach(backdrop => {
    backdrop.style.setProperty('--dialog-height', viewport.height + 'px');
    backdrop.style.setProperty('--dialog-top', viewport.offsetTop + 'px');
  });
}

window.visualViewport?.addEventListener('resize', fitOpenModals);
window.visualViewport?.addEventListener('scroll', fitOpenModals);

function openModal(id) {
  const backdrop = document.getElementById(id);
  if (!backdrop || backdrop.classList.contains('open')) return;
  modalOpeners.set(id, document.activeElement);
  backdrop.classList.add('open');
  fitOpenModals();
  $('[data-close-modal]', backdrop)?.focus({ preventScroll: true });
}

function closeModal(id, restoreFocus = true) {
  const backdrop = document.getElementById(id);
  if (!backdrop?.classList.contains('open')) return;
  backdrop.classList.remove('open');
  if (restoreFocus) modalOpeners.get(id)?.focus({ preventScroll: true });
  modalOpeners.delete(id);
}

document.addEventListener('keydown', e => {
  const open = $$('.modal-backdrop.open');
  const dialog = e.target.closest('.modal-backdrop.open') || open.at(-1);
  if (!dialog) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal(dialog.id);
  } else if (e.key === 'Tab') {
    const stops = $$('button, input, select, textarea, a[href], summary, [tabindex="0"]', dialog)
      .filter(el => !el.disabled && el.getClientRects().length);
    const first = stops[0], last = stops.at(-1);
    if (!stops.length || (e.shiftKey && e.target === first) || (!e.shiftKey && e.target === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }
  }
});

function appendCaseRow(data = {}) {
  const row = document.createElement('div');
  row.className = 'dyn-row case-row';
  if (data.id) row.dataset.caseId = String(data.id);
  row.innerHTML = `
    <input type="text" class="c-input" placeholder="输入数据（如：[1, 2, 4]）" value="${esc(data.input ?? '')}">
    <input type="text" class="c-expected" placeholder="期望输出（如：2）" value="${esc(data.expected ?? '')}">
    <input type="text" class="c-desc" placeholder="说明（选填）" value="${esc(data.label ?? '')}">
    <label class="dyn-check"><input type="checkbox" class="c-hidden" ${data.isHidden ? 'checked' : ''}> 隐藏</label>
    <button type="button" class="icon-btn dark-ic" data-remove-row title="删除">${ICON('i-x', 'ic sm')}</button>
  `;
  $('#qCaseRows').appendChild(row);
}

const KNOWN_RUBRIC_TYPES = ['logic', 'test', 'style', 'efficiency'];
function appendRubricRow(data = {}) {
  const row = document.createElement('div');
  row.className = 'dyn-row rubric-row';
  if (data.id) row.dataset.rubricId = String(data.id);
  const rawType = typeof data.type === 'string' && data.type.trim() ? data.type.trim() : 'logic';
  const typeOptions = KNOWN_RUBRIC_TYPES.includes(rawType)
    ? KNOWN_RUBRIC_TYPES
    : [rawType, ...KNOWN_RUBRIC_TYPES];
  row.innerHTML = `
    <input type="text" class="r-criterion" placeholder="评分维度" value="${esc(data.criterion ?? '')}" required>
    <input type="number" class="r-score" min="1" max="1000" placeholder="分值" value="${esc(data.score ?? '')}" required>
    <select class="r-type" title="评分类型">
      ${typeOptions.map(t => `<option value="${esc(t)}" ${t === rawType ? 'selected' : ''}>${esc(t)}</option>`).join('')}
    </select>
    <input type="text" class="r-desc" placeholder="评分细则说明（选填）" value="${esc(data.description ?? '')}">
    <button type="button" class="icon-btn dark-ic" data-remove-row title="删除">${ICON('i-x', 'ic sm')}</button>
  `;
  $('#qRubricRows').appendChild(row);
}

function hidePublishRetryBar() {
  state.pendingPublishQuestionId = null;
  if ($('#qPublishRetryBar')) $('#qPublishRetryBar').hidden = true;
}

function renderQuestionTargetClasses(selectedIds = []) {
  const box = $('#qTargetClassesBox');
  if (!box) return;
  const selSet = new Set((selectedIds || []).map(String));
  const classes = Array.isArray(state.classes) ? state.classes : [];
  if (!classes.length) {
    box.innerHTML = '<span style="font-size:12px;color:var(--ink-muted)">暂无班级列表（默认面向全部班级）</span>';
    return;
  }
  box.innerHTML = classes.map(c => `
    <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;cursor:pointer">
      <input type="checkbox" class="q-target-class-chk" value="${esc(c.id)}" ${selSet.has(String(c.id)) ? 'checked' : ''}>
      <span>${esc(c.name)}${c.term ? `（${esc(c.term)}）` : ''}</span>
    </label>
  `).join('');
}

function getSelectedQuestionTargetClassIds() {
  return $$('.q-target-class-chk:checked')
    .map(el => Number(el.value))
    .filter(n => Number.isInteger(n) && n > 0);
}

async function openQuestionModal(editQuestionId = null) {
  $('#qModalErr').classList.remove('show');
  hidePublishRetryBar();
  $('#questionForm').reset();
  $('#qCaseRows').innerHTML = '';
  $('#qRubricRows').innerHTML = '';

  const aiSel = $('#aiGenKb');
  aiSel.innerHTML = state.knowledgeBases.length
    ? state.knowledgeBases.map(kb => `<option value="${esc(kb.id)}">${esc(kb.name)} (#${esc(kb.id)})</option>`).join('')
    : '<option value="">暂无知识库</option>';

  if (editQuestionId !== null) {
    // H06：编辑前必须先从后端拉取完整题目详情，缺少用例或量规字段时禁止覆盖保存
    const epoch = sessionEpoch;
    const uid = state.user?.id;
    const signal = newScopedSignal('editQuestionDetail');
    $('#qModalTitle').textContent = `加载题目 #${editQuestionId} 详情…`;
    $('#qSubmitBtn').disabled = true;
    $('#qSubmitBtn').textContent = '加载中…';
    openModal('questionModal');

    try {
      const detail = await PlatformApi.getQuestionDetail(editQuestionId, { signal });
      if (!isSessionAlive(epoch, uid)) return;
      if (!detail.hasTestCases || !detail.hasRubrics) {
        $('#qModalTitle').textContent = `编辑任务 #${editQuestionId}`;
        $('#qModalErr').textContent = '题目详情缺少完整的测试用例或评分量规字段，为防止覆盖丢失原有评分配置，已禁止保存。';
        $('#qModalErr').classList.add('show');
        $('#qSubmitBtn').disabled = true;
        $('#qSubmitBtn').textContent = '禁止覆盖保存';
        return;
      }

      $('#qModalTitle').textContent = `编辑任务 #${detail.id}`;
      $('#qEditId').value = String(detail.id);
      $('#qTitle').value = detail.title || '';
      $('#qEntry').value = detail.entryPoint || '';
      $('#qLang').value = detail.language || 'python';
      $('#qMaxScore').value = detail.maxScore || 100;
      $('#qTaskLevel').value = detail.taskLevel === 'challenge' ? 'challenge' : 'basic';
      renderQuestionTargetClasses(detail.targetClassIds || []);
      $('#qInitialStatus').value = detail.backendStatus === 'published' ? 'published' : 'draft';
      $('#qInitialStatus').disabled = true;
      $('#qDesc').value = detail.desc || '';
      $('#qReq').value = detail.requirement || '';

      detail.allCases.forEach(c => appendCaseRow(c));
      if (!detail.allCases.length) appendCaseRow({});
      detail.rubrics.forEach(r => appendRubricRow(r));
      if (!detail.rubrics.length) appendRubricRow({ criterion: '功能正确性', score: detail.maxScore || 100, type: 'logic' });

      $('#qSubmitBtn').disabled = false;
      $('#qSubmitBtn').textContent = '保存修改';
    } catch (err) {
      if (err?.abortedByCaller || !isSessionAlive(epoch, uid)) return;
      $('#qModalErr').textContent = `加载完整题目详情失败：${err.message}。已禁用保存以避免覆盖原配置。`;
      $('#qModalErr').classList.add('show');
      $('#qSubmitBtn').disabled = true;
      $('#qSubmitBtn').textContent = '加载失败';
    }
    return;
  }

  $('#qModalTitle').textContent = '新建课程任务';
  $('#qEditId').value = '';
  $('#qInitialStatus').disabled = false;
  $('#qInitialStatus').value = 'published';
  $('#qTaskLevel').value = 'basic';
  renderQuestionTargetClasses([]);
  $('#qSubmitBtn').disabled = false;
  appendCaseRow({ label: '公开样例 1' });
  appendRubricRow({ criterion: '功能正确性与边界处理', score: 100, type: 'logic', description: '通过所有公开与隐藏测试用例' });
  $('#qSubmitBtn').textContent = '创建任务';
  openModal('questionModal');
}

async function openTaskSubmissionsModal(questionId) {
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const revision = ++taskSubsRevision;
  const signal = newScopedSignal('taskSubs');

  const q = state.questions.find(item => String(item.id) === String(questionId));
  $('#taskSubsTitle').textContent = `提交详情 · ${q ? q.title : `题目 #${questionId}`}`;
  $('#taskSubsSub').textContent = `题目 ID #${questionId}`;
  $('#taskSubsBody').innerHTML = '<div class="empty" style="padding:48px 0">正在查询学生提交记录…</div>';
  openModal('taskSubsModal');

  try {
    const res = await PlatformApi.getQuestionSubmissions(questionId, { signal });
    if (!isSessionAlive(epoch, uid) || revision !== taskSubsRevision) return;
    const subs = res.items;
    if (!subs.length) {
      $('#taskSubsBody').innerHTML = '<div class="empty" style="padding:48px 0">目前还没有学生提交这道任务</div>';
      return;
    }
    $('#taskSubsBody').innerHTML = `
      ${res.invalidCount ? `<div class="state-banner warn"><span>已跳过 ${res.invalidCount} 条缺少合法 ID 的异常提交记录</span></div>` : ''}
      <div class="table-scroll" tabindex="0" role="region" aria-label="任务提交记录">
      <table class="clean-table">
        <thead><tr><th>提交 ID</th><th>学生</th><th>AI 辅助标记</th><th>提交时间</th><th>测试分 / AI分</th><th>最终成绩</th><th>状态</th></tr></thead>
        <tbody>
          ${subs.map(s => `<tr>
            <td class="mono">#${esc(s.id)}</td>
            <td><b>${esc(s.studentName || `学生 #${s.studentId ?? '—'}`)}</b></td>
            <td>${usedAiBadge(s.usedAi)}</td>
            <td>${esc(formatTime(s.createdAt))}</td>
            <td>${s.testScore !== null ? esc(s.testScore) : '—'} / ${s.aiTotalScore !== null ? esc(s.aiTotalScore) : '—'}</td>
            <td><b>${s.published && s.finalScore !== null ? `${esc(s.finalScore)} 分` : '—'}</b></td>
            <td><span class="t-status ${s.published ? 't-status-passed' : 't-status-pending'}">${s.published ? '已发布成绩' : '待复核'}</span></td>
          </tr>`).join('')}
        </tbody>
      </table>
      </div>`;
  } catch (e) {
    if (e?.abortedByCaller || !isSessionAlive(epoch, uid) || revision !== taskSubsRevision) return;
    $('#taskSubsBody').innerHTML = `<div class="state-banner err"><span>查询失败：${esc(e.message)}</span></div>`;
  }
}

/* =========================================================
   事件绑定
   ========================================================= */
$$('[data-login-role]').forEach(btn => {
  btn.addEventListener('click', () => setLoginRole(btn.dataset.loginRole));
});

$('#loginApiBase')?.addEventListener('input', e => updateHttpWarn(e.target.value));

let pendingJoinInviteCode = '';
let loginInviteMode = 'register'; // register | login
let activeInviteClassId = null;
let lastRosterCreatedAccounts = [];

function parseJoinCodeFromHash() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [pathPart, queryStr] = hash.split('?');
  if (pathPart !== 'join') return '';
  const code = new URLSearchParams(queryStr || '').get('code') || '';
  return code.trim().toUpperCase();
}

async function setupLoginInviteBanner(code) {
  pendingJoinInviteCode = (code || '').trim().toUpperCase();
  const banner = $('#loginInviteBanner');
  const infoEl = $('#loginInviteInfo');
  const submitBtn = $('#loginSubmitBtn');
  if (!banner || !infoEl) return;
  if (!pendingJoinInviteCode) {
    banner.hidden = true;
    if (submitBtn) submitBtn.innerHTML = `登录进入系统 ${ICON('i-arrow', 'ic sm')}`;
    return;
  }
  setLoginRole('student');
  banner.hidden = false;
  infoEl.textContent = `🎓 正在验证班级邀请码 ${pendingJoinInviteCode}…`;
  try {
    const info = await PlatformApi.getClassInviteInfo(pendingJoinInviteCode);
    infoEl.textContent = `🎓 受邀加入「${info.name}」（${info.term || '当前学期'} · 教师：${info.teacher_name}）`;
  } catch (err) {
    infoEl.textContent = `⚠ 邀请码 ${pendingJoinInviteCode} 无效或已关闭：${err.message}`;
  }
  const syncModeUI = () => {
    $$('[data-invite-mode]').forEach(b => b.classList.toggle('on', b.dataset.inviteMode === loginInviteMode));
    if (submitBtn) {
      submitBtn.innerHTML = loginInviteMode === 'register'
        ? `注册学生账号并加入班级 ${ICON('i-arrow', 'ic sm')}`
        : `登录并自动加入班级 ${ICON('i-arrow', 'ic sm')}`;
    }
  };
  syncModeUI();
}

$$('[data-invite-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    loginInviteMode = btn.dataset.inviteMode === 'login' ? 'login' : 'register';
    setLoginRole('student');
    $$('[data-invite-mode]').forEach(b => b.classList.toggle('on', b.dataset.inviteMode === loginInviteMode));
    const submitBtn = $('#loginSubmitBtn');
    if (submitBtn && pendingJoinInviteCode) {
      submitBtn.innerHTML = loginInviteMode === 'register'
        ? `注册学生账号并加入班级 ${ICON('i-arrow', 'ic sm')}`
        : `登录并自动加入班级 ${ICON('i-arrow', 'ic sm')}`;
    }
  });
});

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('#loginSubmitBtn');
  const errBox = $('#loginErr');
  errBox.classList.remove('show');

  const username = $('#loginUsername').value.trim();
  const password = $('#loginPassword').value;
  const apiBase = PlatformApi.ALLOW_CUSTOM_API_BASE
    ? ($('#loginApiBase').value.trim() || PlatformApi.DEFAULT_BASE_URL)
    : PlatformApi.DEFAULT_BASE_URL;
  if (!username || !password) return;

  const urlCheck = PlatformApi.validateBaseUrl(apiBase);
  if (!urlCheck.valid) {
    errBox.textContent = urlCheck.error;
    errBox.classList.add('show');
    return;
  }

  btn.disabled = true;
  btn.textContent = pendingJoinInviteCode && loginInviteMode === 'register' ? '正在注册并加入班级…' : '正在验证身份…';
  try {
    if (pendingJoinInviteCode && loginInviteMode === 'register') {
      const { token, user, classInfo, baseUrl } = await PlatformApi.registerAndJoinClass(
        { username, password, inviteCode: pendingJoinInviteCode },
        urlCheck.url,
      );
      const joinedName = classInfo?.class_name || '目标班级';
      pendingJoinInviteCode = '';
      resetAppData();
      PlatformApi.commitSession(token, user, baseUrl);
      state.user = user;
      location.hash = '#/s-home';
      enterAuthenticatedShell();
      await syncAllData({ silent: true });
      toast(`注册成功！已自动加入班级「${joinedName}」`);
      return;
    }

    const { token, user, baseUrl } = await PlatformApi.login(username, password, urlCheck.url);
    if (user.role !== state.selectedLoginRole) {
      const actualLabel = ROLE_META[user.role]?.label || user.role;
      const chosenLabel = ROLE_META[state.selectedLoginRole]?.label || state.selectedLoginRole;
      throw new Error(`账号「${user.username}」的实际身份为「${actualLabel}」，与当前选择的「${chosenLabel}」入口不符，请切换到「${actualLabel}」选项卡登录。`);
    }

    const joinCode = pendingJoinInviteCode;
    pendingJoinInviteCode = '';
    resetAppData();
    PlatformApi.commitSession(token, user, baseUrl);
    state.user = user;
    let joinMsg = '';
    if (joinCode && user.role === 'student') {
      try {
        const jRes = await PlatformApi.joinClassByCode(joinCode);
        joinMsg = jRes?.message || '';
      } catch (jErr) {
        joinMsg = `入班失败：${jErr.message}`;
      }
      location.hash = '#/s-home';
    }
    enterAuthenticatedShell();
    await syncAllData({ silent: true });
    toast(joinMsg || `欢迎回来，${user.username}（${ROLE_META[user.role]?.label || user.role}）`);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.innerHTML = pendingJoinInviteCode && loginInviteMode === 'register'
      ? `注册学生账号并加入班级 ${ICON('i-arrow', 'ic sm')}`
      : `登录进入系统 ${ICON('i-arrow', 'ic sm')}`;
  }
});

$('#refreshBtn').addEventListener('click', () => syncAllData());

// H03：登出立刻中止请求、清空状态与敏感 DOM、清除本地会话，再异步通知后端
$('#logoutBtn').addEventListener('click', () => {
  PlatformApi.logout();
  state.user = null;
  resetAppData();
  location.hash = '';
  showLoginScreen();
  toast('已安全退出并清理当前会话视图');
});

// H04：共享设备一键清除本机草稿与本机提交缓存
$('#clearLocalCacheBtn')?.addEventListener('click', () => {
  if (!state.user?.id) return;
  if (!confirm('确认清除当前账号在此浏览器保存的代码草稿和本机提交缓存吗？（不影响后端服务器已保存的数据）')) return;
  const count = PlatformApi.clearLocalUserCache(PlatformApi.getOrigin(), state.user.id);
  toast(`已清除 ${count} 项本机草稿/缓存记录`);
  syncAllData({ silent: true });
});

// M06：勾选附带代码时展示明确隐私提示
$('#aiIncludeCode')?.addEventListener('change', e => {
  if ($('#aiPrivacyNote')) $('#aiPrivacyNote').hidden = !e.target.checked;
});

$('#sStatusSeg')?.addEventListener('click', e => {
  const b = e.target.closest('[data-s]');
  if (!b) return;
  state.studentFilter.s = b.dataset.s;
  $$('#sStatusSeg button').forEach(x => x.classList.toggle('on', x === b));
  renderStudentTasks();
});
$('#sTaskSearch')?.addEventListener('input', e => {
  state.studentFilter.q = e.target.value;
  renderStudentTasks();
});

$$('[data-tabs]').forEach(bar => {
  const scope = bar.parentElement;
  bar.addEventListener('click', e => {
    const b = e.target.closest('[data-t]');
    if (!b) return;
    $$('[data-t]', bar).forEach(x => x.classList.toggle('on', x === b));
    $$(':scope > .tab-body > .tab-page, :scope > .console-body > .tab-page', scope)
      .forEach(p => p.classList.toggle('on', p.dataset.p === b.dataset.t));
  });
});

$('#caseTabs')?.addEventListener('click', e => {
  const b = e.target.closest('[data-c]');
  if (!b) return;
  $$('#caseTabs button').forEach(x => x.classList.toggle('on', x === b));
  const task = getCurrentTask();
  if (task) renderCaseBox(task, Number(b.dataset.c));
});

function setWorkspacePanel(panel, reveal = false) {
  $('#ws').dataset.panel = panel;
  $$('[data-workspace-panel]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.workspacePanel === panel));
  });
  if (reveal && narrowScreen.matches) {
    const active = $(`[data-workspace-panel="${panel}"]`);
    active.focus({ preventScroll: true });
    $('#workspaceSwitch').scrollIntoView({ block: 'start' });
  }
}

$('#workspaceSwitch').addEventListener('click', e => {
  const button = e.target.closest('[data-workspace-panel]');
  if (button) setWorkspacePanel(button.dataset.workspacePanel);
});

const codeInput = $('#codeInput');
function saveEditorDraft() {
  updateGutter();
  pendingSubmitIdem = null;
  const task = getCurrentTask();
  if (!task) return;
  const tid = String(task.id);
  const nextCode = codeInput.value;

  if (!suppressCodeMonitor && !codeComposing && displayedWorkspaceTask && String(displayedWorkspaceTask.id) === tid) {
    const prevCode = lastSafeCodeByTask.get(tid) ?? '';
    const burst = PlatformApi.detectCodeBurst(prevCode, nextCode, burstEventsByTask.get(tid) || [], Date.now());
    burstEventsByTask.set(tid, burst.windowEvents);

    if (burst.triggered) {
      const bm = getOrCreateBehavior(tid);
      bm.burstCount += 1;
      bm.anomalyNotes.push(burst.reason);
      // 仅记录过程遥测供教师复核，不自动清空学生草稿、不污染站内 AI 辅导标记
      toast(`检测到短时大量代码变动（${burst.reason}），已记入过程复核日志（草稿已保留）`);
    }
    lastSafeCodeByTask.set(tid, nextCode);
  }
  saveDraft(task.id, nextCode);
}
codeInput?.addEventListener('compositionstart', () => { codeComposing = true; });
codeInput?.addEventListener('compositionend', () => {
  codeComposing = false;
  saveEditorDraft();
});
codeInput?.addEventListener('input', saveEditorDraft);
codeInput?.addEventListener('scroll', () => {
  $('#codeGutter').scrollTop = codeInput.scrollTop;
});

// 挑战任务：硬拦截粘贴、拖拽与右键粘贴
function blockChallengePaste(e, reasonMsg) {
  const task = getCurrentTask();
  if (!task || task.taskLevel !== 'challenge') return false;
  e.preventDefault();
  const bm = getOrCreateBehavior(task.id);
  bm.pasteBlockedCount += 1;
  toast(reasonMsg || '🔒 挑战任务禁止粘贴外部代码，请手动独立编写');
  return true;
}
codeInput?.addEventListener('paste', e => blockChallengePaste(e));
codeInput?.addEventListener('drop', e => blockChallengePaste(e, '🔒 挑战任务禁止拖拽文本进入答题框'));
codeInput?.addEventListener('contextmenu', e => {
  if (getCurrentTask()?.taskLevel === 'challenge') {
    e.preventDefault();
    toast('🔒 挑战任务答题框已禁用右键菜单');
  }
});

// 挑战任务：题面区禁止复制（防一键复制题目问外部 AI）
$('#workspaceQuestion')?.addEventListener('copy', e => {
  if (getCurrentTask()?.taskLevel === 'challenge') {
    e.preventDefault();
    toast('🔒 挑战任务禁止复制题目内容');
  }
});
$('#workspaceQuestion')?.addEventListener('contextmenu', e => {
  if (getCurrentTask()?.taskLevel === 'challenge') {
    e.preventDefault();
    toast('🔒 挑战任务题面区已禁用右键复制');
  }
});

function insertIndent() {
  if (codeInput.readOnly) return;
  suppressCodeMonitor = true;
  codeInput.setRangeText('    ', codeInput.selectionStart, codeInput.selectionEnd, 'end');
  const task = getCurrentTask();
  if (task) lastSafeCodeByTask.set(String(task.id), codeInput.value);
  suppressCodeMonitor = false;
  saveEditorDraft();
}

codeInput.addEventListener('keydown', e => {
  const task = getCurrentTask();
  // 拦截挑战任务 Ctrl+V / Cmd+V / Shift+Insert
  if (task?.taskLevel === 'challenge') {
    const isPasteKey = ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') || (e.shiftKey && e.key === 'Insert');
    if (isPasteKey) {
      blockChallengePaste(e);
      return;
    }
  }
  // 采集轻量击键生物特征遥测（用于防 Computer Use 机械节律识别）
  if (task && !codeInput.readOnly && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const bm = getOrCreateBehavior(task.id);
    const now = Date.now();
    if (e.key === 'Backspace' || e.key === 'Delete') {
      bm.backspaceCount += 1;
    } else if (e.key.length === 1 || e.key === 'Enter') {
      bm.keyCount += 1;
      if (bm.lastKeyAt > 0) {
        const dt = now - bm.lastKeyAt;
        if (dt >= 5 && dt <= 5000) {
          bm.intervals.push(dt);
          if (bm.intervals.length > 120) bm.intervals.shift();
        }
      }
      bm.lastKeyAt = now;
    }
  }
  if (e.key === 'Tab' && !e.shiftKey && !codeInput.readOnly) {
    e.preventDefault();
    insertIndent();
  }
});
$('#indentCodeBtn').addEventListener('click', () => {
  if (codeInput.readOnly) return;
  codeInput.focus({ preventScroll: true });
  insertIndent();
});
$('#resetCodeBtn')?.addEventListener('click', () => {
  const task = getCurrentTask();
  if (!task || codeInput.readOnly) return;
  const starter = task.starter || '# 在此处编写你的 Python 代码\n';
  suppressCodeMonitor = true;
  codeInput.value = starter;
  lastSafeCodeByTask.set(String(task.id), starter);
  burstEventsByTask.set(String(task.id), []);
  suppressCodeMonitor = false;
  updateGutter();
  saveDraft(task.id, codeInput.value);
  toast('已恢复初始代码模板');
});

// v3：学生端 Pyodide 提交前本地试运行公开样例
function switchConsoleTab(tabKey) {
  const bar = $('.console [data-tabs]');
  const scope = $('.console');
  if (!bar || !scope) return;
  $$('[data-t]', bar).forEach(x => x.classList.toggle('on', x.dataset.t === tabKey));
  $$(':scope > .console-body > .tab-page', scope).forEach(p => p.classList.toggle('on', p.dataset.p === tabKey));
}

function renderPreviewRunResults(task, results, modeLabel) {
  const outEl = $('#runOut');
  if (!outEl || !Array.isArray(results)) return;
  const checked = results.filter(r => r.passed !== null && r.passed !== undefined);
  const passCount = checked.filter(r => r.passed === true).length;
  const sumText = checked.length
    ? `${passCount} / ${checked.length} 公开样例通过`
    : '代码执行完成';

  outEl.innerHTML = `
    <div class="run-sum">${esc(sumText)} <small>${esc(modeLabel)}</small></div>
    ${results.map(r => {
      const cls = r.error || r.passed === false ? 'err-c' : 'ok-c';
      const ic = r.error || r.passed === false ? ICON('i-x', 'ic sm') : ICON('i-check', 'ic sm');
      return `
        <div class="run-row">
          <span class="${cls}">${ic}</span>
          <span class="lbl">${esc(r.label)}</span>
          <span><em>输入</em>${esc(r.input || '（无）')}</span>
          <span><em>期望</em>${esc(r.expected || '—')}</span>
          <span class="${cls}"><em>实际</em>${esc(r.error ? '运行出错' : (r.actual || '（无输出）'))}</span>
        </div>
        ${r.stdout && task?.entryPoint ? `<div class="run-stdout">stdout：${esc(r.stdout)}</div>` : ''}
        ${r.error ? `<pre class="run-err-pre">${esc(r.error)}</pre>` : ''}`;
    }).join('')}`;
}

async function runSamplePreview() {
  const task = getCurrentTask();
  if (!task || task !== displayedWorkspaceTask) return;
  const rawCode = codeInput.value;
  if (!rawCode.trim()) {
    toast('请先编写 Python 代码再运行样例');
    return;
  }

  switchConsoleTab('run');
  setWorkspacePanel('results', true);
  const outEl = $('#runOut');
  const btn = $('#runPreviewBtn');
  btn.disabled = true;
  outEl.innerHTML = `<div class="idle"><span class="typing"><span></span><span></span><span></span></span>${PyRunner.isReady() ? '正在浏览器本地 Python 沙箱运行公开样例…' : '正在加载浏览器运行环境并执行公开样例（不计入正式提交）…'}</div>`;

  const cases = task.cases?.length
    ? task.cases.map((c, i) => ({ label: c.label || `样例 ${i + 1}`, input: c.input || '', expected: c.expected || '' }))
    : [{ label: '自由运行', input: '', expected: '' }];

  const epoch = sessionEpoch;
  const uid = state.user?.id;
  let results = null;
  let runMode = 'pyodide';
  let modeLabel = '浏览器本地 Pyodide 试运行 · 不计入正式提交 · 不含隐藏用例';
  let localErrMsg = '';
  try {
    results = await PyRunner.run({
      source: rawCode,
      cases,
      entryPoint: task.entryPoint || '',
      timeoutMs: 4000,
    });
  } catch (localErr) {
    if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
    localErrMsg = localErr?.message || '浏览器本地运行环境暂不可用';
    outEl.innerHTML = `<div class="idle"><span class="typing"><span></span><span></span><span></span></span>浏览器本地运行环境加载失败，正在自动切换同源隔离样例预览（不计入正式提交）…</div>`;
    try {
      const serverPreview = await PlatformApi.previewRunSample(task.id, rawCode);
      if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
      results = Array.isArray(serverPreview?.results) ? serverPreview.results : [];
      runMode = 'server_preview';
      modeLabel = '同源隔离沙箱独立预览（公开样例） · 不计入正式提交 · 不含隐藏用例';
    } catch (fallbackErr) {
      if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
      const netMsg = fallbackErr?.message || '无法连接同源预览服务';
      outEl.innerHTML = `
        <div class="run-err-pre">样例试运行暂不可用：
· 浏览器本地运行器：${esc(localErrMsg)}
· 同源独立预览通道：${esc(netMsg)}

您的代码草稿已自动保存在本机，未丢失，也不会产生正式提交记录。请检查网络连接后点击下方按钮重试。</div>
        <div style="margin-top:10px;display:flex;gap:8px;align-items:center">
          <button class="btn btn-primary btn-sm" type="button" data-retry-preview>重试运行样例（不计次）</button>
          <span style="font-size:12px;color:var(--text-2)">当前状态：草稿已保稿，未发起正式提交</span>
        </div>`;
      $('[data-retry-preview]', outEl)?.addEventListener('click', () => runSamplePreview());
      btn.disabled = false;
      return;
    }
  }

  try {
    if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
    lastPreviewRunByTask.set(String(task.id), {
      code: rawCode,
      mode: runMode,
      modeLabel,
      results,
      ranAt: Date.now(),
    });
    renderPreviewRunResults(task, results, modeLabel);
  } finally {
    if (displayedWorkspaceTask === task) btn.disabled = false;
  }
}

$('#runPreviewBtn')?.addEventListener('click', () => runSamplePreview());

// 学生端提交代码（H02 纯文本步骤 + M02 缺 ID 处理 + M05 幂等键 + M07 保留原始代码）
$('#subBtn')?.addEventListener('click', async () => {
  switchConsoleTab('sub');
  const task = getCurrentTask();
  if (submissionPending || !workspaceReadyForSubmit || !task || task !== displayedWorkspaceTask) return;
  const rawCode = codeInput.value;
  if (!rawCode.trim()) {
    toast('请先编写代码再提交');
    return;
  }

  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const signal = newScopedSignal('submitCode');
  const usedAiFlag = hasEffectiveAiHelp(task.id);
  const idemSig = `${PlatformApi.getOrigin()}::${uid}::${task.id}::${usedAiFlag}::${rawCode}`;
  if (!pendingSubmitIdem || pendingSubmitIdem.sig !== idemSig) {
    pendingSubmitIdem = { sig: idemSig, key: PlatformApi.makeIdempotencyKey(`sub_${task.id}`) };
  }
  const idempotencyKey = pendingSubmitIdem.key;
  setWorkspacePanel('results', true);
  submissionPending = true;
  const btn = $('#subBtn');
  btn.disabled = true;

  paintStepsSafe([
    { title: '已发送', detail: '提交中', state: 'done' },
    { title: '沙箱测试', detail: '运行中', state: 'doing' },
    { title: 'AI 初评', detail: '等待中' },
    { title: '教师复核', detail: '等待中' },
  ]);
  $('#subResult').innerHTML = `<span class="big">…</span><div class="txt"><b>正在提交到后端沙箱…</b>请勿重复点击。</div>`;

  try {
    const tokenInfo = attemptTokenByTask.get(String(task.id)) || await ensureAttemptToken(task);
    const behaviorMetrics = buildBehaviorPayload(task.id);
    const res = await PlatformApi.submitCode(task.id, rawCode, task.title, {
      usedAi: usedAiFlag,
      attemptToken: tokenInfo?.token || null,
      behaviorMetrics,
      signal,
      idempotencyKey,
    });
    pendingSubmitIdem = null;
    if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;

    if (res.unconfirmed) {
      paintStepsSafe([
        { title: '已发送', detail: '待确认', state: 'done' },
        { title: '沙箱测试', detail: '状态未知' },
        { title: 'AI 初评', detail: '状态未知' },
        { title: '教师复核', detail: '待核对' },
      ]);
      $('#subResult').innerHTML = `<span class="big">?</span><div class="txt"><b>提交状态待确认：</b>${esc(res.message)}</div>`;
      toast('后端未返回合法提交 ID，请刷新提交历史核对');
      return;
    }

    const aiScore = res.record?.aiTotalScore;
    paintStepsSafe([
      { title: '已提交', detail: `#${res.submissionId}`, state: 'done' },
      { title: '沙箱测试', detail: res.record?.testScore !== null ? `${res.record.testScore} 分` : '已完成', state: 'done' },
      { title: 'AI 初评', detail: aiScore !== null ? `建议 ${aiScore} 分` : '已生成', state: 'done' },
      { title: '教师复核', detail: '等待发布' },
    ]);

    const subList = await runSectionFetch('submissions', () => PlatformApi.getMySubmissions({ signal }));
    if (!isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
    if (subList !== null) {
      state.submissions = subList;
    } else if (res.record) {
      state.submissions = PlatformApi.sortSubmissionsDesc([
        res.record,
        ...state.submissions.filter(s => String(s.id) !== String(res.record.id)),
      ]);
    }
    mergeStudentSubmissionsIntoQuestions();
    renderStudentHome();
    renderStudentTasks();
    renderStudentProfile();
    renderWorkspaceHistory(task);

    const sid = res.submissionId;
    $('#subResult').innerHTML = `
      <span class="big">${aiScore !== null ? `${esc(aiScore)}分` : '已交'}</span>
      <div class="txt"><b>提交成功，已送交教师端复核。</b>${esc(res.message)}${subList === null ? '（提示：提交历史列表同步失败，已保留本次提交记录，可稍后点击刷新）' : ''}</div>
      <a class="link" href="#/s-feedback?sid=${encodeURIComponent(sid)}">查看评价 ${ICON('i-arrow', 'ic sm')}</a>`;
    toast('代码已提交，等待教师复核');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid) || displayedWorkspaceTask !== task) return;
    const is400Block = err?.status === 400 || err?.status === 429;
    paintStepsSafe([
      { title: err.isTimeout ? '响应超时' : (is400Block ? '提交被拦截' : '提交失败'), detail: is400Block ? (err.status === 429 ? '频率限流' : '违反挑战规则') : (err.isTimeout ? '请先刷新确认' : '请重试') },
      { title: '沙箱测试', detail: '未运行' },
      { title: 'AI 初评', detail: '未运行' },
      { title: '教师复核', detail: '未开始' },
    ]);
    $('#subResult').innerHTML = `<span class="big" style="color:#ff7a7a">!</span><div class="txt" style="color:${is400Block ? '#ff9b9b' : 'inherit'}"><b>${is400Block ? `后端拦截提示（${err.status}）：` : (err.isTimeout ? '提交超时：' : '提交失败：')}</b>${esc(err.message)}</div>`;
    if (is400Block) {
      const isChallenge = task.taskLevel === 'challenge';
      const isRateLimit = err.status === 429;
      // F2：默认保稿；失焦次数绝不触发强制清稿或重置入口；仅业务允许且确实触发站内求助时展示次级重置入口
      const canOfferReset = !isRateLimit && isChallenge && hasEffectiveAiHelp(task.id);
      showSubmitBlockModal({
        title: isRateLimit ? '提交频率受限' : '挑战任务提交被拦截',
        message: err.message,
        hint: isRateLimit
          ? '您的草稿已完整保留在编辑器中，请稍候片刻后再重新提交。'
          : (canOfferReset
            ? '您的草稿已完整保留。可先返回编辑器继续核对；如需开启全新的独立作答轮次，可点击次级按钮（将二次确认并备份当前草稿）。'
            : '您的草稿已完整保留，未做任何清空。请核对挑战任务规则后返回编辑器继续处理。'),
        showReset: canOfferReset,
      });
    } else {
      toast(err.message);
    }
  } finally {
    submissionPending = false;
    if (displayedWorkspaceTask && workspaceReadyForSubmit) btn.disabled = false;
  }
});

// 学生端 AI 辅导与窗口离开记录（仅记录次数供复核，绝不自动清空本地草稿或修改 used_ai 标记）
const ws = $('#ws');
const setAI = on => {
  if (on && getCurrentTask()?.taskLevel === 'challenge') return;
  ws?.classList.toggle('with-ai', on);
  $('#aiToggle')?.classList.toggle('on', on);
};

function handleStudentTabSwitch() {
  if (state.user?.role !== 'student') return;
  const activeView = $('.view.active')?.dataset.view;
  if (activeView !== 's-workspace' || !displayedWorkspaceTask || !workspaceReadyForSubmit) return;
  const now = Date.now();
  if (now - lastTabSwitchAt < 800) return;
  lastTabSwitchAt = now;

  const task = displayedWorkspaceTask;
  const tid = String(task.id);
  const nextCount = (tabSwitchCountByTask.get(tid) || 0) + 1;
  tabSwitchCountByTask.set(tid, nextCount);

  if (task.taskLevel === 'challenge') {
    renderChallengeGuardBanner(task);
    toast(`已记录窗口离开（第 ${nextCount} 次，草稿已自动保留）`);
  }
}

function isChallengeWorkspaceActive() {
  return Boolean(
    state.user?.role === 'student' &&
    $('.view.active')?.dataset.view === 's-workspace' &&
    displayedWorkspaceTask?.taskLevel === 'challenge'
  );
}

function recordChallengeScreenshotAttempt(label) {
  if (!isChallengeWorkspaceActive()) return;
  const tid = String(displayedWorkspaceTask.id);
  const bm = getOrCreateBehavior(tid);
  const note = `检测到疑似截屏/打印操作（${label}）`;
  if (!bm.anomalyNotes.includes(note)) bm.anomalyNotes.push(note);
  setChallengePrivacyCurtain(true, {
    holdMs: 2200,
    reason: `检测到疑似截屏/打印操作（${label}），题面与代码已立即黑屏遮蔽并记入过程核验记录。`,
  });
  try {
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText('').catch(() => {});
  } catch { /* ignore */ }
  toast('🔒 挑战任务禁止截图、录屏或打印题面（已遮蔽内容并记录）');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    setChallengePrivacyCurtain(true);
    handleStudentTabSwitch();
  } else {
    setChallengePrivacyCurtain(false);
  }
});
window.addEventListener('blur', () => {
  setChallengePrivacyCurtain(true);
  handleStudentTabSwitch();
});
window.addEventListener('focus', () => {
  setChallengePrivacyCurtain(false);
});
document.documentElement.addEventListener('mouseleave', () => {
  if (isChallengeWorkspaceActive()) {
    setChallengePrivacyCurtain(true, {
      reason: '鼠标离开答题窗口区域，已自动遮蔽题面与代码（移回页面或继续输入即恢复）。',
    });
  }
});
document.documentElement.addEventListener('mouseenter', () => {
  if (!privacyCurtainTimer && document.hasFocus() && !document.hidden) {
    setChallengePrivacyCurtain(false);
  }
});
// 挑战任务防截图/防打印快捷键拦截（同时覆盖 keydown 与 keyup 以拦截 PrintScreen / Win+Shift+S / QQ微信截图 / 打印）
function handleChallengeGuardKey(e, phase) {
  if (!isChallengeWorkspaceActive()) return;
  const k = (e.key || '').toLowerCase();
  const isPrintScreen = e.key === 'PrintScreen' || e.code === 'PrintScreen' || e.keyCode === 44;
  const isPrint = (e.ctrlKey || e.metaKey) && k === 'p';
  const isBrowserShot = (e.ctrlKey || e.metaKey) && e.shiftKey && (k === 's' || k === 'a' || k === '3' || k === '4' || k === '5');
  const isToolShot = (e.altKey && k === 'a') || (e.ctrlKey && e.altKey && k === 'a');
  const isMetaTrigger = phase === 'keydown' && (e.key === 'Meta' || e.key === 'OS');

  if (isPrintScreen || isPrint || isBrowserShot || isToolShot) {
    e.preventDefault();
    e.stopPropagation();
    const label = isPrintScreen ? 'PrintScreen' : (isPrint ? '打印快捷键' : '截图快捷键');
    recordChallengeScreenshotAttempt(label);
    return;
  }
  if (isMetaTrigger) {
    setChallengePrivacyCurtain(true, {
      holdMs: 1600,
      reason: '检测到系统功能键触发，题面与代码已临时遮蔽以防系统截屏。',
    });
    return;
  }
  // 正常在编辑器内打字时自动解除因鼠标移出触发的遮罩
  if (phase === 'keydown' && !privacyCurtainTimer && document.activeElement === $('#codeInput')) {
    setChallengePrivacyCurtain(false);
  }
}
document.addEventListener('keydown', e => handleChallengeGuardKey(e, 'keydown'), true);
document.addEventListener('keyup', e => handleChallengeGuardKey(e, 'keyup'), true);
// 挑战任务禁止题面右键菜单、复制与拖选
$('#workspaceQuestion')?.addEventListener('contextmenu', e => {
  if (!isChallengeWorkspaceActive()) return;
  e.preventDefault();
  toast('🔒 挑战任务题面禁止右键菜单与复制');
});
$('#workspaceQuestion')?.addEventListener('copy', e => {
  if (!isChallengeWorkspaceActive()) return;
  e.preventDefault();
  toast('🔒 挑战任务禁止复制题面');
});
window.addEventListener('beforeprint', () => {
  if (isChallengeWorkspaceActive()) recordChallengeScreenshotAttempt('浏览器打印');
});
$('#submitBlockResetBtn')?.addEventListener('click', () => {
  resetChallengeAttempt(getCurrentTask(), { requireConfirm: true });
});
$('#restoreDraftBtn')?.addEventListener('click', () => {
  restoreResetDraftBackup(getCurrentTask());
});
$('#newRoundBtn')?.addEventListener('click', () => {
  const task = getCurrentTask();
  if (!task) return;
  const ok = confirm('确认开启新的独立作答轮次吗？\n\n当前草稿将自动备份为可恢复副本，历史已提交记录保持不变。');
  if (!ok) return;
  const prevCode = $('#codeInput')?.value ?? loadDraft(task);
  const prevAttempt = loadAttemptState(task.id);
  writeDraftBackup(task.id, prevCode, prevAttempt);
  startNewAttemptRound(task.id);
  clearTaskDraftAndResetEditor(task);
  syncRestoreDraftButton(task);
  ensureAttemptToken(task, { force: true });
  toast('已开启新轮次（本轮站内求助记录重置为未求助，历史提交不变）');
});
$('#aiToggle')?.addEventListener('click', () => setAI(!ws.classList.contains('with-ai')));
$('#aiClose')?.addEventListener('click', () => setAI(false));
$('#aiExpandBtn')?.addEventListener('click', () => {
  if (!ws) return;
  const isWide = ws.classList.toggle('ai-wide');
  const btn = $('#aiExpandBtn');
  if (btn) {
    btn.setAttribute('aria-pressed', isWide ? 'true' : 'false');
    btn.textContent = isWide ? '还原' : '展开';
  }
});
$('#aiClearBtn')?.addEventListener('click', () => {
  const tid = String(state.currentTaskId ?? '');
  if (tid) {
    aiChatHtmlByTask.delete(tid);
    aiTurnsByTask.delete(tid);
  }
  initAiWelcome();
  toast('已清空当前题目对话');
});
$('#aiBody')?.addEventListener('click', async e => {
  const copyBtn = e.target.closest('.ai-copy-code');
  if (!copyBtn) return;
  const codeText = copyBtn.closest('.ai-code-block')?.querySelector('code')?.textContent ?? '';
  if (!codeText) return;
  try {
    await navigator.clipboard.writeText(codeText);
    const prev = copyBtn.textContent;
    copyBtn.textContent = '已复制';
    setTimeout(() => { copyBtn.textContent = prev || '复制'; }, 1400);
  } catch {
    toast('复制失败，请手动选中代码复制');
  }
});
$('#kbSelect')?.addEventListener('change', async e => {
  const targetKbId = e.target.value;
  state.selectedKbId = targetKbId;
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const rev = ++kbDocsRevision;
  const signal = newScopedSignal('kbDocs');
  if (targetKbId) {
    const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(targetKbId, { signal }));
    if (!isSessionAlive(epoch, uid) || rev !== kbDocsRevision) return;
    if (docs !== null) state.documents = docs;
    renderWorkspaceDocs();
  }
});
const resizeAiInput = () => {
  const el = $('#aiInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(40, Math.min(120, el.scrollHeight))}px`;
};
$('#aiInput')?.addEventListener('input', resizeAiInput);
$('#aiSend')?.addEventListener('click', async () => {
  const input = $('#aiInput');
  const sent = input.value;
  const epoch = sessionEpoch;
  if (await askAi(sent) && epoch === sessionEpoch && input.value === sent) {
    input.value = '';
    resizeAiInput();
  }
});
window.visualViewport?.addEventListener('resize', () => {
  const viewport = window.visualViewport;
  const input = $('#aiInput');
  if (!narrowScreen.matches || document.activeElement !== input || viewport.height >= window.innerHeight - 48) return;
  const composer = input.closest('.ai-input');
  if (composer.getBoundingClientRect().bottom > viewport.offsetTop + viewport.height) {
    composer.scrollIntoView({ block: 'nearest' });
  }
});
$('#aiInput')?.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $('#aiSend').click();
  }
});
$$('.chips button').forEach(b => b.addEventListener('click', () => askAi(b.dataset.prompt || b.textContent)));

$('#aUserRoleSeg')?.addEventListener('click', e => {
  const b = e.target.closest('[data-ur]');
  if (!b) return;
  state.userFilterRole = b.dataset.ur;
  $$('#aUserRoleSeg button').forEach(x => x.classList.toggle('on', x === b));
  renderAdminUsers();
});
$('#aUserSearch')?.addEventListener('input', e => {
  state.userSearch = e.target.value;
  renderAdminUsers();
});

// 全局点击委托
document.addEventListener('click', async e => {
  if (e.target.closest('[data-retry-sync]')) {
    syncAllData();
    return;
  }

  const closeId = e.target.closest('[data-close-modal]')?.dataset.closeModal;
  if (closeId) { closeModal(closeId); return; }
  if (e.target.classList.contains('modal-backdrop')) {
    closeModal(e.target.id);
    return;
  }

  if (e.target.closest('[data-reset-challenge-attempt]')) {
    resetChallengeAttempt(getCurrentTask());
    return;
  }

  const removeRow = e.target.closest('[data-remove-row]');
  if (removeRow) {
    const list = removeRow.closest('.dyn-list');
    if (list && list.children.length > 1) removeRow.closest('.dyn-row').remove();
    else toast('至少保留一项');
    return;
  }

  const openTask = e.target.closest('[data-open-task]');
  if (openTask) {
    location.hash = `#/s-workspace?qid=${encodeURIComponent(openTask.dataset.openTask)}`;
    return;
  }

  const studentSub = e.target.closest('[data-student-sub-id]');
  if (studentSub) {
    location.hash = `#/s-feedback?sid=${encodeURIComponent(studentSub.dataset.studentSubId)}`;
    return;
  }

  if (e.target.closest('[data-open-question-modal]')) {
    openQuestionModal(null);
    return;
  }
  if (e.target.closest('[data-open-ai-gen]')) {
    $('#aiPromptErr').classList.remove('show');
    $('#aiPromptForm').reset();
    $('#aiPromptKb').innerHTML = state.knowledgeBases.length
      ? state.knowledgeBases.map(kb => `<option value="${esc(kb.id)}">${esc(kb.name)} (#${esc(kb.id)})</option>`).join('')
      : '<option value="">请先创建课程知识库</option>';
    openModal('aiPromptModal');
    return;
  }
  if (e.target.closest('[data-open-class-modal]')) {
    openClassModal(null);
    return;
  }
  const editCls = e.target.closest('[data-edit-class]');
  if (editCls) {
    openClassModal(editCls.dataset.editClass);
    return;
  }
  const inviteCls = e.target.closest('[data-invite-class]');
  if (inviteCls) {
    openInviteClassModal(inviteCls.dataset.inviteClass);
    return;
  }
  if (e.target.closest('[data-open-join-modal]')) {
    openJoinClassModal('');
    return;
  }
  if (e.target.closest('[data-open-roster-import]')) {
    openRosterImportModal();
    return;
  }
  const appealBtn = e.target.closest('[data-open-appeal]');
  if (appealBtn) {
    $('#appealModalErr')?.classList.remove('show');
    $('#appealForm')?.reset();
    if ($('#appealSubId')) $('#appealSubId').value = appealBtn.dataset.openAppeal;
    openModal('appealModal');
    return;
  }
  const delCls = e.target.closest('[data-del-class]');
  if (delCls) {
    if (!confirm('确认删除该班级分组吗？（不会删除学生账号）')) return;
    try {
      await PlatformApi.deleteClass(delCls.dataset.delClass);
      toast('班级已删除');
      await syncAllData({ silent: true });
    } catch (err) { toast(`删除班级失败：${err.message}`); }
    return;
  }
  const filterClsRev = e.target.closest('[data-filter-class-reviews]');
  if (filterClsRev) {
    state.reviewClassFilter = filterClsRev.dataset.filterClassReviews;
    location.hash = state.user?.role === 'admin' ? '#/a-reviews' : '#/t-reviews';
    return;
  }
  const openPortraitBtn = e.target.closest('[data-open-class-portrait]');
  if (openPortraitBtn) {
    state.portraitClassId = openPortraitBtn.dataset.openClassPortrait;
    state.classPortrait = null;
    location.hash = state.user?.role === 'admin'
      ? `#/a-portrait?cid=${encodeURIComponent(state.portraitClassId)}`
      : `#/t-portrait?cid=${encodeURIComponent(state.portraitClassId)}`;
    return;
  }
  if (e.target.closest('[data-refresh-student-ai]')) {
    loadStudentEvaluation({ refreshAi: true });
    return;
  }
  if (e.target.closest('[data-refresh-class-ai]')) {
    loadClassPortrait({ refreshAi: true, isAdmin: state.user?.role === 'admin' });
    return;
  }
  const pTierBtn = e.target.closest('[data-portrait-tier]');
  if (pTierBtn) {
    state.portraitTierFilter = pTierBtn.dataset.portraitTier;
    renderClassPortraitMount(state.user?.role === 'admin');
    return;
  }
  const searchStuBtn = e.target.closest('[data-portrait-search-student]');
  if (searchStuBtn) {
    state.reviewSearch = searchStuBtn.dataset.portraitSearchStudent || '';
    state.reviewTierFilter = 'all';
    location.hash = state.user?.role === 'admin' ? '#/a-reviews' : '#/t-reviews';
    return;
  }
  const tierBtn = e.target.closest('[data-tier-filter]');
  if (tierBtn) {
    state.reviewTierFilter = tierBtn.dataset.tierFilter;
    renderReviewBoard(state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard');
    return;
  }
  if (e.target.closest('[data-select-all-green]')) {
    const visible = getVisiblePendingReviews();
    state.selectedBatchReviews.clear();
    for (const id of PlatformApi.selectGreenReviewIds(visible, resolveReviewMaxScore)) {
      state.selectedBatchReviews.add(String(id));
    }
    renderReviewBoard(state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard');
    return;
  }
  if (e.target.closest('[data-clear-batch-sel]')) {
    state.selectedBatchReviews.clear();
    renderReviewBoard(state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard');
    return;
  }
  if (e.target.closest('[data-dismiss-batch-err]')) {
    state.batchPublishErrors = [];
    renderReviewBoard(state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard');
    return;
  }
  if (e.target.closest('[data-batch-publish-reviews]')) {
    const visible = getVisiblePendingReviews();
    pruneBatchSelection(visible);
    const selectedItems = visible.filter(r => state.selectedBatchReviews.has(String(r.reviewId)));
    if (!selectedItems.length || state.batchPublishing) return;

    const classLabel = state.reviewClassFilter === 'all'
      ? '全部授课班级'
      : (state.classes.find(c => String(c.id) === String(state.reviewClassFilter))?.name || `班级 #${state.reviewClassFilter}`);
    const uniqueStudents = new Set(selectedItems.map(r => String(r.studentId || r.studentName))).size;
    const uniqueQuestions = [...new Set(selectedItems.map(r => r.questionTitle))];
    const qSummary = uniqueQuestions.length <= 2
      ? uniqueQuestions.join('、')
      : `${uniqueQuestions.slice(0, 2).join('、')} 等 ${uniqueQuestions.length} 题`;
    const versionLines = selectedItems.slice(0, 8).map(r => {
      const sc = r.aiTotalScore ?? r.testScore;
      return `  · ${r.studentName}｜${r.questionTitle}｜第 ${r.submissionVersion || 1} 版 (#${r.submissionId ?? r.reviewId})｜拟发 ${sc !== null && sc !== undefined ? Math.round(sc) : '—'} 分`;
    });
    if (selectedItems.length > 8) versionLines.push(`  · … 其余 ${selectedItems.length - 8} 份`);
    const previewMsg = [
      '请核对本次批量发布范围（仅针对当前筛选内勾选的最新有效提交）：',
      `- 班级范围：${classLabel}`,
      `- 涉及题目：${qSummary}`,
      `- 涉及学生：${uniqueStudents} 人（共 ${selectedItems.length} 份最终提交）`,
      '- 核对版本明细：',
      ...versionLines,
      '',
      '确认按 AI 建议分与评语发布吗？',
    ].join('\n');
    if (!confirm(previewMsg)) return;

    const epoch = sessionEpoch;
    const uid = state.user?.id;
    state.batchPublishing = true;
    state.batchPublishErrors = [];
    const boardSel = state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard';
    renderReviewBoard(boardSel);

    const payloadItems = [];
    const failedItems = [];
    const itemById = new Map();
    for (const r of selectedItems) {
      const rid = String(r.reviewId);
      itemById.set(rid, r);
      const maxScore = resolveReviewMaxScore(r);
      const rawScore = r.aiTotalScore ?? r.testScore;
      if (rawScore === null || rawScore === undefined) {
        failedItems.push({ reviewId: rid, studentName: r.studentName, error: '缺少可用的建议分或沙箱分' });
        continue;
      }
      const score = Math.max(0, Math.min(maxScore, Math.round(rawScore)));
      const fb = (r.aiFeedback || '代码通过自动测试与初评复核，确认通过。').trim();
      payloadItems.push({
        reviewId: r.reviewId,
        expectedSubmissionId: r.submissionId ?? null,
        expectedQuestionId: r.questionId ?? null,
        finalScore: score,
        teacherFeedback: fb,
      });
    }

    let okCount = 0;
    if (payloadItems.length && isSessionAlive(epoch, uid)) {
      try {
        const resp = await PlatformApi.batchPublishReviews(payloadItems, {
          expectedClassId: state.reviewClassFilter !== 'all' ? state.reviewClassFilter : null,
        });
        if (!isSessionAlive(epoch, uid)) return;
        for (const res of (resp?.results || [])) {
          const rid = String(res.review_id);
          const item = itemById.get(rid);
          if (res.ok) {
            state.selectedBatchReviews.delete(rid);
            state.reviewDetails.delete(rid);
            state.reviewDrafts.delete(rid);
            okCount++;
          } else {
            failedItems.push({ reviewId: rid, studentName: item?.studentName || '学生', error: res.error || '发布失败' });
          }
        }
      } catch (pubErr) {
        for (const it of payloadItems) {
          const rid = String(it.reviewId);
          failedItems.push({ reviewId: rid, studentName: itemById.get(rid)?.studentName || '学生', error: pubErr?.message || '批量发布请求失败' });
        }
      }
    }
    if (!isSessionAlive(epoch, uid)) return;
    state.batchPublishing = false;
    state.batchPublishErrors = failedItems;
    toast(`批量发布完成：成功 ${okCount} 份${failedItems.length ? `，失败 ${failedItems.length} 份` : ''}`);
    await syncAllData({ silent: true });
    return;
  }
  if (e.target.closest('[data-open-user-modal]')) {
    $('#createUserErr').classList.remove('show');
    $('#createUserForm').reset();
    openModal('createUserModal');
    return;
  }
  if (e.target.closest('[data-open-kb-modal]')) {
    $('#createKbErr').classList.remove('show');
    $('#createKbForm').reset();
    openModal('createKbModal');
    return;
  }

  const jumpRev = e.target.closest('[data-jump-review]');
  if (jumpRev) {
    state.selectedReviewId = jumpRev.dataset.jumpReview;
    mobileReviewId = state.selectedReviewId;
    const view = state.user?.role === 'admin' ? 'a-reviews' : 't-reviews';
    location.hash = narrowScreen.matches ? `#/${view}?rid=${encodeURIComponent(state.selectedReviewId)}` : `#/${view}`;
    return;
  }

  const reviewBack = e.target.closest('[data-review-back]');
  if (reviewBack) {
    const view = state.user?.role === 'admin' ? 'a-reviews' : 't-reviews';
    if (location.hash.includes('rid=')) {
      location.hash = `#/${view}`;
      return;
    }
    const board = reviewBack.closest('.t-dashboard-grid');
    mobileReviewId = null;
    board.classList.remove('show-review-detail');
    requestAnimationFrame(() => {
      const row = $('[data-select-review].selected', board);
      row?.scrollIntoView({ block: 'center', behavior: 'instant' });
      row?.focus({ preventScroll: true });
    });
    return;
  }

  const selRev = e.target.closest('[data-select-review]');
  if (selRev) {
    state.selectedReviewId = selRev.dataset.selectReview;
    mobileReviewId = state.selectedReviewId;
    const view = state.user?.role === 'admin' ? 'a-reviews' : 't-reviews';
    if (narrowScreen.matches) {
      location.hash = `#/${view}?rid=${encodeURIComponent(state.selectedReviewId)}`;
      return;
    }
    const boardSel = state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard';
    renderReviewBoard(boardSel);
    return;
  }

  const viewSubs = e.target.closest('[data-view-q-subs]');
  if (viewSubs) {
    openTaskSubmissionsModal(viewSubs.dataset.viewQSubs);
    return;
  }

  const editBtn = e.target.closest('[data-q-edit]');
  if (editBtn) {
    openQuestionModal(editBtn.dataset.qEdit);
    return;
  }

  const pubBtn = e.target.closest('[data-q-publish]');
  if (pubBtn) {
    try {
      await PlatformApi.publishQuestion(pubBtn.dataset.qPublish);
      toast('任务已发布，学生端刷新后可见');
      await syncAllData({ silent: true });
    } catch (err) { toast(`发布失败：${err.message}`); }
    return;
  }

  const closeBtn = e.target.closest('[data-q-close]');
  if (closeBtn) {
    try {
      await PlatformApi.closeQuestion(closeBtn.dataset.qClose);
      toast('任务已关闭');
      await syncAllData({ silent: true });
    } catch (err) { toast(`关闭失败：${err.message}`); }
    return;
  }

  const delBtn = e.target.closest('[data-q-delete]');
  if (delBtn) {
    if (!confirm(`确认删除题目 #${delBtn.dataset.qDelete} 吗？删除后不可恢复。`)) return;
    try {
      await PlatformApi.deleteQuestion(delBtn.dataset.qDelete);
      toast('任务已删除');
      await syncAllData({ silent: true });
    } catch (err) { toast(`删除失败：${err.message}`); }
    return;
  }

  const selKb = e.target.closest('[data-select-kb]');
  if (selKb) {
    const targetKbId = selKb.dataset.selectKb;
    state.selectedKbId = targetKbId;
    const epoch = sessionEpoch;
    const uid = state.user?.id;
    const rev = ++kbDocsRevision;
    const signal = newScopedSignal('kbDocs');
    const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(targetKbId, { signal }));
    if (!isSessionAlive(epoch, uid) || rev !== kbDocsRevision) return;
    if (docs !== null) state.documents = docs;
    renderKbManager(state.user?.role === 'admin' ? '#aKbContainer' : '#tKbContainer');
    return;
  }

  const delDoc = e.target.closest('[data-del-doc]');
  if (delDoc) {
    if (!confirm('确认删除该课程文档吗？')) return;
    try {
      await PlatformApi.deleteDocument(delDoc.dataset.delDoc);
      toast('文档已删除');
      const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(state.selectedKbId));
      if (docs !== null) state.documents = docs;
      renderKbManager(state.user?.role === 'admin' ? '#aKbContainer' : '#tKbContainer');
    } catch (err) { toast(`删除失败：${err.message}`); }
    return;
  }
});

// 知识库上传文档 & 复核多选框
document.addEventListener('change', async e => {
  const batchCheck = e.target.closest('[data-batch-check]');
  if (batchCheck) {
    const rid = String(batchCheck.dataset.batchCheck);
    if (batchCheck.checked) state.selectedBatchReviews.add(rid);
    else state.selectedBatchReviews.delete(rid);
    renderReviewBoard(state.user?.role === 'admin' ? '#adminReviewBoard' : '#teacherReviewBoard');
    return;
  }

  const input = e.target.closest('.kb-upload-input');
  if (!input || !input.files?.length) return;
  const file = input.files[0];
  const kbId = input.dataset.kbId;
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  toast(`正在上传「${file.name}」…`);
  try {
    await PlatformApi.uploadDocument(kbId, file);
    if (!isSessionAlive(epoch, uid)) return;
    toast(`「${file.name}」上传成功`);
    const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(kbId));
    if (!isSessionAlive(epoch, uid)) return;
    if (docs !== null) state.documents = docs;
    renderKbManager(state.user?.role === 'admin' ? '#aKbContainer' : '#tKbContainer');
  } catch (err) {
    if (err?.status === 409 && err?.payload?.detail && typeof err.payload.detail === 'object') {
      const info = err.payload.detail;
      const existList = (info.existing_documents || [])
        .map(d => `- #${d.id} ${d.filename} (v${d.version || 1}, ${d.created_at || ''})`)
        .join('\n');
      if (info.conflict_type === 'same_content') {
        const proceed = confirm(
          `${info.message}\n\n已有相同内容文档：\n${existList}\n\n点击「取消」保留原件不重复入库；点击「确定」另存一份副本。`
        );
        if (proceed) {
          try {
            await PlatformApi.uploadDocument(kbId, file, { duplicateAction: 'keep_both' });
            toast(`已另存副本「${file.name}」`);
            const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(kbId));
            if (isSessionAlive(epoch, uid) && docs !== null) {
              state.documents = docs;
              renderKbManager(state.user?.role === 'admin' ? '#aKbContainer' : '#tKbContainer');
            }
          } catch (retryErr) {
            toast(`上传失败：${retryErr.message}`);
          }
        } else {
          toast('已取消重复上传，保留知识库原件');
        }
      } else if (info.conflict_type === 'same_filename_new_content') {
        const proceed = confirm(
          `${info.message}\n\n已有同名文档：\n${existList}\n\n是否作为新版本 v${info.next_version || 2} 上传（原文档将保留，不会覆盖）？点击「取消」放弃上传。`
        );
        if (proceed) {
          try {
            await PlatformApi.uploadDocument(kbId, file, { duplicateAction: 'new_version' });
            toast(`「${file.name}」已作为新版本 v${info.next_version || 2} 上传`);
            const docs = await runSectionFetch('docs', () => PlatformApi.getDocuments(kbId));
            if (isSessionAlive(epoch, uid) && docs !== null) {
              state.documents = docs;
              renderKbManager(state.user?.role === 'admin' ? '#aKbContainer' : '#tKbContainer');
            }
          } catch (retryErr) {
            toast(`上传失败：${retryErr.message}`);
          }
        } else {
          toast('已取消上传新版本');
        }
      } else {
        toast(`上传冲突：${err.message}`);
      }
    } else {
      toast(`上传失败：${err.message}`);
    }
  } finally {
    input.value = '';
  }
});

// H05：复核打分严格校验（整数、0..maxScore、评语非空、未发布）
document.addEventListener('submit', async e => {
  const form = e.target.closest('[data-publish-review-form]');
  if (!form) return;
  e.preventDefault();
  const reviewId = form.dataset.publishReviewForm;
  const maxScore = Number(form.dataset.maxScore || 100);
  const rawScore = form.querySelector('input[name="final_score"]').value.trim();
  const feedback = form.querySelector('textarea[name="teacher_feedback"]').value.trim();

  if (!/^\d+$/.test(rawScore)) {
    toast('最终成绩必须为非负整数');
    return;
  }
  const score = Number(rawScore);
  if (!Number.isInteger(score) || score < 0 || score > maxScore) {
    toast(`最终成绩必须在 0 到本题满分（${maxScore}）之间`);
    return;
  }
  if (!feedback) {
    toast('请填写教师评语后再发布最终成绩');
    return;
  }

  const detail = state.reviewDetails.get(String(reviewId));
  if (detail?.published) {
    toast('该提交已发布成绩，请勿重复提交');
    return;
  }

  const btn = form.querySelector('button[type="submit"]');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '发布中…';
  try {
    await PlatformApi.publishReview(reviewId, {
      finalScore: score,
      teacherFeedback: feedback,
      expectedSubmissionId: detail?.submissionId ?? null,
      expectedQuestionId: detail?.questionId ?? null,
    });
    state.reviewDetails.delete(String(reviewId));
    state.reviewDrafts.delete(String(reviewId));
    toast(`复核 #${reviewId} 最终成绩（${score} 分）已发布`);
    await syncAllData({ silent: true });
  } catch (err) {
    toast(`发布成绩失败：${err.message}`);
    btn.disabled = false;
    btn.innerHTML = `${ICON('i-check', 'ic sm')}发布最终成绩`;
  }
});

// 新建/编辑题目弹窗交互
$('#addCaseRowBtn')?.addEventListener('click', () => appendCaseRow({}));
$('#addRubricRowBtn')?.addEventListener('click', () => appendRubricRow({}));

// M05：建题成功但发布失败时，仅重试发布，不重复新建题目
$('#qRetryPublishBtn')?.addEventListener('click', async () => {
  const qid = state.pendingPublishQuestionId;
  if (!qid) return;
  const btn = $('#qRetryPublishBtn');
  btn.disabled = true;
  btn.textContent = '发布中…';
  try {
    await PlatformApi.publishQuestion(qid);
    hidePublishRetryBar();
    closeModal('questionModal');
    toast(`任务 #${qid} 发布成功`);
    await syncAllData({ silent: true });
  } catch (err) {
    $('#qModalErr').textContent = `重试发布失败：${err.message}`;
    $('#qModalErr').classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = '仅重试发布';
  }
});

function fillQuestionModalWithDraft(parsed) {
  const { questionId, message, draft } = parsed;
  if (!draft) return;
  if (questionId) {
    $('#qEditId').value = String(questionId);
    $('#qModalTitle').textContent = `AI 已生成草稿 #${questionId}（可微调或直接发布）`;
    $('#qInitialStatus').value = 'draft';
    $('#qInitialStatus').disabled = true;
    $('#qSubmitBtn').textContent = '保存修改';
    state.pendingPublishQuestionId = questionId;
    $('#qPublishRetryText').textContent = message || `AI 已生成题目草稿 #${questionId}，核对无误后可直接点击右侧「一键发布」推送至学生端。`;
    $('#qRetryPublishBtn').textContent = '一键发布';
    $('#qPublishRetryBar').hidden = false;
  }
  $('#qTitle').value = draft.title || '';
  $('#qDesc').value = draft.desc || '';
  $('#qReq').value = draft.requirement || '';
  $('#qEntry').value = draft.entryPoint || '';
  $('#qLang').value = draft.language || 'python';
  $('#qMaxScore').value = draft.maxScore || 100;
  $('#qTaskLevel').value = draft.taskLevel === 'challenge' ? 'challenge' : 'basic';
  $('#qCaseRows').innerHTML = '';
  (draft.allCases?.length ? draft.allCases : [{}]).forEach(c => appendCaseRow(c));
  $('#qRubricRows').innerHTML = '';
  (draft.rubrics?.length ? draft.rubrics : [{ criterion: '逻辑正确性', score: draft.maxScore || 100, type: 'logic' }]).forEach(r => appendRubricRow(r));
}

$('#aiPromptForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const errBox = $('#aiPromptErr');
  errBox.classList.remove('show');
  const kbId = $('#aiPromptKb').value;
  const topic = $('#aiPromptText').value.trim();
  const entryPoint = $('#aiPromptEntry').value.trim();
  if (!kbId || !topic) {
    errBox.textContent = '请选择课程知识库并输入完整的出题提示词';
    errBox.classList.add('show');
    return;
  }

  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const rev = ++aiGenRevision;
  const signal = newScopedSignal('aiGen');
  const btn = $('#aiPromptSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'AI 正在生成题目…';

  try {
    const parsed = await PlatformApi.aiGenerateQuestion({ kbId, topic, entryPoint }, { signal });
    if (!isSessionAlive(epoch, uid) || rev !== aiGenRevision) return;
    closeModal('aiPromptModal');
    await syncAllData({ silent: true });
    if (!isSessionAlive(epoch, uid)) return;
    openQuestionModal(null);
    fillQuestionModalWithDraft(parsed);
    toast(parsed.message || 'AI 出题成功，请核对后发布');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid)) return;
    errBox.textContent = `AI 生成失败：${err.message}`;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `${ICON('i-spark', 'ic sm')}生成题目草稿`;
  }
});

$('#classForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const errBox = $('#classModalErr');
  errBox.classList.remove('show');
  const name = $('#classNameInput').value.trim();
  if (!name) {
    errBox.textContent = '请填写班级名称';
    errBox.classList.add('show');
    return;
  }
  const teacherSel = $('#classTeacherSelect');
  const teacherId = teacherSel.value;
  const teacherName = teacherSel.options[teacherSel.selectedIndex]?.textContent?.split(' (')[0] || '';
  const studentIds = $$('input[name="class_student"]:checked', $('#classStudentChecklist')).map(el => el.value);

  const btn = $('#classSubmitBtn');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    await PlatformApi.saveClass({
      id: $('#classEditId').value || null,
      name,
      term: $('#classTermInput').value.trim(),
      teacherId,
      teacherName,
      studentIds,
    });
    closeModal('classModal');
    toast(`班级「${name}」已保存`);
    await syncAllData({ silent: true });
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存班级';
  }
});

$('#aiGenRunBtn')?.addEventListener('click', async () => {
  const kbId = $('#aiGenKb').value;
  const topic = $('#aiGenTopic').value.trim();
  const entryPoint = $('#aiGenEntry').value.trim();
  if (!kbId || !topic) {
    toast('请选择知识库并填写出题提示词');
    return;
  }
  const epoch = sessionEpoch;
  const uid = state.user?.id;
  const rev = ++aiGenRevision;
  const signal = newScopedSignal('aiGen');
  const btn = $('#aiGenRunBtn');
  btn.disabled = true;
  btn.textContent = '生成中…';
  try {
    const parsed = await PlatformApi.aiGenerateQuestion({ kbId, topic, entryPoint }, { signal });
    if (!isSessionAlive(epoch, uid) || rev !== aiGenRevision || !$('#questionModal').classList.contains('open')) return;
    fillQuestionModalWithDraft(parsed);
    await syncAllData({ silent: true });
    toast(parsed.message || 'AI 已生成题目草稿，请核对后发布');
  } catch (err) {
    if (err?.abortedByCaller || !isSessionAlive(epoch, uid)) return;
    toast(`AI 出题失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '生成草稿';
  }
});

$('#questionForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const errBox = $('#qModalErr');
  errBox.classList.remove('show');

  const editId = $('#qEditId').value;
  // H06：保留原有 case id、is_hidden 与 rubric id、原始 type
  const testCases = $$('.case-row', $('#qCaseRows')).map(row => {
    const item = {
      input_data: $('.c-input', row).value,
      expected_output: $('.c-expected', row).value,
      description: $('.c-desc', row).value.trim() || null,
      is_hidden: $('.c-hidden', row).checked,
    };
    if (row.dataset.caseId) item.id = PlatformApi.parseSafeId(row.dataset.caseId);
    return item;
  });

  const rubrics = $$('.rubric-row', $('#qRubricRows')).map(row => {
    const item = {
      criterion: $('.r-criterion', row).value.trim(),
      score: Number($('.r-score', row).value || 0),
      type: $('.r-type', row).value || 'logic',
      description: $('.r-desc', row).value.trim() || null,
    };
    if (row.dataset.rubricId) item.id = PlatformApi.parseSafeId(row.dataset.rubricId);
    return item;
  }).filter(r => r.criterion && r.score > 0);

  if (!testCases.length || !rubrics.length) {
    errBox.textContent = '请至少填写 1 项测试样例和 1 项评分量规';
    errBox.classList.add('show');
    return;
  }

  const desiredStatus = $('#qInitialStatus').value;
  const payload = {
    title: $('#qTitle').value.trim(),
    description: $('#qDesc').value.trim(),
    requirement: $('#qReq').value.trim(),
    language: $('#qLang').value.trim() || 'python',
    entry_point: $('#qEntry').value.trim() || null,
    max_score: Number($('#qMaxScore').value || 100),
    task_level: $('#qTaskLevel').value === 'challenge' ? 'challenge' : 'basic',
    target_class_ids: getSelectedQuestionTargetClassIds(),
    status: desiredStatus,
    rubrics,
    test_cases: testCases,
  };

  const btn = $('#qSubmitBtn');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    if (editId) {
      delete payload.status;
      try {
        await PlatformApi.updateQuestion(editId, payload);
        hidePublishRetryBar();
        toast(`任务 #${editId} 已更新`);
        closeModal('questionModal');
        await syncAllData({ silent: true });
      } catch (updateErr) {
        const msg = String(updateErr?.message || '');
        const isPublishedLock = updateErr?.status === 400 && (msg.includes('草稿') || msg.includes('draft'));
        if (!isPublishedLock) throw updateErr;

        // 后端限制仅草稿允许 PUT：自动创建修订版并立即发布，同时关闭旧版本，实现已发布题目可修改
        const created = await PlatformApi.createQuestion({ ...payload, status: 'draft' });
        await PlatformApi.publishQuestion(created.id);
        await PlatformApi.closeQuestion(editId).catch(() => { /* ignore */ });
        hidePublishRetryBar();
        toast(`已发布修订版任务 #${created.id}（旧版 #${editId} 已自动关闭）`);
        closeModal('questionModal');
        await syncAllData({ silent: true });
      }
    } else {
      const created = await PlatformApi.createQuestion(payload);
      // M05：创建成功后立即锁定为已有题目 ID，防止发布失败时重试导致重复建题
      $('#qEditId').value = String(created.id);
      $('#qModalTitle').textContent = `编辑任务 #${created.id}`;
      $('#qInitialStatus').disabled = true;

      if (desiredStatus === 'published' && created.backendStatus !== 'published') {
        try {
          await PlatformApi.publishQuestion(created.id);
        } catch (pubErr) {
          state.pendingPublishQuestionId = created.id;
          $('#qPublishRetryText').textContent = `任务 #${created.id} 已成功创建（草稿），但发布失败：${pubErr.message}。点击右侧按钮可仅重试发布，不会重复创建。`;
          $('#qPublishRetryBar').hidden = false;
          await syncAllData({ silent: true });
          return;
        }
      }
      hidePublishRetryBar();
      toast(desiredStatus === 'published' ? `任务 #${created.id} 已创建并发布` : `草稿 #${created.id} 已保存`);
      closeModal('questionModal');
      await syncAllData({ silent: true });
    }
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = $('#qEditId').value ? '保存修改' : '创建任务';
  }
});

$('#createUserForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const errBox = $('#createUserErr');
  errBox.classList.remove('show');
  const btn = $('#createUserSubmitBtn');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const created = await PlatformApi.createUser({
      username: $('#newUsername').value,
      password: $('#newUserPassword').value,
      role: $('#newUserRole').value,
    });
    closeModal('createUserModal');
    toast(`账号「${created.username}」(${ROLE_META[created.role]?.label || created.role}) 已创建`);
    await syncAllData({ silent: true });
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = '确认创建';
  }
});

$('#createKbForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const errBox = $('#createKbErr');
  errBox.classList.remove('show');
  const btn = $('#createKbSubmitBtn');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    await PlatformApi.createKnowledgeBase({
      name: $('#newKbName').value,
      description: $('#newKbDesc').value,
    });
    closeModal('createKbModal');
    toast('知识库已创建');
    await syncAllData({ silent: true });
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = '创建知识库';
  }
});

/* =========================================================
   v3.5 浅色/深色主题切换、首页状态筛选、工作台更多菜单与拖拽分栏
   ========================================================= */
function applyUiTheme(theme) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = mode;
  try { localStorage.setItem('pyke_ui_theme', mode); } catch { /* ignore */ }
  const useEl = $('#themeToggleIcon use');
  if (useEl) useEl.setAttribute('href', mode === 'dark' ? '#i-sun' : '#i-moon');
  if ($('#themeToggleBtn')) {
    $('#themeToggleBtn').title = mode === 'dark' ? '切换为浅色主题' : '切换为深色主题';
  }
}

(function initThemeAndWorkspaceEnhancements() {
  let savedTheme = 'light';
  try { savedTheme = localStorage.getItem('pyke_ui_theme') || 'light'; } catch { /* ignore */ }
  applyUiTheme(savedTheme);

  $('#themeToggleBtn')?.addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    applyUiTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // 首页任务状态筛选
  $('#sHomeFilterSeg')?.addEventListener('click', e => {
    const btn = e.target.closest('button[data-hs]');
    if (!btn) return;
    studentHomeFilter = btn.dataset.hs || 'all';
    $$('#sHomeFilterSeg button').forEach(b => b.classList.toggle('on', b === btn));
    renderStudentHome();
  });

  // 编辑器工具栏「··· 更多」下拉菜单
  const moreBtn = $('#edMoreBtn');
  const moreMenu = $('#edMoreMenu');
  const closeMoreMenu = () => {
    if (!moreMenu || moreMenu.hidden) return;
    moreMenu.hidden = true;
    moreBtn?.setAttribute('aria-expanded', 'false');
  };
  moreBtn?.addEventListener('click', e => {
    e.stopPropagation();
    if (!moreMenu) return;
    const nextOpen = moreMenu.hidden;
    moreMenu.hidden = !nextOpen;
    moreBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  });
  moreMenu?.addEventListener('click', () => closeMoreMenu());
  document.addEventListener('click', e => {
    if (!e.target.closest('#edMoreWrap')) closeMoreMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeMoreMenu();
  });

  // 工作台左右拖拽调整题面/编辑器宽度
  const wsEl = $('#ws');
  const resX = $('#wsResizerX');
  if (wsEl && resX) {
    try {
      const savedLeft = Number(localStorage.getItem('pyke_ws_left_w'));
      if (savedLeft >= 260 && savedLeft <= 640) {
        wsEl.style.setProperty('--ws-left-w', `${savedLeft}px`);
      }
    } catch { /* ignore */ }

    const applyLeftW = px => {
      const clamped = Math.max(260, Math.min(640, Math.round(px)));
      wsEl.style.setProperty('--ws-left-w', `${clamped}px`);
      try { localStorage.setItem('pyke_ws_left_w', String(clamped)); } catch { /* ignore */ }
    };

    resX.addEventListener('pointerdown', e => {
      e.preventDefault();
      resX.setPointerCapture(e.pointerId);
      resX.classList.add('active');
      wsEl.classList.add('resizing');
      const startX = e.clientX;
      const startW = $('#workspaceQuestion')?.getBoundingClientRect().width || 390;
      const onMove = mv => applyLeftW(startW + (mv.clientX - startX));
      const onUp = () => {
        resX.classList.remove('active');
        wsEl.classList.remove('resizing');
        resX.removeEventListener('pointermove', onMove);
        resX.removeEventListener('pointerup', onUp);
        resX.removeEventListener('pointercancel', onUp);
      };
      resX.addEventListener('pointermove', onMove);
      resX.addEventListener('pointerup', onUp);
      resX.addEventListener('pointercancel', onUp);
    });
    resX.addEventListener('keydown', e => {
      const curW = $('#workspaceQuestion')?.getBoundingClientRect().width || 390;
      if (e.key === 'ArrowLeft') { e.preventDefault(); applyLeftW(curW - 24); }
      if (e.key === 'ArrowRight') { e.preventDefault(); applyLeftW(curW + 24); }
    });
  }

  // 工作台左右拖拽调整编辑器/AI 辅导面板宽度
  const resAi = $('#wsResizerAi');
  if (wsEl && resAi) {
    try {
      const savedAi = Number(localStorage.getItem('pyke_ws_ai_w'));
      if (savedAi >= 360 && savedAi <= 760) {
        wsEl.style.setProperty('--ws-ai-w', `${savedAi}px`);
      }
    } catch { /* ignore */ }

    const applyAiW = px => {
      const clamped = Math.max(360, Math.min(760, Math.round(px)));
      wsEl.classList.remove('ai-wide');
      const expBtn = $('#aiExpandBtn');
      if (expBtn) { expBtn.setAttribute('aria-pressed', 'false'); expBtn.textContent = '展开'; }
      wsEl.style.setProperty('--ws-ai-w', `${clamped}px`);
      try { localStorage.setItem('pyke_ws_ai_w', String(clamped)); } catch { /* ignore */ }
    };

    resAi.addEventListener('pointerdown', e => {
      e.preventDefault();
      resAi.setPointerCapture(e.pointerId);
      resAi.classList.add('active');
      wsEl.classList.add('resizing');
      const startX = e.clientX;
      const startW = $('#workspaceAi')?.getBoundingClientRect().width || 460;
      const onMove = mv => applyAiW(startW - (mv.clientX - startX));
      const onUp = () => {
        resAi.classList.remove('active');
        wsEl.classList.remove('resizing');
        resAi.removeEventListener('pointermove', onMove);
        resAi.removeEventListener('pointerup', onUp);
        resAi.removeEventListener('pointercancel', onUp);
      };
      resAi.addEventListener('pointermove', onMove);
      resAi.addEventListener('pointerup', onUp);
      resAi.addEventListener('pointercancel', onUp);
    });
    resAi.addEventListener('keydown', e => {
      const curW = $('#workspaceAi')?.getBoundingClientRect().width || 460;
      if (e.key === 'ArrowLeft') { e.preventDefault(); applyAiW(curW + 24); }
      if (e.key === 'ArrowRight') { e.preventDefault(); applyAiW(curW - 24); }
    });
  }

  // 工作台上下拖拽调整代码区/控制台高度
  const resY = $('#wsResizerY');
  const consoleEl = $('#wsConsole');
  if (resY && consoleEl) {
    try {
      const savedConH = Number(localStorage.getItem('pyke_ws_console_h'));
      if (savedConH >= 150 && savedConH <= 460) {
        consoleEl.style.height = `${savedConH}px`;
      }
    } catch { /* ignore */ }

    const applyConH = px => {
      const clamped = Math.max(150, Math.min(460, Math.round(px)));
      consoleEl.style.height = `${clamped}px`;
      try { localStorage.setItem('pyke_ws_console_h', String(clamped)); } catch { /* ignore */ }
    };

    resY.addEventListener('pointerdown', e => {
      e.preventDefault();
      resY.setPointerCapture(e.pointerId);
      resY.classList.add('active');
      wsEl?.classList.add('resizing');
      const startY = e.clientY;
      const startH = consoleEl.getBoundingClientRect().height || 230;
      const onMove = mv => applyConH(startH - (mv.clientY - startY));
      const onUp = () => {
        resY.classList.remove('active');
        wsEl?.classList.remove('resizing');
        resY.removeEventListener('pointermove', onMove);
        resY.removeEventListener('pointerup', onUp);
        resY.removeEventListener('pointercancel', onUp);
      };
      resY.addEventListener('pointermove', onMove);
      resY.addEventListener('pointerup', onUp);
      resY.addEventListener('pointercancel', onUp);
    });
    resY.addEventListener('keydown', e => {
      const curH = consoleEl.getBoundingClientRect().height || 230;
      if (e.key === 'ArrowUp') { e.preventDefault(); applyConH(curH + 24); }
      if (e.key === 'ArrowDown') { e.preventDefault(); applyConH(curH - 24); }
    });
  }
})();

  /* ==================== 邀请二维码、学生入班、批量导入与复议弹窗逻辑 ==================== */
  function buildJoinUrl(inviteCode) {
    const origin = location.origin && location.origin !== 'null' ? location.origin : PlatformApi.getOrigin();
    return `${origin}/#/join?code=${encodeURIComponent(String(inviteCode || '').trim().toUpperCase())}`;
  }

  function renderInviteModalContent(cls) {
    if (!cls) return;
    activeInviteClassId = cls.id;
    $('#inviteClassModalTitle').textContent = `邀请学生加入「${cls.name}」`;
    $('#inviteClassSub').textContent = `${cls.term || '当前学期'} · 授课教师：${cls.teacherName || state.user?.username || '任课教师'}（支持扫码注册或直接登录入班）`;
    const code = cls.inviteCode || '------';
    const joinUrl = buildJoinUrl(code);
    $('#inviteCodeText').textContent = code;
    $('#inviteLinkText').textContent = joinUrl;
    if ($('#inviteEnabledCheck')) $('#inviteEnabledCheck').checked = cls.inviteEnabled !== false;
    const qrMount = $('#inviteQrMount');
    if (qrMount) {
      if (cls.inviteEnabled === false) {
        qrMount.innerHTML = '<div style="font-size:12px;color:var(--text-3);text-align:center;padding:16px">当前邀请已关闭<br>勾选右侧开关重新开启</div>';
      } else if (window.QrLite?.toSvg && cls.inviteCode) {
        qrMount.innerHTML = window.QrLite.toSvg(joinUrl, { size: 192 });
      } else {
        qrMount.innerHTML = `<div style="font-family:var(--mono);font-size:20px;font-weight:700">${esc(code)}</div>`;
      }
    }
  }

  async function openInviteClassModal(classId) {
    let cls = state.classes.find(c => String(c.id) === String(classId));
    if (!cls) return;
    if (!cls.inviteCode) {
      try {
        const updated = await PlatformApi.updateClassInviteCode(cls.id, { refresh: true });
        cls.inviteCode = updated.invite_code || cls.inviteCode;
        cls.inviteEnabled = updated.invite_enabled !== false;
      } catch (err) {
        toast(`获取邀请码失败：${err.message}`);
      }
    }
    renderInviteModalContent(cls);
    openModal('inviteClassModal');
  }

  $('#copyInviteLinkBtn')?.addEventListener('click', async () => {
    const link = $('#inviteLinkText')?.textContent || '';
    if (!link) return;
    try { await navigator.clipboard.writeText(link); toast('已复制入班链接'); } catch { toast('请手动复制链接'); }
  });
  $('#copyInviteCodeBtn')?.addEventListener('click', async () => {
    const code = $('#inviteCodeText')?.textContent || '';
    if (!code) return;
    try { await navigator.clipboard.writeText(code); toast(`已复制邀请码：${code}`); } catch { toast('请手动复制邀请码'); }
  });
  $('#refreshInviteCodeBtn')?.addEventListener('click', async () => {
    if (!activeInviteClassId) return;
    try {
      const updated = await PlatformApi.updateClassInviteCode(activeInviteClassId, { refresh: true });
      const cls = state.classes.find(c => String(c.id) === String(activeInviteClassId));
      if (cls) {
        cls.inviteCode = updated.invite_code || '';
        cls.inviteEnabled = updated.invite_enabled !== false;
        renderInviteModalContent(cls);
        renderCurrentRoleViews();
      }
      toast(`已生成新邀请码：${updated.invite_code}`);
    } catch (err) { toast(`刷新失败：${err.message}`); }
  });
  $('#inviteEnabledCheck')?.addEventListener('change', async e => {
    if (!activeInviteClassId) return;
    try {
      const updated = await PlatformApi.updateClassInviteCode(activeInviteClassId, { enabled: e.target.checked });
      const cls = state.classes.find(c => String(c.id) === String(activeInviteClassId));
      if (cls) {
        cls.inviteEnabled = updated.invite_enabled !== false;
        renderInviteModalContent(cls);
      }
      toast(e.target.checked ? '已开启扫码/邀请码入班' : '已关闭该班级自助入班');
    } catch (err) {
      toast(`更新开关失败：${err.message}`);
      e.target.checked = !e.target.checked;
    }
  });

  async function openJoinClassModal(prefillCode = '') {
    $('#joinClassErr')?.classList.remove('show');
    const input = $('#joinCodeInput');
    const preview = $('#joinClassPreview');
    if (input) input.value = (prefillCode || '').toUpperCase();
    if (preview) { preview.hidden = true; preview.textContent = ''; }
    openModal('joinClassModal');
    if (prefillCode) {
      try {
        const info = await PlatformApi.getClassInviteInfo(prefillCode);
        if (preview) {
          preview.textContent = `目标班级：${info.name}（${info.term || '当前学期'} · 授课教师：${info.teacher_name}）`;
          preview.hidden = false;
        }
      } catch (err) {
        if ($('#joinClassErr')) {
          $('#joinClassErr').textContent = err.message;
          $('#joinClassErr').classList.add('show');
        }
      }
    }
  }

  $('#joinClassForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = $('#joinClassErr');
    errBox?.classList.remove('show');
    const code = ($('#joinCodeInput')?.value || '').trim().toUpperCase();
    if (!code) return;
    const btn = $('#joinClassSubmitBtn');
    btn.disabled = true;
    btn.textContent = '加入中…';
    try {
      const res = await PlatformApi.joinClassByCode(code);
      closeModal('joinClassModal');
      if (location.hash.startsWith('#/join')) location.hash = '#/s-home';
      toast(res.message || '已成功加入班级');
      await syncAllData({ silent: true });
    } catch (err) {
      if (errBox) { errBox.textContent = err.message; errBox.classList.add('show'); }
    } finally {
      btn.disabled = false;
      btn.textContent = '确认加入班级';
    }
  });

  function openRosterImportModal() {
    $('#rosterImportErr')?.classList.remove('show');
    if ($('#rosterFileInput')) $('#rosterFileInput').value = '';
    if ($('#rosterPreviewMount')) $('#rosterPreviewMount').innerHTML = '';
    if ($('#commitRosterBtn')) $('#commitRosterBtn').disabled = true;
    if ($('#exportCreatedCredsBtn')) $('#exportCreatedCredsBtn').hidden = true;
    lastRosterCreatedAccounts = [];
    openModal('rosterImportModal');
  }

  $('#downloadRosterTplBtn')?.addEventListener('click', async () => {
    try {
      const blob = await PlatformApi.downloadRosterTemplate();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'pyke_roster_template.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('已下载标准花名册模板 (.csv)');
    } catch (err) { toast(err.message); }
  });

  async function runRosterPreview() {
    const errBox = $('#rosterImportErr');
    errBox?.classList.remove('show');
    const file = $('#rosterFileInput')?.files?.[0];
    if (!file) { toast('请先选择 .csv 或 .xlsx 花名册文件'); return; }
    const btn = $('#previewRosterBtn');
    btn.disabled = true;
    btn.textContent = '解析中…';
    try {
      const res = await PlatformApi.previewRosterImport(file);
      const s = res.summary || {};
      const rows = res.preview_rows || [];
      const errs = res.errors || [];
      $('#rosterPreviewMount').innerHTML = `
        <div class="roster-summary-grid">
          <div><span>新建 / 复用教师</span><b>+${esc(s.new_teachers || 0)} / ${esc(s.existing_teachers || 0)}</b></div>
          <div><span>新建 / 复用班级</span><b>+${esc(s.new_classes || 0)} / ${esc(s.existing_classes || 0)}</b></div>
          <div><span>新建 / 复用学生</span><b>+${esc(s.new_students || 0)} / ${esc(s.existing_students || 0)}</b></div>
          <div><span>班级归属 / 异常行</span><b>${esc(s.memberships || 0)} / ${esc(res.error_count || 0)}</b></div>
        </div>
        ${errs.length ? `<div class="state-banner warn" style="margin-bottom:10px"><span>校验提示：${errs.slice(0, 6).map(esc).join('；')}</span></div>` : ''}
        <div class="roster-preview-table">
          <table class="clean-table">
            <thead><tr><th>行号</th><th>班级名称</th><th>学期</th><th>授课教师</th><th>学生账号</th></tr></thead>
            <tbody>${rows.map(r => `<tr><td class="mono">${esc(r.row_no)}</td><td><b>${esc(r.class_name)}</b></td><td>${esc(r.term)}</td><td>${esc(r.teacher_username || '—')}</td><td>${esc(r.student_username || '—')}</td></tr>`).join('')}</tbody>
          </table>
        </div>`;
      if ($('#commitRosterBtn')) $('#commitRosterBtn').disabled = !(res.total_valid_rows > 0);
    } catch (err) {
      if (errBox) { errBox.textContent = err.message; errBox.classList.add('show'); }
      if ($('#commitRosterBtn')) $('#commitRosterBtn').disabled = true;
    } finally {
      btn.disabled = false;
      btn.textContent = '解析预览';
    }
  }
  $('#previewRosterBtn')?.addEventListener('click', runRosterPreview);
  $('#rosterFileInput')?.addEventListener('change', () => {
    if ($('#rosterFileInput')?.files?.[0]) runRosterPreview();
  });

  $('#commitRosterBtn')?.addEventListener('click', async () => {
    const file = $('#rosterFileInput')?.files?.[0];
    if (!file) return;
    const btn = $('#commitRosterBtn');
    const errBox = $('#rosterImportErr');
    errBox?.classList.remove('show');
    btn.disabled = true;
    btn.textContent = '导入中…';
    try {
      const res = await PlatformApi.commitRosterImport(file);
      const s = res.summary || {};
      lastRosterCreatedAccounts = Array.isArray(res.created_accounts) ? res.created_accounts : [];
      if ($('#exportCreatedCredsBtn')) $('#exportCreatedCredsBtn').hidden = lastRosterCreatedAccounts.length === 0;
      $('#rosterPreviewMount').innerHTML = `
        <div class="state-banner" style="background:var(--ok-weak);color:var(--ok)">
          <span>✅ 批量导入完成：新建教师 ${esc(s.created_teachers || 0)} 名、新建班级 ${esc(s.created_classes || 0)} 个、新建学生 ${esc(s.created_students || 0)} 名、新增入班关联 ${esc(s.added_memberships || 0)} 条。</span>
        </div>`;
      toast('批量花名册导入成功');
      await syncAllData({ silent: true });
    } catch (err) {
      if (errBox) { errBox.textContent = err.message; errBox.classList.add('show'); }
      btn.disabled = false;
    } finally {
      btn.textContent = '确认批量导入落库';
    }
  });

  $('#exportCreatedCredsBtn')?.addEventListener('click', () => {
    if (!lastRosterCreatedAccounts.length) return;
    const header = '角色,账号,初始密码,所属班级\n';
    const body = lastRosterCreatedAccounts.map(a =>
      `${a.role === 'teacher' ? '教师' : '学生'},${a.username},${a.initial_password},${a.class_name}`
    ).join('\n');
    const blob = new Blob(['\ufeff' + header + body], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pyke_created_accounts.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  $('#appealForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = $('#appealModalErr');
    errBox?.classList.remove('show');
    const subId = $('#appealSubId')?.value;
    const reason = ($('#appealReasonInput')?.value || '').trim();
    if (!subId || reason.length < 3) return;
    const btn = $('#appealSubmitBtn');
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const res = await PlatformApi.appealSubmission(subId, reason);
      closeModal('appealModal');
      toast(res.message || '复议申请已提交');
      await syncAllData({ silent: true });
      renderStudentFeedback(subId);
    } catch (err) {
      if (errBox) { errBox.textContent = err.message; errBox.classList.add('show'); }
    } finally {
      btn.disabled = false;
      btn.textContent = '提交复议申请';
    }
  });

  // 教师/管理员复核工作台键盘快捷导航（↑ / ↓ 快速切换上一份/下一份待复核）
  document.addEventListener('keydown', e => {
    const activeView = $('.view.active')?.dataset.view;
    if (activeView !== 't-reviews' && activeView !== 'a-reviews') return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const visible = getVisiblePendingReviews();
    if (!visible.length) return;
    e.preventDefault();
    const idx = visible.findIndex(r => String(r.reviewId) === String(state.selectedReviewId));
    const nextIdx = e.key === 'ArrowDown'
      ? Math.min(visible.length - 1, idx + 1)
      : Math.max(0, idx - 1);
    const nextRev = visible[nextIdx];
    if (!nextRev || String(nextRev.reviewId) === String(state.selectedReviewId)) return;
    state.selectedReviewId = nextRev.reviewId;
    const boardSel = activeView === 'a-reviews' ? '#adminReviewBoard' : '#teacherReviewBoard';
    $$('[data-select-review]', $(boardSel)).forEach(b => b.classList.toggle('selected', b.dataset.selectReview === String(nextRev.reviewId)));
    loadAndRenderReviewDetail(boardSel, nextRev.reviewId);
  });

  window.addEventListener('hashchange', () => {
    const joinCode = parseJoinCodeFromHash();
    if (!joinCode) return;
    if (state.user && PlatformApi.getToken()) {
      if (state.user.role === 'student') openJoinClassModal(joinCode);
    } else {
      setupLoginInviteBanner(joinCode);
    }
  });

/* =========================================================
   启动初始化
   ========================================================= */
(async function bootstrap() {
  setLoginRole('student');
  const initialJoinCode = parseJoinCodeFromHash();
  const token = PlatformApi.getToken();
  if (!token) {
    showLoginScreen();
    if (initialJoinCode) setupLoginInviteBanner(initialJoinCode);
    return;
  }

  try {
    const me = await PlatformApi.getMe();
    state.user = me;
    PlatformApi.setSavedUser(me);
    enterAuthenticatedShell();
    await syncAllData({ silent: true });
    if (initialJoinCode && me.role === 'student') {
      openJoinClassModal(initialJoinCode);
    }
  } catch {
    PlatformApi.clearAuth();
    state.user = null;
    showLoginScreen();
    if (initialJoinCode) setupLoginInviteBanner(initialJoinCode);
  }
})();
