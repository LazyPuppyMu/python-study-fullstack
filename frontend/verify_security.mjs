import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const DIR = path.resolve('.');

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function loadApiSandbox(fetchImpl) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const sandbox = {
    URL,
    URLSearchParams,
    AbortController,
    FormData,
    setTimeout,
    clearTimeout,
    localStorage,
    sessionStorage,
    fetch: fetchImpl,
    location: { protocol: 'http:', origin: 'http://localhost:8080' },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(DIR, 'api.js'), 'utf8'), sandbox);
  return { api: sandbox.PlatformApi, localStorage, sessionStorage };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`[PASS] ${name}`);
  passed++;
}

// H01
await test('H01: URL validation, HTTP warning, and cross-origin token block', async () => {
  const { api } = loadApiSandbox(async () => ({ ok: true, text: async () => '[]' }));
  assert.equal(api.validateBaseUrl('http://192.0.2.1:8000').isInsecureHttp, true);
  assert.equal(api.validateBaseUrl('https://edu.example.edu.cn').isInsecureHttp, false);
  assert.equal(api.validateBaseUrl('javascript:alert(1)').valid, false);
  assert.equal(api.validateBaseUrl('https://user:pass@evil.com').valid, false);

  api.commitSession('tok-a', { id: 10, username: 'stu1', role: 'student' }, 'https://a.example.com');
  assert.equal(api.getToken(), 'tok-a');
  api.setBaseUrl('https://b.example.com');
  assert.equal(api.getToken(), '', 'Switching origin must clear previous session token');
});

// H02
await test('H02: Strict ID/number parsing, safe DOM paintSteps, and CSP meta', async () => {
  const { api } = loadApiSandbox(async () => ({ ok: true, text: async () => '{}' }));
  assert.equal(api.parseSafeId('<img src=x onerror=1>'), null);
  assert.equal(api.parseFiniteNumber('<b>99</b>'), null);
  assert.equal(api.parseFiniteNumber(0), 0);

  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(appJs, /function paintStepsSafe/);
  assert.doesNotMatch(appJs, /paintSteps\(/);
});

// H03
await test('H03: Synchronous logout clears session & broadcasts event; CSS hides modals when unauthenticated', async () => {
  let logoutCalled = false;
  const { api, localStorage } = loadApiSandbox(async (url) => {
    if (url.includes('/api/auth/logout')) logoutCalled = true;
    return { ok: true, text: async () => '{}' };
  });
  api.commitSession('tok-1', { id: 2, username: 't1', role: 'teacher' }, 'https://a.example.com');
  api.logout();
  assert.equal(api.getToken(), '', 'Token must be cleared synchronously on logout');
  const evt = JSON.parse(localStorage.getItem(api.STORAGE_KEYS.authEvent));
  assert.equal(evt.type, 'logout');
  assert.equal(logoutCalled, true);

  const css = fs.readFileSync(path.join(DIR, 'styles.css'), 'utf8');
  assert.match(css, /body\.unauthenticated\s+\.modal-backdrop\s*\{\s*display:\s*none\s*!important;/);
});

// H04
await test('H04: Submission cache partitioned by origin + userId (no cross-backend leakage)', async () => {
  const { api } = loadApiSandbox(async (url) => {
    if (url.includes('/api/questions/submit')) {
      return { ok: true, text: async () => JSON.stringify({ submission_id: 77, test_score: 80 }) };
    }
    if (url.includes('/api/questions/my-submissions')) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ detail: 'not found' }) };
    }
    return { ok: true, text: async () => '[]' };
  });

  // Backend A, user id 5, username student01
  api.commitSession('tok-a', { id: 5, username: 'student01', role: 'student' }, 'https://backend-a.local');
  await api.submitCode(1, 'print("secret from A")', 'Q1');
  const resA = await api.getMySubmissions();
  assert.equal(resA.source, 'local_fallback');
  assert.equal(resA.items.length, 1);
  assert.equal(resA.items[0].code, 'print("secret from A")');

  // Backend B, same user id 5 & same username student01
  api.commitSession('tok-b', { id: 5, username: 'student01', role: 'student' }, 'https://backend-b.local');
  const resB = await api.getMySubmissions();
  assert.equal(resB.items.length, 0, 'Backend B must not read Backend A cached code');
});

