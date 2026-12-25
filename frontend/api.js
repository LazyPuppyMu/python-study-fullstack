/* =========================================================
   Python 课练 · 教-学-评三端真实后端 API 客户端（安全加固版）
   修复范围：H01, H02, H03, H04, H05, H06, M01, M02, M03, M05
   ========================================================= */

(function (global) {
  const APP_CONFIG = global.__PYKE_CONFIG__ || {};
  const FALLBACK_LOCAL_API = 'http://127.0.0.1:8010';

  function getDefaultBaseUrl() {
    if (typeof APP_CONFIG.apiBaseUrl === 'string' && APP_CONFIG.apiBaseUrl.trim()) {
      return APP_CONFIG.apiBaseUrl.trim().replace(/\/+$/, '');
    }
    if (global.location && global.location.protocol === 'https:' && global.location.origin) {
      return global.location.origin.replace(/\/+$/, '');
    }
    return FALLBACK_LOCAL_API;
  }

  const DEFAULT_BASE_URL = getDefaultBaseUrl();
  const ALLOW_CUSTOM_API_BASE = APP_CONFIG.allowCustomApiBase !== undefined
    ? Boolean(APP_CONFIG.allowCustomApiBase)
    : !(global.location && global.location.protocol === 'https:' && APP_CONFIG.apiBaseUrl);
  const ALLOWED_ORIGINS = Array.isArray(APP_CONFIG.allowedOrigins)
    ? APP_CONFIG.allowedOrigins.map(o => String(o).replace(/\/+$/, ''))
    : null;

  const STORAGE_KEYS = {
    baseUrl: 'pyke_v4_base_url',
    token: 'pyke_v4_token',
    user: 'pyke_v4_user',
    sessionOrigin: 'pyke_v4_session_origin',
    authEvent: 'pyke_v4_auth_event',
    localSubsPrefix: 'pyke_v4_local_subs',
    draftPrefix: 'pyke_v4_draft',
    classesPrefix: 'pyke_v4_classes',
  };

  /* ---------- 存储封装（会话隔离在 sessionStorage，跨标签仅广播无密事件） ---------- */
  function readSession(key, fallback = '') {
    try { return global.sessionStorage?.getItem(key) ?? fallback; } catch { return fallback; }
  }
  function writeSession(key, value) {
    try {
      if (!global.sessionStorage) return false;
      if (value === null || value === undefined || value === '') global.sessionStorage.removeItem(key);
      else global.sessionStorage.setItem(key, String(value));
      return true;
    } catch { return false; }
  }
  function readLocal(key, fallback = '') {
    try { return global.localStorage?.getItem(key) ?? fallback; } catch { return fallback; }
  }
  function writeLocal(key, value) {
    try {
      if (!global.localStorage) return false;
      if (value === null || value === undefined || value === '') global.localStorage.removeItem(key);
      else global.localStorage.setItem(key, String(value));
      return true;
    } catch { return false; }
  }

  /* ---------- H01：严格 URL / Origin 校验 ---------- */
  function validateBaseUrl(rawUrl) {
    const text = String(rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return { valid: false, error: '后端服务地址格式无效，请输入完整的 http:// 或 https:// 地址' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, error: '仅允许 https:// 或受控内网 http:// 协议' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, error: '服务地址中不得包含内嵌凭证' };
    }
    const normalized = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
    if (ALLOWED_ORIGINS && !ALLOWED_ORIGINS.includes(parsed.origin)) {
      return { valid: false, error: `服务地址不在允许的白名单范围内（${parsed.origin}）` };
    }
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    return {
      valid: true,
      url: normalized,
      origin: parsed.origin,
      isInsecureHttp: parsed.protocol === 'http:' && !isLocalhost,
    };
  }

  /* ---------- H02 / M02：严格基础类型解析 ---------- */
  function parseSafeId(val) {
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val;
    if (typeof val === 'string') {
      const s = val.trim();
      if (/^[1-9]\d{0,15}$/.test(s)) return Number(s);
      if (/^[A-Za-z0-9_-]{1,64}$/.test(s)) return s;
    }
    return null;
  }

  function parseFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim())) {
      const n = Number(val.trim());
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function extractErrorMessage(payload, status) {
    if (!payload) return `请求失败（HTTP ${status}）`;
    if (typeof payload === 'string') return payload.slice(0, 300);
    if (typeof payload.detail === 'string') return payload.detail;
    if (payload.detail && typeof payload.detail === 'object' && typeof payload.detail.message === 'string') {
      return payload.detail.message;
    }
    if (Array.isArray(payload.detail) && payload.detail.length) {
      return payload.detail.map(d => {
        const loc = Array.isArray(d.loc) ? d.loc.join('.') + ': ' : '';
        return `${loc}${d.msg || JSON.stringify(d)}`;
      }).join('；');
    }
    if (typeof payload.message === 'string') return payload.message;
    if (typeof payload.error === 'string') return payload.error;
    return `请求失败（HTTP ${status}）`;
  }

  /* ---------- M01：严格列表契约解析 ---------- */
  function extractListStrict(payload, keys = ['items', 'data', 'list', 'results', 'users', 'reviews', 'submissions', 'questions']) {
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === 'object') {
      for (const k of keys) {
        if (Array.isArray(payload[k])) return payload[k];
      }
    }
    const err = new Error('后端返回的数据结构不符合列表契约');
    err.code = 'CONTRACT_MISMATCH';
    throw err;
  }

  /* ---------- H04：按 origin + userId 分区的本机提交缓存 ---------- */
  function buildSubsCacheKey(origin, userId) {
    return `${STORAGE_KEYS.localSubsPrefix}::${origin}::uid_${userId}`;
  }

  function readLocalSubmissions(origin, userId) {
    if (!origin || !userId) return [];
    const raw = readLocal(buildSubsCacheKey(origin, userId), '');
    if (!raw) return [];
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }

  function saveLocalSubmission(origin, userId, entry) {
    if (!origin || !userId || !entry?.id) return false;
    const list = readLocalSubmissions(origin, userId).filter(s => String(s.id) !== String(entry.id));
    list.unshift({ ...entry, isLocalCache: true });
    return writeLocal(buildSubsCacheKey(origin, userId), JSON.stringify(list.slice(0, 100)));
  }

  function clearLocalUserCache(origin, userId) {
    if (!global.localStorage || !origin || !userId) return 0;
    let removed = 0;
    const subsKey = buildSubsCacheKey(origin, userId);
    const draftPrefix = `${STORAGE_KEYS.draftPrefix}::${origin}::uid_${userId}::`;
    try {
      const keys = [];
      for (let i = 0; i < global.localStorage.length; i++) {
        const k = global.localStorage.key(i);
        if (k === subsKey || (k && k.startsWith(draftPrefix))) keys.push(k);
      }
      for (const k of keys) {
        global.localStorage.removeItem(k);
        removed++;
      }
    } catch { /* ignore */ }
    return removed;
  }

  /* ---------- M03：显式提交排序（时间降序 + 稳定数字 ID 降序） ---------- */
  function sortSubmissionsDesc(list) {
    return [...list].sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : NaN;
      const tb = b.createdAt ? Date.parse(b.createdAt) : NaN;
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
      const na = typeof a.id === 'number' ? a.id : Number(a.id);
      const nb = typeof b.id === 'number' ? b.id : Number(b.id);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
      return String(b.id).localeCompare(String(a.id));
    });
  }

  /* ---------- 字段规范化（H05 禁止分数推断发布；H06 保留元数据；M02 拒绝伪造 ID） ---------- */
  function normalizeCase(c) {
    if (!c || typeof c !== 'object') return null;
    const input = c.input_data ?? c.input ?? '';
    const expected = c.expected_output ?? c.expected ?? '';
    return {
      id: parseSafeId(c.id),
      label: typeof c.description === 'string' ? c.description : (typeof c.label === 'string' ? c.label : ''),
      input: typeof input === 'string' ? input : JSON.stringify(input),
      expected: typeof expected === 'string' ? expected : JSON.stringify(expected),
      isHidden: Boolean(c.is_hidden),
    };
  }

  function normalizeRubric(r) {
    if (!r || typeof r !== 'object') return null;
    const score = parseFiniteNumber(r.score);
    return {
      id: parseSafeId(r.id),
      criterion: String(r.criterion ?? ''),
      score: score ?? 0,
      type: typeof r.type === 'string' && r.type.trim() ? r.type.trim() : null,
      description: typeof r.description === 'string' ? r.description : '',
    };
  }

  function normalizeQuestion(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = parseSafeId(raw.id ?? raw.question_id);
    if (id === null) return null; // M02：缺真实 ID 拒绝进入可操作列表

    const hasTestCases = Array.isArray(raw.test_cases);
    const hasRubrics = Array.isArray(raw.rubrics);
    const allCases = hasTestCases ? raw.test_cases.map(normalizeCase).filter(Boolean) : [];
    const publicCases = allCases.filter(c => !c.isHidden);
    const rubrics = hasRubrics ? raw.rubrics.map(normalizeRubric).filter(Boolean) : [];
    const maxScore = parseFiniteNumber(raw.max_score) ?? 100;
    const hasStatus = raw.status !== undefined && raw.status !== null && String(raw.status).trim() !== '';
    const backendStatus = hasStatus ? String(raw.status).toLowerCase() : null;
    const entryPoint = typeof raw.entry_point === 'string' ? raw.entry_point : '';
    const language = typeof raw.language === 'string' && raw.language ? raw.language : 'python';

    return {
      id,
      no: String(id).padStart(2, '0'),
      title: String(raw.title || `题目 #${id}`),
      desc: String(raw.description || ''),
      requirement: String(raw.requirement || ''),
      language,
      entryPoint,
      maxScore,
      taskLevel: String(raw.task_level || raw.taskLevel || 'basic').trim().toLowerCase() === 'challenge' ? 'challenge' : 'basic',
      targetClassIds: Array.isArray(raw.target_class_ids ?? raw.targetClassIds)
        ? (raw.target_class_ids ?? raw.targetClassIds).map(parseSafeId).filter(Boolean)
        : [],
      creatorId: parseSafeId(raw.creator_id),
      hasStatus,
      backendStatus, // draft | published | closed | null
      hasTestCases,
      hasRubrics,
      starter: typeof raw.starter_code === 'string'
        ? raw.starter_code
        : (entryPoint ? `def ${entryPoint}():\n    # 在此处编写你的 Python 代码\n    pass\n` : '# 在此处编写你的 Python 代码\n'),
      signature: entryPoint ? `${entryPoint}  （满分 ${maxScore} 分）` : `满分 ${maxScore} 分 · 语言：${language}`,
      status: backendStatus === 'closed' ? 'locked' : 'todo',
      score: '—',
      cases: publicCases,
      allCases,
      rubrics,
    };
  }

  function isExplicitlyPublished(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const st = String(raw.status || '').toLowerCase();
    return st === 'published' || raw.is_reviewed === true || raw.published === true;
  }

  function normalizeSubmission(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = parseSafeId(raw.submission_id ?? raw.id);
    if (id === null) return null; // M02：拒绝伪造 ID

    const questionId = parseSafeId(raw.question_id ?? raw.questionId);
    const questionTitle = String(raw.question_title || raw.questionTitle || (questionId ? `题目 #${questionId}` : `提交 #${id}`));
    const createdAt = raw.created_at || raw.createdAt || raw.submitted_at || '';
    // H05：严格按服务端显式发布状态，绝不因 final_score=0 误判已发布
    const published = isExplicitlyPublished(raw);
    const parsedFinal = parseFiniteNumber(raw.final_score ?? raw.finalScore);
    const finalScore = published ? parsedFinal : null;
    const teacherFeedback = published ? String(raw.teacher_feedback ?? raw.feedback ?? raw.teacherFeedback ?? '') : '';
    const rawCode = raw.code_content ?? raw.code;

    return {
      id,
      reviewId: parseSafeId(raw.review_id ?? raw.reviewId),
      questionId,
      questionTitle,
      taskLevel: String(raw.task_level || raw.taskLevel || 'basic').trim().toLowerCase() === 'challenge' ? 'challenge' : 'basic',
      usedAi: Boolean(raw.used_ai ?? raw.usedAi),
      studentId: parseSafeId(raw.student_id ?? raw.user_id),
      studentName: String(raw.student_name || raw.username || (raw.student_id ? `学生 #${raw.student_id}` : '')),
      code: typeof rawCode === 'string' ? rawCode : '',
      hasCode: typeof rawCode === 'string' && rawCode.length > 0,
      createdAt: String(createdAt),
      status: published ? 'published' : String(raw.status || 'pending').toLowerCase(),
      published,
      finalScore,
      teacherFeedback,
      testScore: parseFiniteNumber(raw.test_score ?? raw.testScore),
      aiTotalScore: parseFiniteNumber(raw.ai_suggested_score ?? raw.ai_total_score ?? raw.aiTotalScore ?? raw.ai_score),
      criterionScores: Array.isArray(raw.criterion_scores ?? raw.criterionScores) ? (raw.criterion_scores ?? raw.criterionScores) : [],
      aiLineSuggestions: Array.isArray(raw.ai_line_suggestions ?? raw.aiLineSuggestions) ? (raw.ai_line_suggestions ?? raw.aiLineSuggestions) : [],
      aiLogicAnalysis: String(raw.ai_logic_analysis ?? raw.aiLogicAnalysis ?? ''),
      aiIssues: String(raw.ai_issues ?? raw.aiIssues ?? ''),
      aiFeedback: String(raw.ai_feedback ?? raw.aiFeedback ?? ''),
      appealStatus: String(raw.appeal_status ?? raw.appealStatus ?? ''),
      appealReason: String(raw.appeal_reason ?? raw.appealReason ?? ''),
      appealedAt: String(raw.appealed_at ?? raw.appealedAt ?? ''),
      canAppeal: Boolean(raw.can_appeal ?? raw.canAppeal),
      testLog: String(raw.test_log ?? raw.testLog ?? ''),
      isLocalCache: Boolean(raw.isLocalCache),
    };
  }

  function normalizeReview(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const reviewId = parseSafeId(raw.review_id ?? raw.id);
    if (reviewId === null) return null; // M02

    const submissionId = parseSafeId(raw.submission_id ?? raw.submission?.id);
    const questionId = parseSafeId(raw.question_id ?? raw.submission?.question_id);
    const studentName = String(raw.student_name || raw.username || raw.student_username || (raw.student_id ? `学生 #${raw.student_id}` : `提交 #${submissionId ?? reviewId}`));
    const questionTitle = String(raw.question_title || raw.title || (questionId ? `题目 #${questionId}` : '课程题目'));
    // H05：仅按显式发布状态
    const published = isExplicitlyPublished(raw);
    const finalScore = published ? parseFiniteNumber(raw.final_score) : null;

    return {
      reviewId,
      submissionId,
      questionId,
      questionTitle,
      taskLevel: String(raw.task_level || raw.taskLevel || 'basic').trim().toLowerCase() === 'challenge' ? 'challenge' : 'basic',
      usedAi: Boolean(raw.used_ai ?? raw.usedAi),
      studentId: parseSafeId(raw.student_id),
      studentName,
      classId: parseSafeId(raw.class_id),
      classIds: Array.isArray(raw.class_ids) ? raw.class_ids.map(String) : (raw.class_id != null ? [String(raw.class_id)] : []),
      isLatestForStudentQuestion: raw.is_latest_for_student_question !== false,
      submissionVersion: Number(raw.submission_version || 1),
      totalSubmissions: Number(raw.total_submissions_for_student_question || 1),
      studentQuestionPendingCount: Number(raw.student_question_pending_count || 1),
      evalSource: String(raw.eval_source ?? raw.evalSource ?? ''),
      code: String(raw.code_content ?? raw.code ?? raw.submission?.code_content ?? ''),
      createdAt: String(raw.created_at ?? raw.submitted_at ?? ''),
      status: published ? 'published' : 'pending',
      published,
      testScore: parseFiniteNumber(raw.test_score),
      testLog: String(raw.test_log ?? ''),
      aiTotalScore: parseFiniteNumber(raw.ai_suggested_score ?? raw.ai_total_score ?? raw.ai_score),
      aiFeedback: String(raw.ai_feedback ?? ''),
      aiLogicAnalysis: String(raw.ai_logic_analysis ?? ''),
      aiIssues: String(raw.ai_issues ?? ''),
      aiLineSuggestions: Array.isArray(raw.ai_line_suggestions ?? raw.aiLineSuggestions) ? (raw.ai_line_suggestions ?? raw.aiLineSuggestions) : [],
      warningMessage: String(raw.warning_message ?? ''),
      warningSummary: String(raw.warning_summary ?? raw.warningSummary ?? ''),
      riskFlags: Array.isArray(raw.risk_flags ?? raw.riskFlags) ? (raw.risk_flags ?? raw.riskFlags) : [],
      riskBadges: Array.isArray(raw.risk_badges ?? raw.riskBadges) ? (raw.risk_badges ?? raw.riskBadges) : [],
      appealStatus: String(raw.appeal_status ?? raw.appealStatus ?? ''),
      appealReason: String(raw.appeal_reason ?? raw.appealReason ?? ''),
      appealedAt: String(raw.appealed_at ?? raw.appealedAt ?? ''),
      criterionScores: Array.isArray(raw.criterion_scores) ? raw.criterion_scores : [],
      finalScore,
      teacherFeedback: String(raw.teacher_feedback ?? raw.feedback ?? ''),
      maxScore: parseFiniteNumber(raw.max_score),
    };
  }

  function normalizeResult(raw, submissionId) {
    if (!raw || typeof raw !== 'object') {
      return { submissionId, published: false, finalScore: null, teacherFeedback: '', testLog: '', pendingMessage: '等待教师复核' };
    }
    // H05：严禁因为 final_score=0 而误判为已发布
    const published = isExplicitlyPublished(raw);
    return {
      submissionId: parseSafeId(raw.submission_id ?? raw.id) ?? submissionId,
      status: published ? 'published' : String(raw.status || 'pending').toLowerCase(),
      published,
      finalScore: published ? parseFiniteNumber(raw.final_score) : null,
      teacherFeedback: published ? String(raw.teacher_feedback ?? raw.feedback ?? '') : '',
      testLog: String(raw.test_log ?? ''),
      aiLineSuggestions: Array.isArray(raw.ai_line_suggestions ?? raw.aiLineSuggestions) ? (raw.ai_line_suggestions ?? raw.aiLineSuggestions) : [],
      appealStatus: String(raw.appeal_status ?? raw.appealStatus ?? ''),
      appealReason: String(raw.appeal_reason ?? raw.appealReason ?? ''),
      appealedAt: String(raw.appealed_at ?? raw.appealedAt ?? ''),
      canAppeal: Boolean(raw.can_appeal ?? raw.canAppeal),
      pendingMessage: String(raw.message || '教师正在复核中，请稍后刷新查看最终成绩'),
    };
  }

  function mergeRemoteAndLocalSubmissions(remoteList, localList) {
    const localById = new Map(localList.map(s => [String(s.id), s]));
    return sortSubmissionsDesc(remoteList.map(r => {
      const loc = localById.get(String(r.id));
      if (!loc) return { ...r, isLocalCache: false };
      // M03：远端缺省空值不覆盖本机缓存的非空源码/AI参考，但发布状态和分数永远以远端为准
      return {
        ...r,
        code: r.hasCode ? r.code : (loc.code || ''),
        hasCode: r.hasCode || Boolean(loc.code),
        aiTotalScore: r.aiTotalScore !== null ? r.aiTotalScore : loc.aiTotalScore,
        aiFeedback: r.aiFeedback || loc.aiFeedback,
        aiLogicAnalysis: r.aiLogicAnalysis || loc.aiLogicAnalysis,
        aiIssues: r.aiIssues || loc.aiIssues,
        criterionScores: r.criterionScores.length ? r.criterionScores : loc.criterionScores,
        aiLineSuggestions: r.aiLineSuggestions?.length ? r.aiLineSuggestions : (loc.aiLineSuggestions || []),
        testScore: r.testScore !== null ? r.testScore : loc.testScore,
        questionTitle: r.questionTitle || loc.questionTitle,
        isLocalCache: false,
      };
    }));
  }

  function parseAiGeneratedPayload(raw) {
    let data = raw;
    if (typeof data === 'string') {
      const cleaned = data.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
      try { data = JSON.parse(cleaned); } catch { return { questionId: null, message: '', draft: null }; }
    }
    if (!data || typeof data !== 'object') return { questionId: null, message: '', draft: null };
    const questionId = parseSafeId(data.question_id ?? data.id ?? data.question?.id ?? data.generated_data?.id);
    const message = typeof data.message === 'string' ? data.message : '';
    const inner = data.generated_data || data.question || data.draft || (data.data && typeof data.data === 'object' ? data.data : data);
    if (!inner || typeof inner !== 'object') return { questionId, message, draft: null };
    const merged = { ...inner, id: questionId ?? parseSafeId(inner.id) ?? 1 };
    const norm = normalizeQuestion(merged);
    return {
      questionId,
      message,
      draft: norm ? { ...norm, id: questionId } : null,
    };
  }

  function classifyReviewTier(review, maxScore = 100) {
    const max = Number(maxScore) > 0 ? Number(maxScore) : 100;
    const t = review.testScore;
    const a = review.aiTotalScore;
    const diff = (t !== null && a !== null) ? Math.abs(t - a) : null;
    const flags = Array.isArray(review.riskFlags) ? review.riskFlags : [];
    const hasScript = flags.includes('script_suspected') || /(异常突增|异常暴涨|Computer Use|WebDriver|粘贴拦截|外部粘贴|脚本|机械均匀)/i.test(review.warningMessage || '');
    const hasSecurity = flags.includes('security_or_injection') || /(禁止导入|security_denied|越权|死循环|超时|注入|干预评分)/i.test(review.warningMessage || '');
    const hasAppeal = flags.includes('student_appeal') || review.appealStatus === 'pending';
    const hasJump = flags.includes('sudden_jump');
    const hasBigGap = flags.includes('score_gap') || (diff !== null && diff > Math.max(15, Math.round(max * 0.2)));
    const hasZeroCode = flags.includes('zero_with_code');
    const hasAudit = flags.includes('random_audit');

    if (hasScript) {
      return { tier: 'red', label: '🤖 疑似脚本/代写', reason: review.warningSummary || review.warningMessage || '检测到脚本/异常输入行为' };
    }
    if (hasSecurity) {
      return { tier: 'red', label: '🛡 安全/注入红线', reason: review.warningSummary || review.warningMessage || '触发安全或注入红线' };
    }
    if (hasAppeal) {
      return { tier: 'red', label: '📣 学生复议', reason: review.appealReason || '学生发起成绩异议复议' };
    }
    if (hasJump) {
      return { tier: 'red', label: '⚡ 异常跳变', reason: review.warningSummary || '短时间内分数由低骤升至高分' };
    }
    if (hasBigGap || review.warningMessage || (t === 0 && a !== null && a > 0)) {
      return { tier: 'red', label: '⚖ 分差/风险争议', reason: review.warningSummary || review.warningMessage || (t === 0 ? '沙箱测试 0 分且存在评分争议' : 'AI 分与沙箱分偏差较大') };
    }
    if (hasZeroCode || t === 0 || a === 0) {
      return { tier: 'yellow', label: '❓ 非空0分核对', reason: '沙箱测试为 0 分，建议快速确认是否需给步骤分' };
    }
    if (hasAudit) {
      return { tier: 'yellow', label: '🎲 5%随机抽检', reason: '绿灯池 5% 随机质量抽检' };
    }
    // 三级分流减负：无任何异常信号且沙箱与 AI 初评分差 <= max(10, 12% 满分) -> 全部归入免审绿灯池
    if (t !== null && a !== null && diff <= Math.max(10, Math.round(max * 0.12))) {
      return { tier: 'green', label: '高置信一致', reason: '沙箱与 AI 初评高度一致且无作弊/安全异常，可一键批量采纳' };
    }
    return { tier: 'yellow', label: '常规核对', reason: '沙箱与 AI 初评存在一定偏差，建议快速核对' };
  }

  /* ---------- 实时代码异常突增检测（单次 >=30 字符 / >=3 行，或 2 秒内 >=60 字符） ---------- */
  function detectCodeBurst(prevCode, nextCode, recentEvents = [], nowMs = Date.now()) {
    const prev = String(prevCode || '');
    const next = String(nextCode || '');
    const deltaChars = next.length - prev.length;
    const prevLines = prev ? prev.split('\n').length : 0;
    const nextLines = next ? next.split('\n').length : 0;
    const deltaLines = nextLines - prevLines;
    const windowEvents = (Array.isArray(recentEvents) ? recentEvents : []).filter(e => e && (nowMs - e.t) <= 2000);
    if (deltaChars > 0) {
      windowEvents.push({ t: nowMs, d: deltaChars });
    }
    const windowChars = windowEvents.reduce((sum, e) => sum + e.d, 0);

    let triggered = false;
    let reason = '';
    if (deltaChars >= 30) {
      triggered = true;
      reason = `单次瞬时突增 +${deltaChars} 字符`;
    } else if (deltaLines >= 3) {
      triggered = true;
      reason = `单次瞬时新增 +${deltaLines} 行代码`;
    } else if (windowChars >= 60) {
      triggered = true;
      reason = `2 秒内累计异常暴涨 +${windowChars} 字符`;
    }
    return { triggered, reason, deltaChars, deltaLines, windowChars, windowEvents };
  }

  function buildClassesKey(origin) {
    return `${STORAGE_KEYS.classesPrefix}::${origin}`;
  }
  function readLocalClasses(origin) {
    const raw = readLocal(buildClassesKey(origin), '');
    if (!raw) return [];
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }
  function writeLocalClasses(origin, list) {
    return writeLocal(buildClassesKey(origin), JSON.stringify(list));
  }

  /* ---------- API 客户端 ---------- */
  const PlatformApi = {
    DEFAULT_BASE_URL,
    ALLOW_CUSTOM_API_BASE,
    STORAGE_KEYS,
    validateBaseUrl,
    parseSafeId,
    parseFiniteNumber,
    sortSubmissionsDesc,
    clearLocalUserCache,
    classifyReviewTier,
    detectCodeBurst,

    getBaseUrl() {
      const saved = ALLOW_CUSTOM_API_BASE ? readLocal(STORAGE_KEYS.baseUrl, DEFAULT_BASE_URL) : DEFAULT_BASE_URL;
      const check = validateBaseUrl(saved);
      return check.valid ? check.url : DEFAULT_BASE_URL;
    },
    getOrigin(url = this.getBaseUrl()) {
      const check = validateBaseUrl(url);
      return check.valid ? check.origin : new URL(DEFAULT_BASE_URL).origin;
    },
    setBaseUrl(url) {
      const check = validateBaseUrl(url);
      if (!check.valid) throw new Error(check.error);
      const prevOrigin = this.getSessionOrigin();
      if (prevOrigin && prevOrigin !== check.origin) {
        this.clearAuth(); // H01：切换服务地址强制清原会话，禁止跨地址携带 Token
      }
      if (ALLOW_CUSTOM_API_BASE) writeLocal(STORAGE_KEYS.baseUrl, check.url);
      return check;
    },

    getToken() {
      return readSession(STORAGE_KEYS.token, '');
    },
    getSessionOrigin() {
      return readSession(STORAGE_KEYS.sessionOrigin, '');
    },
    getSavedUser() {
      const raw = readSession(STORAGE_KEYS.user, '');
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },
    setSavedUser(user) {
      writeSession(STORAGE_KEYS.user, user ? JSON.stringify(user) : '');
    },

    broadcastAuthEvent(type, meta = {}) {
      writeLocal(STORAGE_KEYS.authEvent, JSON.stringify({
        type,
        origin: meta.origin || '',
        userId: meta.userId || null,
        ts: Date.now(),
        nonce: Math.random().toString(36).slice(2, 8),
      }));
    },

    clearAuth({ broadcast = false } = {}) {
      writeSession(STORAGE_KEYS.token, '');
      writeSession(STORAGE_KEYS.user, '');
      writeSession(STORAGE_KEYS.sessionOrigin, '');
      if (broadcast) this.broadcastAuthEvent('logout');
    },

    commitSession(token, user, baseUrl) {
      const check = this.setBaseUrl(baseUrl || this.getBaseUrl());
      writeSession(STORAGE_KEYS.token, token);
      writeSession(STORAGE_KEYS.user, JSON.stringify(user));
      writeSession(STORAGE_KEYS.sessionOrigin, check.origin);
      this.broadcastAuthEvent('login', { origin: check.origin, userId: user?.id });
    },

    makeIdempotencyKey(prefix = 'op') {
      return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    },

    async request(path, {
      method = 'GET',
      json,
      form,
      formData,
      auth = true,
      timeoutMs = 25000,
      signal,
      idempotencyKey,
      token = this.getToken(),
      baseUrl = this.getBaseUrl(),
    } = {}) {
      const check = validateBaseUrl(baseUrl);
      if (!check.valid) throw new Error(check.error);

      const url = `${check.url}${path}`;
      const headers = { Accept: 'application/json' };
      let body;

      if (auth) {
        if (!token) {
          const err = new Error('尚未登录，请先登录账号');
          err.status = 401;
          throw err;
        }
        // H01 / H03：校验当前 Token 绑定的 origin 与目标请求一致
        const boundOrigin = this.getSessionOrigin();
        if (boundOrigin && boundOrigin !== check.origin && token === this.getToken()) {
          const err = new Error('当前会话与目标后端地址不匹配，请重新登录');
          err.status = 401;
          throw err;
        }
        headers.Authorization = `Bearer ${token}`;
      }

      if (idempotencyKey) {
        headers['X-Idempotency-Key'] = String(idempotencyKey);
      }

      if (formData instanceof FormData) {
        body = formData;
      } else if (form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(form).toString();
      } else if (json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          const abortErr = new Error('请求已取消');
          abortErr.name = 'AbortError';
          abortErr.abortedByCaller = true;
          throw abortErr;
        }
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      let res;
      let payload = null;
      try {
        res = await fetch(url, { method, headers, body, signal: controller.signal });
        const text = await res.text();
        if (text) {
          try { payload = JSON.parse(text); } catch { payload = text; }
        }
      } catch (e) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        if (e.name === 'AbortError') {
          if (timedOut) {
            const isWrite = method !== 'GET' && method !== 'HEAD';
            const err = new Error(isWrite
              ? `写入请求超时（${check.origin}），后端可能已处理该操作，请先刷新确认后再决定是否重试`
              : `请求超时（${check.origin}），请确认网络连接正常`);
            err.isTimeout = true;
            throw err;
          }
          const abortErr = new Error('请求已取消');
          abortErr.name = 'AbortError';
          abortErr.abortedByCaller = true;
          throw abortErr;
        }
        throw new Error(`无法连接后端服务（${check.origin}），请检查网络或服务状态`);
      }
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);

      if (!res.ok) {
        const err = new Error(extractErrorMessage(payload, res.status));
        err.status = res.status;
        err.payload = payload;
        throw err;
      }
      return payload;
    },

    /* ==================== 认证与用户 ==================== */
    async login(username, password, baseUrl = this.getBaseUrl()) {
      const check = validateBaseUrl(baseUrl);
      if (!check.valid) throw new Error(check.error);

      const data = await this.request('/api/auth/login', {
        method: 'POST',
        form: { username: username.trim(), password },
        auth: false,
        baseUrl: check.url,
      });
      const token = data?.access_token || data?.token;
      if (!token || typeof token !== 'string') throw new Error('登录响应中未返回合法的 access_token');
      const user = await this.getMe({ token, baseUrl: check.url });
      if (!user.id) throw new Error('用户信息响应缺少合法的用户 ID');
      return { token, user, baseUrl: check.url, origin: check.origin };
    },

    // H03：先同步撤销本地会话，再异步通知后端登出
    logout() {
      const oldToken = this.getToken();
      const oldBaseUrl = this.getBaseUrl();
      this.clearAuth({ broadcast: true });
      if (oldToken) {
        this.request('/api/auth/logout', {
          method: 'POST',
          token: oldToken,
          baseUrl: oldBaseUrl,
          timeoutMs: 5000,
        }).catch(() => { /* ignore network errors during async server logout */ });
      }
    },

    async getMe(options) {
      const data = await this.request('/api/users/me', options);
      return {
        id: parseSafeId(data?.id),
        username: String(data?.username || ''),
        role: String(data?.role || 'student').toLowerCase(),
      };
    },

    async getUsers(options = {}) {
      const data = await this.request('/api/users', { method: 'GET', ...options });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const u of rawList) {
        const id = parseSafeId(u?.id);
        if (id === null) { invalidCount++; continue; }
        items.push({
          id,
          username: String(u.username || ''),
          role: String(u.role || 'student').toLowerCase(),
        });
      }
      return { items, invalidCount };
    },

    async createUser({ username, password, role, idempotencyKey }) {
      const data = await this.request('/api/users', {
        method: 'POST',
        json: { username: username.trim(), password, role },
        idempotencyKey: idempotencyKey || this.makeIdempotencyKey('user'),
      });
      return {
        id: parseSafeId(data?.id),
        username: String(data?.username || username.trim()),
        role: String(data?.role || role).toLowerCase(),
      };
    },

    /* ==================== 知识库与教学资料 ==================== */
    async getKnowledgeBases(options = {}) {
      const data = await this.request('/api/knowledge/bases/', { method: 'GET', ...options });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const kb of rawList) {
        const id = parseSafeId(kb?.id ?? kb?.kb_id);
        if (id === null) { invalidCount++; continue; }
        items.push({
          id,
          name: String(kb.name || `知识库 #${id}`),
          description: String(kb.description || ''),
          creatorId: parseSafeId(kb.creator_id),
          createdAt: String(kb.created_at || ''),
        });
      }
      return { items, invalidCount };
    },

    async createKnowledgeBase({ name, description = '', idempotencyKey }) {
      return this.request('/api/knowledge/bases/', {
        method: 'POST',
        json: { name: name.trim(), description: description.trim() || null },
        idempotencyKey: idempotencyKey || this.makeIdempotencyKey('kb'),
      });
    },

    async getDocuments(kbId, options = {}) {
      const data = await this.request(`/api/documents/kb/${encodeURIComponent(kbId)}`, { method: 'GET', ...options });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const doc of rawList) {
        const id = parseSafeId(doc?.id);
        if (id === null) { invalidCount++; continue; }
        items.push({
          id,
          kbId: parseSafeId(doc.kb_id) ?? parseSafeId(kbId),
          name: String(doc.filename || doc.name || `资料 #${id}`),
          filetype: String(doc.filetype || ''),
          status: String(doc.status || ''),
          uploaderId: parseSafeId(doc.uploader_id),
          createdAt: String(doc.created_at || ''),
        });
      }
      return { items, invalidCount };
    },

    async uploadDocument(kbId, file, options = {}) {
      const { duplicateAction = '', ...reqOpts } = options || {};
      const fd = new FormData();
      fd.append('kb_id', String(kbId));
      fd.append('file', file);
      if (duplicateAction) fd.append('duplicate_action', String(duplicateAction));
      return this.request('/api/documents/upload', {
        method: 'POST',
        formData: fd,
        timeoutMs: 60000,
        ...reqOpts,
      });
    },

    async deleteDocument(documentId) {
      return this.request(`/api/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' });
    },

    async knowledgeChat(kbId, query, options = {}) {
      const {
        questionId = null,
        codeContent = null,
        clientRun = null,
        history = null,
        autoRun = true,
        ...reqOptions
      } = options || {};
      const payload = { kb_id: Number(kbId), query };
      if (questionId !== null && questionId !== undefined && questionId !== '') {
        payload.question_id = Number(questionId);
      }
      if (typeof codeContent === 'string') {
        payload.code_content = codeContent;
      }
      if (clientRun && typeof clientRun === 'object') {
        payload.client_run = clientRun;
      }
      if (Array.isArray(history) && history.length) {
        payload.history = history;
      }
      if (questionId !== null && questionId !== undefined && questionId !== '') {
        payload.auto_run = Boolean(autoRun);
      }
      const data = await this.request('/api/knowledge/chat', {
        method: 'POST',
        json: payload,
        timeoutMs: 45000,
        ...reqOptions,
      });
      return {
        answer: String(data?.answer ?? (typeof data === 'string' ? data : JSON.stringify(data))),
        sources: Array.isArray(data?.sources) ? data.sources : [],
        runSummary: data?.run_summary && typeof data.run_summary === 'object' ? data.run_summary : null,
      };
    },

    /* ==================== 题目 / 任务管理 ==================== */
    async getQuestions(options = {}) {
      const data = await this.request('/api/questions/', { method: 'GET', ...options });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const q of rawList) {
        const norm = normalizeQuestion(q);
        if (!norm) { invalidCount++; continue; }
        items.push(norm);
      }
      return { items, invalidCount };
    },

    async getQuestionDetail(questionId, options = {}) {
      const data = await this.request(`/api/questions/${encodeURIComponent(questionId)}`, { method: 'GET', ...options });
      const norm = normalizeQuestion(data);
      if (!norm) throw new Error('题目详情响应缺少合法题目 ID');
      return norm;
    },

    async createQuestion(payload, { idempotencyKey } = {}) {
      const data = await this.request('/api/questions/', {
        method: 'POST',
        json: payload,
        idempotencyKey: idempotencyKey || this.makeIdempotencyKey('q_create'),
      });
      const norm = normalizeQuestion(data);
      if (!norm) throw new Error('创建题目成功但响应缺少合法题目 ID，请刷新任务列表确认');
      return norm;
    },

    async updateQuestion(questionId, payload) {
      const data = await this.request(`/api/questions/${encodeURIComponent(questionId)}`, {
        method: 'PUT',
        json: payload,
      });
      return normalizeQuestion(data);
    },

    async deleteQuestion(questionId) {
      return this.request(`/api/questions/${encodeURIComponent(questionId)}`, { method: 'DELETE' });
    },

    async publishQuestion(questionId) {
      return this.request(`/api/questions/${encodeURIComponent(questionId)}/publish`, { method: 'POST' });
    },

    async closeQuestion(questionId) {
      return this.request(`/api/questions/${encodeURIComponent(questionId)}/close`, { method: 'POST' });
    },

    async aiGenerateQuestion({ kbId, topic, entryPoint = '' }, options = {}) {
      const payload = { kb_id: Number(kbId), topic: topic.trim() };
      if (entryPoint && entryPoint.trim()) payload.entry_point = entryPoint.trim();
      const raw = await this.request('/api/questions/ai-generate', {
        method: 'POST',
        json: payload,
        timeoutMs: 90000,
        ...options,
      });
      const parsed = parseAiGeneratedPayload(raw);
      if (!parsed.draft) {
        throw new Error('后端返回了结果，但未包含可解析的题目结构');
      }
      return parsed;
    },

    /* ==================== 班级管理（优先后端 /api/classes，404 自动回退本机配置） ==================== */
    async getClasses(options = {}) {
      const origin = this.getOrigin();
      try {
        const data = await this.request('/api/classes/', { method: 'GET', ...options });
        const rawList = extractListStrict(data);
        const items = rawList.map(c => ({
          id: parseSafeId(c.id),
          name: String(c.name || ''),
          term: String(c.term || ''),
          teacherId: parseSafeId(c.teacher_id),
          teacherName: String(c.teacher_name || ''),
          inviteCode: String(c.invite_code || ''),
          inviteEnabled: c.invite_enabled !== false,
          studentIds: Array.isArray(c.student_ids) ? c.student_ids.map(parseSafeId).filter(Boolean) : [],
          createdAt: String(c.created_at || ''),
        })).filter(c => c.id !== null);
        return { items, source: 'server', invalidCount: 0 };
      } catch (e) {
        if (e.status === 404 || e.status === 405) {
          return {
            items: readLocalClasses(origin),
            source: 'local_config',
            fallbackReason: '后端尚未提供 /api/classes 接口，当前班级分组保存在本机浏览器配置中（映射真实后端账号）',
            invalidCount: 0,
          };
        }
        throw e;
      }
    },

    async saveClass(clsData) {
      const origin = this.getOrigin();
      const body = {
        name: String(clsData.name || '').trim(),
        term: String(clsData.term || '').trim(),
        teacher_id: parseSafeId(clsData.teacherId),
        student_ids: Array.isArray(clsData.studentIds) ? clsData.studentIds.map(parseSafeId).filter(Boolean) : [],
      };
      try {
        if (clsData.id) {
          return await this.request(`/api/classes/${encodeURIComponent(clsData.id)}`, { method: 'PUT', json: body });
        }
        return await this.request('/api/classes/', { method: 'POST', json: body });
      } catch (e) {
        if (e.status === 404 || e.status === 405) {
          const list = readLocalClasses(origin);
          if (clsData.id) {
            const idx = list.findIndex(item => String(item.id) === String(clsData.id));
            if (idx >= 0) {
              list[idx] = { ...list[idx], name: body.name, term: body.term, teacherId: body.teacher_id, teacherName: clsData.teacherName || '', studentIds: body.student_ids };
              writeLocalClasses(origin, list);
              return list[idx];
            }
          }
          const created = {
            id: Date.now(),
            name: body.name,
            term: body.term,
            teacherId: body.teacher_id,
            teacherName: clsData.teacherName || '',
            studentIds: body.student_ids,
            createdAt: new Date().toISOString(),
          };
          list.unshift(created);
          writeLocalClasses(origin, list);
          return created;
        }
        throw e;
      }
    },

    async deleteClass(classId) {
      const origin = this.getOrigin();
      try {
        return await this.request(`/api/classes/${encodeURIComponent(classId)}`, { method: 'DELETE' });
      } catch (e) {
        if (e.status === 404 || e.status === 405) {
          const list = readLocalClasses(origin).filter(item => String(item.id) !== String(classId));
          writeLocalClasses(origin, list);
          return { deleted: true };
        }
        throw e;
      }
    },

    /* ==================== 学生提交与成绩查询 ==================== */
    async previewRunSample(questionId, codeContent, options = {}) {
      return this.request(`/api/questions/${encodeURIComponent(questionId)}/preview-run`, {
        method: 'POST',
        json: { code_content: codeContent },
        timeoutMs: 20000,
        ...options,
      });
    },

    async issueAttemptToken(questionId, options = {}) {
      return this.request(`/api/questions/${encodeURIComponent(questionId)}/attempt-token`, {
        method: 'POST',
        ...options,
      });
    },

    async submitCode(questionId, codeContent, questionTitle = '', { usedAi = false, attemptToken = null, behaviorMetrics = null, idempotencyKey, signal } = {}) {
      // H04：发起前快照会话身份与 origin，防止切号期间串写
      const reqOrigin = this.getOrigin();
      const reqUser = this.getSavedUser();
      const reqToken = this.getToken();

      const payload = {
        question_id: Number(questionId),
        code_content: codeContent, // M07：保留原始代码文本，不 trim
        used_ai: Boolean(usedAi),
      };
      if (attemptToken) payload.attempt_token = String(attemptToken);
      if (behaviorMetrics && typeof behaviorMetrics === 'object') payload.behavior_metrics = behaviorMetrics;

      const data = await this.request('/api/questions/submit', {
        method: 'POST',
        json: payload,
        timeoutMs: 90000,
        idempotencyKey: idempotencyKey || this.makeIdempotencyKey(`sub_${questionId}`),
        signal,
      });

      const subId = parseSafeId(data?.submission_id ?? data?.id);
      if (subId === null) {
        // M02：缺失真实 submission_id 时不伪造 ID，返回状态待确认
        return {
          submissionId: null,
          unconfirmed: true,
          record: null,
          message: '后端未返回合法提交编号，提交状态待确认，请刷新提交历史核对。',
        };
      }

      const record = normalizeSubmission({
        submission_id: subId,
        question_id: Number(questionId),
        question_title: questionTitle || `题目 #${questionId}`,
        used_ai: Boolean(usedAi),
        code_content: codeContent,
        created_at: new Date().toISOString(),
        status: 'pending',
        test_score: data?.test_score ?? null,
        ai_suggested_score: data?.ai_suggested_score ?? data?.ai_total_score ?? null,
        criterion_scores: data?.criterion_scores ?? [],
        ai_logic_analysis: data?.ai_logic_analysis ?? '',
        ai_issues: data?.ai_issues ?? '',
        ai_feedback: data?.ai_feedback ?? '',
        isLocalCache: true,
      });

      // 仅当会话未切换且 origin 一致时才写入本机缓存
      const nowUser = this.getSavedUser();
      if (record && reqUser?.id && nowUser?.id === reqUser.id && this.getToken() === reqToken && this.getOrigin() === reqOrigin) {
        saveLocalSubmission(reqOrigin, reqUser.id, record);
      }

      return {
        submissionId: subId,
        unconfirmed: false,
        record,
        message: String(data?.ai_feedback || '代码已提交，后端已完成沙箱评测并生成 AI 初评草稿'),
      };
    },

    async getMySubmissions(options = {}) {
      const origin = this.getOrigin();
      const user = this.getSavedUser();
      const localList = sortSubmissionsDesc(
        readLocalSubmissions(origin, user?.id).map(normalizeSubmission).filter(Boolean)
      );

      try {
        const data = await this.request('/api/questions/my-submissions', { method: 'GET', ...options });
        const rawList = extractListStrict(data);
        let invalidCount = 0;
        const remoteList = [];
        for (const s of rawList) {
          const norm = normalizeSubmission(s);
          if (!norm) { invalidCount++; continue; }
          remoteList.push(norm);
        }
        return {
          items: mergeRemoteAndLocalSubmissions(remoteList, localList),
          source: 'server',
          invalidCount,
        };
      } catch (e) {
        // 仅针对已知后端路由顺序 bug（422/404）显式标注回退本机缓存，不再静默伪装成远端正常
        if (e.status === 422 || e.status === 404) {
          return {
            items: localList,
            source: 'local_fallback',
            fallbackReason: `后端提交历史接口暂不可用（HTTP ${e.status}），当前仅显示本机缓存记录`,
            invalidCount: 0,
          };
        }
        throw e;
      }
    },

    async getSubmissionResult(submissionId, options = {}) {
      let data;
      try {
        data = await this.request(`/api/questions/submissions/submission_id/result?submission_id=${encodeURIComponent(submissionId)}`, {
          method: 'GET',
          ...options,
        });
      } catch (e) {
        if (e.status === 404 || e.status === 422) {
          data = await this.request(`/api/questions/submissions/${encodeURIComponent(submissionId)}/result`, {
            method: 'GET',
            ...options,
          });
        } else {
          throw e;
        }
      }
      return normalizeResult(data, submissionId);
    },

    async updateClassInviteCode(classId, { refresh = false, enabled } = {}) {
      const payload = { refresh: Boolean(refresh) };
      if (enabled !== undefined) payload.enabled = Boolean(enabled);
      return this.request(`/api/classes/${encodeURIComponent(classId)}/invite-code`, {
        method: 'POST',
        json: payload,
      });
    },

    async getClassInviteInfo(inviteCode, baseUrl = this.getBaseUrl()) {
      const check = validateBaseUrl(baseUrl);
      if (!check.valid) throw new Error(check.error);
      return this.request(`/api/classes/invite/${encodeURIComponent(String(inviteCode || '').trim().toUpperCase())}`, {
        method: 'GET',
        auth: false,
        baseUrl: check.url,
      });
    },

    async joinClassByCode(inviteCode) {
      return this.request('/api/classes/join', {
        method: 'POST',
        json: { invite_code: String(inviteCode || '').trim().toUpperCase() },
      });
    },

    async registerAndJoinClass({ username, password, inviteCode }, baseUrl = this.getBaseUrl()) {
      const check = validateBaseUrl(baseUrl);
      if (!check.valid) throw new Error(check.error);
      const data = await this.request('/api/auth/register-join', {
        method: 'POST',
        json: {
          username: String(username || '').trim(),
          password: String(password || ''),
          invite_code: String(inviteCode || '').trim().toUpperCase(),
        },
        auth: false,
        baseUrl: check.url,
      });
      const token = data?.access_token;
      if (!token) throw new Error('注册入班响应缺少访问令牌');
      const user = data?.user && parseSafeId(data.user.id)
        ? { id: parseSafeId(data.user.id), username: String(data.user.username || username.trim()), role: String(data.user.role || 'student') }
        : await this.getMe({ token, baseUrl: check.url });
      return { token, user, classInfo: data?.class_info || null, baseUrl: check.url, origin: check.origin };
    },

    async downloadRosterTemplate() {
      const check = validateBaseUrl(this.getBaseUrl());
      if (!check.valid) throw new Error(check.error);
      const token = this.getToken();
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${check.url}/api/admin/roster-template`, { method: 'GET', headers });
      if (!res.ok) throw new Error(`下载模板失败（HTTP ${res.status}）`);
      return res.blob();
    },

    async previewRosterImport(file) {
      const fd = new FormData();
      fd.append('file', file);
      return this.request('/api/admin/roster-import/preview', {
        method: 'POST',
        body: fd,
        timeoutMs: 30000,
      });
    },

    async commitRosterImport(file) {
      const fd = new FormData();
      fd.append('file', file);
      return this.request('/api/admin/roster-import/commit', {
        method: 'POST',
        body: fd,
        timeoutMs: 60000,
      });
    },

    async appealSubmission(submissionId, reason) {
      return this.request(`/api/questions/submissions/${encodeURIComponent(submissionId)}/appeal`, {
        method: 'POST',
        json: { reason: String(reason || '').trim() },
      });
    },

    /* ==================== 教师 / 管理员复核与提交监控 ==================== */
    filterPendingReviews(reviews, { tierFilter = 'all', classFilter = 'all', search = '', getClassIds = null, resolveMaxScore = null } = {}) {
      const term = String(search || '').trim().toLowerCase();
      return (reviews || []).filter(r => {
        const tierInfo = r.tierInfo || this.classifyReviewTier(r, resolveMaxScore ? resolveMaxScore(r) : (r.maxScore ?? 100));
        const matchTier = tierFilter === 'all' || tierInfo.tier === tierFilter;
        const cids = getClassIds ? getClassIds(r) : (r.classIds || (r.classId != null ? [String(r.classId)] : []));
        const matchClass = classFilter === 'all' || cids.map(String).includes(String(classFilter));
        const matchText = !term || `${r.studentName} ${r.questionTitle} ${r.reviewId} ${r.submissionId}`.toLowerCase().includes(term);
        return matchTier && matchClass && matchText;
      });
    },

    selectGreenReviewIds(visibleReviews, resolveMaxScore = null) {
      const ids = [];
      for (const r of (visibleReviews || [])) {
        if (r.isLatestForStudentQuestion === false) continue;
        const tierInfo = r.tierInfo || this.classifyReviewTier(r, resolveMaxScore ? resolveMaxScore(r) : (r.maxScore ?? 100));
        if (tierInfo.tier === 'green') ids.push(String(r.reviewId));
      }
      return ids;
    },

    async getPendingReviews(options = {}) {
      const { latestOnly = true, classId = null, questionId = null, ...reqOpts } = options || {};
      const qs = new URLSearchParams();
      if (latestOnly) qs.set('latest_only', 'true');
      if (classId !== null && classId !== undefined && classId !== 'all') qs.set('class_id', String(classId));
      if (questionId !== null && questionId !== undefined && questionId !== 'all') qs.set('question_id', String(questionId));
      const queryStr = qs.toString() ? `?${qs.toString()}` : '';
      const data = await this.request(`/api/questions/reviews/pending${queryStr}`, { method: 'GET', ...reqOpts });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const r of rawList) {
        const norm = normalizeReview(r);
        if (!norm) { invalidCount++; continue; }
        items.push(norm);
      }
      return { items, invalidCount };
    },

    async getReviewDetail(reviewId, options = {}) {
      const data = await this.request(`/api/questions/reviews/${encodeURIComponent(reviewId)}`, { method: 'GET', ...options });
      const norm = normalizeReview(data);
      if (!norm) throw new Error('复核详情响应缺少合法复核 ID');
      return norm;
    },

    async publishReview(reviewId, { finalScore, teacherFeedback, expectedClassId, expectedQuestionId, expectedSubmissionId, allowOverwrite, idempotencyKey }) {
      const payload = {
        final_score: Number(finalScore),
        teacher_feedback: String(teacherFeedback || '').trim(),
      };
      if (expectedClassId !== undefined && expectedClassId !== null && expectedClassId !== 'all') payload.expected_class_id = Number(expectedClassId);
      if (expectedQuestionId !== undefined && expectedQuestionId !== null && expectedQuestionId !== 'all') payload.expected_question_id = Number(expectedQuestionId);
      if (expectedSubmissionId !== undefined && expectedSubmissionId !== null) payload.expected_submission_id = Number(expectedSubmissionId);
      if (allowOverwrite) payload.allow_overwrite = true;
      return this.request(`/api/questions/reviews/${encodeURIComponent(reviewId)}/publish`, {
        method: 'POST',
        json: payload,
        idempotencyKey: idempotencyKey || this.makeIdempotencyKey(`rev_${reviewId}`),
      });
    },

    async batchPublishReviews(items, { expectedClassId = null, expectedQuestionId = null, allowOverwrite = false } = {}) {
      const payload = {
        items: (items || []).map(it => {
          const row = {
            review_id: Number(it.reviewId),
            final_score: Number(it.finalScore),
            teacher_feedback: String(it.teacherFeedback || '').trim(),
          };
          if (it.expectedSubmissionId !== undefined && it.expectedSubmissionId !== null) {
            row.expected_submission_id = Number(it.expectedSubmissionId);
          }
          if (it.expectedQuestionId !== undefined && it.expectedQuestionId !== null) {
            row.expected_question_id = Number(it.expectedQuestionId);
          }
          return row;
        }),
        allow_overwrite: Boolean(allowOverwrite),
      };
      if (expectedClassId !== null && expectedClassId !== undefined && expectedClassId !== 'all') {
        payload.expected_class_id = Number(expectedClassId);
      }
      if (expectedQuestionId !== null && expectedQuestionId !== undefined && expectedQuestionId !== 'all') {
        payload.expected_question_id = Number(expectedQuestionId);
      }
      return this.request('/api/questions/reviews/batch-publish', {
        method: 'POST',
        json: payload,
      });
    },

    async getQuestionSubmissions(questionId, options = {}) {
      const data = await this.request(`/api/questions/${encodeURIComponent(questionId)}/submissions`, { method: 'GET', ...options });
      const rawList = extractListStrict(data);
      let invalidCount = 0;
      const items = [];
      for (const s of rawList) {
        const norm = normalizeSubmission(s);
        if (!norm) { invalidCount++; continue; }
        items.push(norm);
      }
      return { items: sortSubmissionsDesc(items), invalidCount };
    },

    /* ==================== 双视角 AI 学情评价与班级画像 ==================== */
    async getStudentEvaluation({ refreshAi = false, signal } = {}) {
      const q = refreshAi ? '?refresh_ai=true' : '';
      return this.request(`/api/analytics/student-evaluation${q}`, { method: 'GET', signal });
    },

    async getClassPortrait({ classId = null, refreshAi = false, signal } = {}) {
      const qs = new URLSearchParams();
      if (classId !== null && classId !== '' && classId !== undefined) {
        qs.set('class_id', String(classId));
      }
      if (refreshAi) qs.set('refresh_ai', 'true');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return this.request(`/api/analytics/class-portrait${suffix}`, { method: 'GET', signal });
    },
  };

  global.PlatformApi = PlatformApi;
})(typeof window !== 'undefined' ? window : globalThis);