// H05
await test('H05: Pending submission with final_score=0 is NOT treated as published', async () => {
  const { api } = loadApiSandbox(async (url) => {
    if (url.includes('/result')) {
      return {
        ok: true,
        text: async () => JSON.stringify({ submission_id: 9, status: 'pending', final_score: 0, teacher_feedback: 'draft' }),
      };
    }
    return { ok: true, text: async () => '[]' };
  });
  api.commitSession('tok', { id: 3, username: 's', role: 'student' }, 'https://a.local');
  const res = await api.getSubmissionResult(9);
  assert.equal(res.published, false);
  assert.equal(res.finalScore, null);
  assert.equal(res.teacherFeedback, '');
});

// H06
await test('H06: Question normalization preserves hidden test_cases and original rubric type', async () => {
  const { api } = loadApiSandbox(async () => ({
    ok: true,
    text: async () => JSON.stringify({
      id: 12,
      title: 'T',
      description: 'D',
      requirement: 'R',
      max_score: 50,
      status: 'published',
      test_cases: [
        { id: 101, input_data: '1', expected_output: '2', is_hidden: false },
        { id: 102, input_data: '9', expected_output: '10', is_hidden: true },
      ],
      rubrics: [{ id: 201, criterion: '复杂度', score: 20, type: 'efficiency', description: 'O(n)' }],
    }),
  }));
  api.commitSession('tok', { id: 2, username: 't', role: 'teacher' }, 'https://a.local');
  const q = await api.getQuestionDetail(12);
  assert.equal(q.hasTestCases, true);
  assert.equal(q.hasRubrics, true);
  assert.equal(q.allCases.length, 2);
  assert.equal(q.allCases[1].isHidden, true);
  assert.equal(q.rubrics[0].type, 'efficiency');
});

// M01 & M02
await test('M01 & M02: Contract mismatch throws; missing IDs are rejected instead of fabricated', async () => {
  const { api: api1 } = loadApiSandbox(async () => ({ ok: true, text: async () => JSON.stringify({ unexpected: true }) }));
  api1.commitSession('tok', { id: 1, username: 'a', role: 'admin' }, 'https://a.local');
  await assert.rejects(() => api1.getQuestions(), /列表契约/);

  const { api: api2 } = loadApiSandbox(async (url) => {
    if (url.includes('/api/questions/submit')) {
      return { ok: true, text: async () => JSON.stringify({ ai_feedback: 'ok without id' }) };
    }
    return {
      ok: true,
      text: async () => JSON.stringify([{ title: 'No ID Question' }, { id: 42, title: 'Valid Q', status: 'published' }]),
    };
  });
  api2.commitSession('tok', { id: 3, username: 's', role: 'student' }, 'https://a.local');
  const qRes = await api2.getQuestions();
  assert.equal(qRes.items.length, 1);
  assert.equal(qRes.items[0].id, 42);
  assert.equal(qRes.invalidCount, 1);

  const subRes = await api2.submitCode(42, 'print(1)', 'Valid Q');
  assert.equal(subRes.unconfirmed, true);
  assert.equal(subRes.submissionId, null);
});

// M03 & M07
await test('M03 & M07: Remote empty code does not overwrite cached code; submit preserves raw whitespace', async () => {
  let sentCode = null;
  let sentIdem = null;
  const { api } = loadApiSandbox(async (url, opts) => {
    if (url.includes('/api/questions/submit')) {
      sentCode = JSON.parse(opts.body).code_content;
      sentIdem = opts.headers['X-Idempotency-Key'];
      return { ok: true, text: async () => JSON.stringify({ submission_id: 88, test_score: 100 }) };
    }
    if (url.includes('/api/questions/my-submissions')) {
      return {
        ok: true,
        text: async () => JSON.stringify([
          { id: 80, question_id: 1, status: 'published', final_score: 90, created_at: '2026-12-01T10:00:00Z' },
          { id: 88, question_id: 1, status: 'pending', created_at: '2026-12-03T10:00:00Z' },
        ]),
      };
    }
    return { ok: true, text: async () => '[]' };
  });

  api.commitSession('tok', { id: 9, username: 's9', role: 'student' }, 'https://a.local');
  const rawCode = '    def f():\n        return 1\n\n';
  await api.submitCode(1, rawCode, 'Q1');
  assert.equal(sentCode, rawCode, 'M07: Submitted code must not be trimmed');
  assert.ok(sentIdem && sentIdem.startsWith('sub_1_'), 'M05: Idempotency key must be attached');

  const listRes = await api.getMySubmissions();
  assert.equal(listRes.items[0].id, 88, 'M03: Must sort explicitly by createdAt desc');
  assert.equal(listRes.items[0].code, rawCode, 'M03: Remote empty code must not clobber cached code');
});

// M06
await test('M06: AI context sync is default-on with visible disclosure and opt-out omits code/question', async () => {
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
  assert.match(html, /<input type="checkbox" id="aiIncludeCode" checked>/);
  assert.match(html, /<div class="ai-privacy-note" id="aiPrivacyNote">/);
  assert.doesNotMatch(html, /id="aiPrivacyNote"[^>]*hidden/);

  const sentPayloads = [];
  const { api } = loadApiSandbox(async (url, opts) => {
    if (url.includes('/api/knowledge/chat')) {
      sentPayloads.push(JSON.parse(opts.body));
      return {
        ok: true,
        text: async () => JSON.stringify({
          answer: '已结合题面与测试结果给出提示',
          sources: [],
          run_summary: { executed_by: 'server_auto', passed_count: 1, total_count: 2, results: [] },
        }),
      };
    }
    return { ok: true, text: async () => '[]' };
  });
  api.commitSession('tok', { id: 3, username: 'stu1', role: 'student' }, 'https://a.local');

  const withCtx = await api.knowledgeChat(1, '给我下一步思路提示', {
    questionId: 7,
    codeContent: 'def f(x):\n    return x\n',
    history: [{ role: 'user', content: '上一轮' }],
    autoRun: true,
  });
  assert.equal(sentPayloads[0].question_id, 7);
  assert.equal(sentPayloads[0].code_content, 'def f(x):\n    return x\n');
  assert.equal(sentPayloads[0].auto_run, true);
  assert.equal(withCtx.runSummary.executed_by, 'server_auto');

  await api.knowledgeChat(1, '什么是切片？');
  assert.equal('question_id' in sentPayloads[1], false);
  assert.equal('code_content' in sentPayloads[1], false);
  assert.equal('client_run' in sentPayloads[1], false);
});

// v3-1: AI prompt generation nested payload parsing
await test('v3-1: AI generate parses real backend { question_id, generated_data } payload', async () => {
  const { api } = loadApiSandbox(async () => ({
    ok: true,
    text: async () => JSON.stringify({
      message: 'AI 出题成功！',
      question_id: 33,
      generated_data: {
        title: '判断闰年函数',
        description: '编写 is_leap_year',
        requirement: '使用 % 运算',
        entry_point: 'is_leap_year',
        max_score: 20,
        status: 'draft',
        rubrics: [{ criterion: '逻辑', score: 20, type: 'logic' }],
        test_cases: [{ input_data: 2000, expected_output: true, is_hidden: false }],
      },
    }),
  }));
  api.commitSession('tok', { id: 2, username: 'teacher01', role: 'teacher' }, 'https://a.local');
  const parsed = await api.aiGenerateQuestion({ kbId: 1, topic: '请出一道判断闰年的题' });
  assert.equal(parsed.questionId, 33);
  assert.equal(parsed.draft.title, '判断闰年函数');
  assert.equal(parsed.draft.maxScore, 20);
  assert.equal(parsed.draft.allCases.length, 1);
});

// v3-2: Class management 404 fallback to origin-partitioned local config
await test('v3-2: Classes fallback cleanly to origin-partitioned local_config on 404', async () => {
  const { api } = loadApiSandbox(async () => ({ ok: false, status: 404, text: async () => '{"detail":"Not Found"}' }));
  api.commitSession('tok', { id: 1, username: 'admin', role: 'admin' }, 'https://school-a.local');
  await api.saveClass({ name: '计科 2401 班', term: '2026秋', teacherId: 2, studentIds: [3, 4] });
  const resA = await api.getClasses();
  assert.equal(resA.source, 'local_config');
  assert.equal(resA.items.length, 1);
  assert.deepEqual([...resA.items[0].studentIds], [3, 4]);

  api.commitSession('tok2', { id: 1, username: 'admin', role: 'admin' }, 'https://school-b.local');
  const resB = await api.getClasses();
  assert.equal(resB.items.length, 0);
});

// v3-3: Review tier classification (6-trigger 3-tier system: green consistent / yellow audit or zero / red script, appeal, gap)
await test('v3-3: Review tier classification separates green/yellow/red accurately', async () => {
  const { api } = loadApiSandbox(async () => ({ ok: true, text: async () => '[]' }));
  assert.equal(api.classifyReviewTier({ testScore: 20, aiTotalScore: 20, warningMessage: '' }, 20).tier, 'green');
  assert.equal(api.classifyReviewTier({ testScore: 15, aiTotalScore: 16, warningMessage: '' }, 20).tier, 'green');
  assert.equal(api.classifyReviewTier({ testScore: 15, aiTotalScore: 15, warningMessage: '', riskFlags: ['random_audit'] }, 20).tier, 'yellow');
  assert.equal(api.classifyReviewTier({ testScore: 0, aiTotalScore: 0, warningMessage: '', riskFlags: ['zero_with_code'] }, 20).tier, 'yellow');
  assert.equal(api.classifyReviewTier({ testScore: 0, aiTotalScore: 18, warningMessage: '' }, 20).tier, 'red');
  assert.equal(api.classifyReviewTier({ testScore: 20, aiTotalScore: 20, warningMessage: '', riskFlags: ['script_suspected'] }, 20).tier, 'red');
  assert.equal(api.classifyReviewTier({ testScore: 20, aiTotalScore: 19, warningMessage: '分数校验异常' }, 20).tier, 'red');
});

// v3-4: Task level (basic/challenge) and used_ai contract
await test('v3-4: Question task_level & submit used_ai fields propagate accurately', async () => {
  const sentPayloads = [];
  const { api } = loadApiSandbox(async (url, opts) => {
    if (url.includes('/api/questions/submit')) {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, text: async () => JSON.stringify({ submission_id: 91, test_score: 100, used_ai: JSON.parse(opts.body).used_ai }) };
    }
    if (url.includes('/api/questions/reviews/pending')) {
      return { ok: true, text: async () => JSON.stringify([{ review_id: 5, submission_id: 91, question_id: 2, student_name: 'stu1', task_level: 'basic', used_ai: true }]) };
    }
    return {
      ok: true,
      text: async () => JSON.stringify([
        { id: 1, title: 'Default Basic', status: 'published' },
        { id: 2, title: 'Hard Challenge', status: 'published', task_level: 'challenge' },
      ]),
    };
  });
  api.commitSession('tok', { id: 3, username: 'stu1', role: 'student' }, 'https://a.local');
  const qRes = await api.getQuestions();
  assert.equal(qRes.items[0].taskLevel, 'basic');
  assert.equal(qRes.items[1].taskLevel, 'challenge');

  await api.submitCode(1, 'def f(): return 1\n', 'Default Basic');
  await api.submitCode(1, 'def f(): return 2\n', 'Default Basic', { usedAi: true });
  assert.equal(sentPayloads[0].used_ai, false);
  assert.equal(sentPayloads[1].used_ai, true);

  const rRes = await api.getPendingReviews();
  assert.equal(rRes.items[0].usedAi, true);
  assert.equal(rRes.items[0].taskLevel, 'basic');
});

// v3-5: Code burst detection & attempt_token / behavior_metrics forwarding
await test('v3-5: Code burst detector catches sudden surges without false positives on normal typing', async () => {
  const sentPayloads = [];
  const { api } = loadApiSandbox(async (url, opts) => {
    if (url.includes('/attempt-token')) {
      return { ok: true, text: async () => JSON.stringify({ attempt_token: 'tok_attempt_xyz', min_duration_sec: 8 }) };
    }
    if (url.includes('/api/questions/submit')) {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, text: async () => JSON.stringify({ submission_id: 92, test_score: 100 }) };
    }
    return { ok: true, text: async () => '[]' };
  });
  api.commitSession('tok', { id: 3, username: 'stu1', role: 'student' }, 'https://a.local');

  // 正常逐字输入与 Tab 缩进不误报
  const b1 = api.detectCodeBurst('def f(x):\n', 'def f(x):\n    ', [], 1000);
  assert.equal(b1.triggered, false);
  const b2 = api.detectCodeBurst('def f(x):\n    ', 'def f(x):\n    r', b1.windowEvents, 1180);
  assert.equal(b2.triggered, false);

  // 单次突增 >= 30 字符触发
  const b3 = api.detectCodeBurst('def f(x):\n', 'def f(x):\n    return sum(v for v in x if v > 0)\n', [], 2000);
  assert.equal(b3.triggered, true);

  // 2 秒内累计 >= 60 字符触发
  let evts = [];
  let triggeredWin = false;
  for (let i = 0; i < 4; i++) {
    const r = api.detectCodeBurst('a'.repeat(i * 18), 'a'.repeat((i + 1) * 18), evts, 5000 + i * 300);
    evts = r.windowEvents;
    if (r.triggered) triggeredWin = true;
  }
  assert.equal(triggeredWin, true);

  const tokRes = await api.issueAttemptToken(7);
  assert.equal(tokRes.attempt_token, 'tok_attempt_xyz');
  await api.submitCode(7, 'def f(x):\n    return x\n', 'Challenge Q', {
    usedAi: false,
    attemptToken: tokRes.attempt_token,
    behaviorMetrics: { key_count: 15, backspace_count: 2 },
  });
  assert.equal(sentPayloads[0].attempt_token, 'tok_attempt_xyz');
  assert.equal(sentPayloads[0].behavior_metrics.key_count, 15);
});

// guard-1: Review filtering & select-all stays strictly within visible scope (0 outside selection)
await test('guard-1: Review select-all green stays strictly inside filtered class and question', async () => {
  const { api } = loadApiSandbox(async () => ({ ok: true, text: async () => '[]' }));
  const reviews = [];
  let rid = 1;
  for (const [clsId, prefix] of [['1', 'A'], ['2', 'B']]) {
    for (let i = 1; i <= 100; i++) {
      // 每生第一题 2 版（仅最新一版 isLatestForStudentQuestion=true），第二题 1 版
      reviews.push({
        reviewId: rid++, submissionId: rid, questionId: 1, questionTitle: '第一题',
        studentId: `${clsId}_${i}`, studentName: `${prefix}${i}`, classIds: [clsId],
        testScore: 100, aiTotalScore: 100, warningMessage: '', maxScore: 100,
        isLatestForStudentQuestion: true,
      });
      reviews.push({
        reviewId: rid++, submissionId: rid, questionId: 1, questionTitle: '第一题',
        studentId: `${clsId}_${i}`, studentName: `${prefix}${i}`, classIds: [clsId],
        testScore: 100, aiTotalScore: 100, warningMessage: '', maxScore: 100,
        isLatestForStudentQuestion: false,
      });
      reviews.push({
        reviewId: rid++, submissionId: rid, questionId: 2, questionTitle: '第二题',
        studentId: `${clsId}_${i}`, studentName: `${prefix}${i}`, classIds: [clsId],
        testScore: 100, aiTotalScore: 100, warningMessage: '', maxScore: 100,
        isLatestForStudentQuestion: true,
      });
    }
  }
  const visible = api.filterPendingReviews(reviews, {
    tierFilter: 'all',
    classFilter: '1',
    search: '第一题',
  });
  assert.equal(visible.length, 200);
  const selectedIds = api.selectGreenReviewIds(visible);
  assert.equal(selectedIds.length, 100);
  const selectedSet = new Set(selectedIds);
  const outsideCount = reviews.filter(r => selectedSet.has(String(r.reviewId)) && (!r.classIds.includes('1') || r.questionId !== 1 || !r.isLatestForStudentQuestion)).length;
  assert.equal(outsideCount, 0);
});

// guard-2: Tab switch handler never auto-clears drafts or mutates usedAiByTask
await test('guard-2: Tab switch never auto-clears student drafts or flips used_ai flag', async () => {
  const appCode = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
  const m = appCode.match(/function handleStudentTabSwitch\(\)[\s\S]*?\n\}/);
  assert.ok(m, 'handleStudentTabSwitch function should exist');
  assert.ok(!m[0].includes('clearTaskDraftAndResetEditor'), 'handleStudentTabSwitch must not clear student drafts');
  assert.ok(!m[0].includes('usedAiByTask.set'), 'handleStudentTabSwitch must not mutate usedAiByTask');
});

// guard-3 (F2): Global [hidden] rule + submitBlockResetBtn hidden/disabled + restore preserves attempt state
await test('guard-3: F2 submit block modal enforces [hidden], confirm-before-reset, and lossless restore', async () => {
  const css = fs.readFileSync(path.join(DIR, 'styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
  const appCode = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
  assert.ok(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/.test(css), 'Global [hidden] display:none !important must exist');
  assert.ok(html.includes('id="submitBlockResetBtn" hidden disabled'), 'submitBlockResetBtn must default hidden and disabled');
  const showFn = appCode.match(/function showSubmitBlockModal\([\s\S]*?\n\}/);
  assert.ok(showFn && showFn[0].includes('resetBtn.disabled = !showReset'), 'showSubmitBlockModal must sync disabled state');
  const resetFn = appCode.match(/function resetChallengeAttempt\([\s\S]*?\n\}/);
  assert.ok(resetFn && resetFn[0].includes('confirm(') && resetFn[0].includes('writeDraftBackup('), 'resetChallengeAttempt must confirm and backup draft');
  const restoreFn = appCode.match(/function restoreResetDraftBackup\([\s\S]*?\n\}/);
  assert.ok(restoreFn && restoreFn[0].includes('saveAttemptState(tid, backup.attemptState)'), 'restoreResetDraftBackup must restore original attempt help record');
});

// guard-4 (F3): askAi never sets aiHelped=true before valid non-empty response, and never clears true on failure
await test('guard-4: F3 askAi distinguishes requested/failed/helped and preserves true across failures', async () => {
  const appCode = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
  const askFn = appCode.match(/async function askAi\(text\)[\s\S]*?\n\}/);
  assert.ok(askFn, 'askAi should exist');
  const beforeFetch = askFn[0].split('PlatformApi.knowledgeChat')[0];
  assert.ok(!beforeFetch.includes('aiHelped: true') && !beforeFetch.includes('usedAiByTask.set(reqTaskId, true)'), 'must not mark used_ai=true before receiving reply');
  const afterFetch = askFn[0].split('PlatformApi.knowledgeChat')[1];
  assert.ok(afterFetch.includes('if (!answerText)') && afterFetch.includes('aiHelped: true'), 'must mark aiHelped=true only on non-empty reply');
  const catchPart = afterFetch.split('catch (e)')[1];
  assert.ok(catchPart && !catchPart.includes('aiHelped: false') && !catchPart.includes('aiHelped: true'), 'catch block must not flip aiHelped on error');
});

// ui-md: Safe Markdown renderer renders headings/bold/inline-code/lists/fenced-code without raw tokens or XSS
await test('ui-md: renderAiAnswer renders Markdown cleanly and escapes HTML/XSS safely', async () => {
  const appCode = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
  const escSrc = appCode.match(/function esc\([^)]*\)[\s\S]*?\n\}/)[0];
  const inlineSrc = appCode.match(/function renderMdInline\(raw\)[\s\S]*?\n\}/)[0];
  const blocksSrc = appCode.match(/function renderMdBlocks\(chunk\)[\s\S]*?\n\}/)[0];
  const ansSrc = appCode.match(/function renderAiAnswer\(answer\)[\s\S]*?\n\}/)[0];
  const sb = {};
  vm.createContext(sb);
  vm.runInContext(`${escSrc}\n${inlineSrc}\n${blocksSrc}\n${ansSrc}`, sb);

  const sample = [
    '## ① 当前进度与测试诊断',
    '',
    '当前 `clean_tag` 只有 `*args`，核心是**拆分空白 → 转小写**。',
    '- 第一步：用 `split()` 切分',
    '- <img src=x onerror=alert(1)>',
    '```python',
    'def clean_tag(s):',
    '    return s.strip()',
    '```',
  ].join('\n');
  const out = sb.renderAiAnswer(sample);
  assert.ok(out.includes('<h4 class="md-h md-h2">① 当前进度与测试诊断</h4>'), 'heading must render without ##');
  assert.ok(!out.includes('## ①'), 'raw ## must not leak');
  assert.ok(out.includes('<code class="md-inline-code">clean_tag</code>'));
  assert.ok(out.includes('<code class="md-inline-code">*args</code>'), 'asterisks inside inline code must not turn into em');
  assert.ok(out.includes('<strong>拆分空白 → 转小写</strong>'));
  assert.ok(out.includes('<ul class="md-list">'));
  assert.ok(out.includes('class="ai-code-block"') && out.includes('class="ai-copy-code"'));
  assert.ok(!out.includes('<img src=x'), 'XSS payload must be escaped');
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

// qr-lite: Offline QR generator builds valid ISO matrix & SVG for invite join URL
await test('qr-lite: QrLite generates valid QR matrix and SVG without external CDN', async () => {
  const sb = { TextEncoder };
  sb.window = sb;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(DIR, 'qr-lite.js'), 'utf8'), sb);
  const url = 'https://35.213.17.240/#/join?code=PY7K9M';
  const mat = sb.QrLite.encodeMatrix(url);
  assert.ok(mat.length >= 29 && mat.length <= 41, `unexpected QR size: ${mat.length}`);
  // Verify top-left 7x7 finder outer ring is solid dark
  for (let i = 0; i < 7; i++) {
    assert.equal(mat[0][i], 1);
    assert.equal(mat[6][i], 1);
    assert.equal(mat[i][0], 1);
    assert.equal(mat[i][6], 1);
  }
  const svg = sb.QrLite.toSvg(url, { size: 200 });
  assert.ok(svg.startsWith('<svg ') && svg.includes('<path d="M') && svg.endsWith('</svg>'));
});

console.log(`\nALL ${passed} SECURITY & V3 FEATURE TESTS PASSED.`);
