/* =========================================================
   智慧树「新形态课程」风格 · 双端 AI 学情评价与画像渲染组件
   - 学生视角（仅本人可见）：五维对比雷达 + AI 学习情况诊断 + 知识点掌握度环形图/热力图/TOP榜 + 成就徽章
   - 教师/管理员视角（学生不可见）：班级 6 项粉彩 KPI + 班级雷达与分数分布 + AI 教学干预报告 + 错因归因 + 模块热力图 + 学生分层预警画像
   ========================================================= */
(function (global) {
  'use strict';

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtShortTime(iso) {
    if (!iso) return '刚刚';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
  }

  /* ---------- 纯矢量五维雷达图（支持单序列或「个人 vs 班级平均」双序列） ---------- */
  function buildRadarSvg(axes, { dual = true } = {}) {
    if (!Array.isArray(axes) || axes.length < 3) return '';
    const W = 380;
    const H = 290;
    const cx = W / 2;
    const cy = 148;
    const R = 92;
    const N = axes.length;
    const angleAt = i => -Math.PI / 2 + (i * 2 * Math.PI) / N;
    const pt = (i, ratio) => {
      const a = angleAt(i);
      return [cx + R * ratio * Math.cos(a), cy + R * ratio * Math.sin(a)];
    };

    const rings = [0.25, 0.5, 0.75, 1].map(level => {
      const poly = axes.map((_, i) => pt(i, level).map(v => v.toFixed(1)).join(',')).join(' ');
      return `<polygon points="${poly}" fill="${level === 1 ? 'rgba(91,108,249,0.03)' : 'none'}" stroke="rgba(91,108,249,0.16)" stroke-width="1"/>`;
    }).join('');

    const spokes = axes.map((_, i) => {
      const [x, y] = pt(i, 1);
      return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(91,108,249,0.16)" stroke-width="1"/>`;
    }).join('');

    const primaryVals = axes.map(a => Math.max(0, Math.min(100, Number(dual ? a.personal : a.value) || 0)));
    const primaryPts = primaryVals.map((v, i) => pt(i, v / 100));
    const primaryPoly = primaryPts.map(p => p.map(x => x.toFixed(1)).join(',')).join(' ');

    let secondarySvg = '';
    if (dual) {
      const secVals = axes.map(a => Math.max(0, Math.min(100, Number(a.class_avg) || 0)));
      const secPts = secVals.map((v, i) => pt(i, v / 100));
      const secPoly = secPts.map(p => p.map(x => x.toFixed(1)).join(',')).join(' ');
      const secDots = secPts.map(([x, y]) =>
        `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="#6c5ce7" stroke="#fff" stroke-width="1.2"/>`
      ).join('');
      secondarySvg = `
        <polygon points="${secPoly}" fill="rgba(108,92,231,0.10)" stroke="#6c5ce7" stroke-width="1.8" stroke-dasharray="4 3"/>
        ${secDots}`;
    }

    const primaryDots = primaryPts.map(([x, y]) =>
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${dual ? '#0ea5e9' : '#5b6cf9'}" stroke="#fff" stroke-width="1.6"/>`
    ).join('');

    const labels = axes.map((a, i) => {
      const ang = angleAt(i);
      const lx = cx + (R + 32) * Math.cos(ang);
      const ly = cy + (R + 26) * Math.sin(ang);
      const cos = Math.cos(ang);
      const anchor = Math.abs(cos) < 0.22 ? 'middle' : (cos > 0 ? 'start' : 'end');
      const pVal = primaryVals[i];
      const subTxt = dual ? `${pVal} / 班均${Math.round(Number(a.class_avg) || 0)}` : `${pVal}%`;
      return `
        <g>
          <text x="${lx.toFixed(1)}" y="${(ly - 4).toFixed(1)}" text-anchor="${anchor}" fill="#1e293b" font-size="11.5" font-weight="600">${escHtml(a.label)}</text>
          <text x="${lx.toFixed(1)}" y="${(ly + 11).toFixed(1)}" text-anchor="${anchor}" fill="#64748b" font-size="10.5">${escHtml(subTxt)}</text>
        </g>`;
    }).join('');

    return `
      <svg class="zhs-radar-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="五维能力雷达图">
        <defs>
          <linearGradient id="zhsRadarFill" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="${dual ? '#38bdf8' : '#5b6cf9'}" stop-opacity="0.34"/>
            <stop offset="100%" stop-color="#6c5ce7" stop-opacity="0.18"/>
          </linearGradient>
        </defs>
        ${rings}
        ${spokes}
        ${secondarySvg}
        <polygon points="${primaryPoly}" fill="url(#zhsRadarFill)" stroke="${dual ? '#0ea5e9' : '#5b6cf9'}" stroke-width="2.2"/>
        ${primaryDots}
        ${labels}
      </svg>`;
  }

  /* ---------- 纯矢量多段环形占比图 ---------- */
  function buildDonutSvg(segments, centerValue, centerLabel) {
    const size = 156;
    const r = 56;
    const c = 2 * Math.PI * r;
    const total = segments.reduce((s, x) => s + Math.max(0, Number(x.value) || 0), 0);

    let offset = 0;
    const arcs = total > 0
      ? segments.filter(s => s.value > 0).map(seg => {
          const len = (seg.value / total) * c;
          const dash = `${Math.max(0, len - 1.5).toFixed(2)} ${c.toFixed(2)}`;
          const arc = `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${seg.color}" stroke-width="16"
            stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`;
          offset += len;
          return arc;
        }).join('')
      : `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="16"/>`;

    return `
      <svg class="zhs-donut-svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${escHtml(centerLabel)}">
        <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="#f1f5f9" stroke-width="16"/>
        ${arcs}
        <text x="${size / 2}" y="${size / 2 - 2}" text-anchor="middle" fill="#0f172a" font-size="22" font-weight="700">${escHtml(centerValue)}</text>
        <text x="${size / 2}" y="${size / 2 + 17}" text-anchor="middle" fill="#64748b" font-size="11">${escHtml(centerLabel)}</text>
      </svg>`;
  }

  /* =========================================================
     一、学生端：「个人学习情况 AI 评价与知识点掌握度画像」
     ========================================================= */
  function renderStudentEvaluationHtml(data, { refreshing = false } = {}) {
    if (!data) return '';
    const info = data.student_info || {};
    const radar = data.radar || { axes: [], composite_score: 0, grade_level: '待评估', grade_tone: 'info' };
    const mo = data.mastery_overview || { counts: {}, ratios: {}, modules: [], top_mastered: [], top_to_strengthen: [] };
    const diag = data.ai_diagnosis || {};
    const badges = data.badges || [];

    const donutSegments = [
      { label: '掌握较好', count: mo.counts?.good || 0, pct: mo.ratios?.good || 0, value: mo.counts?.good || 0, color: '#22c55e', cls: 'good' },
      { label: '待巩固', count: mo.counts?.medium || 0, pct: mo.ratios?.medium || 0, value: mo.counts?.medium || 0, color: '#f59e0b', cls: 'medium' },
      { label: '薄弱点', count: mo.counts?.weak || 0, pct: mo.ratios?.weak || 0, value: mo.counts?.weak || 0, color: '#fb7185', cls: 'weak' },
      { label: '未学习', count: mo.counts?.unlearned || 0, pct: mo.ratios?.unlearned || 0, value: mo.counts?.unlearned || 0, color: '#cbd5e1', cls: 'unlearned' },
    ];

    const badgesHtml = badges.map(b => `
      <div class="zhs-badge-card ${b.unlocked ? 'unlocked' : 'locked'}">
        <div class="zhs-badge-orb">${b.unlocked ? '★' : '☆'}</div>
        <div class="zhs-badge-meta">
          <b>${escHtml(b.title)}</b>
          <small>${escHtml(b.en)}</small>
          <span>${escHtml(b.desc)}</span>
        </div>
      </div>`).join('');

    const recTasksHtml = (diag.recommended_tasks || []).length
      ? `<div class="zhs-rec-bar">
          <span>建议优先攻克：</span>
          ${(diag.recommended_tasks || []).map(t => `
            <a class="zhs-rec-chip" href="#/s-workspace?qid=${encodeURIComponent(t.question_id)}">
              ${escHtml(t.title)} <em>${t.attempts > 0 ? `${t.mastery}%` : '去练习'} →</em>
            </a>`).join('')}
        </div>`
      : '';

    const heatmapModulesHtml = (mo.modules || []).map(mod => `
      <div class="zhs-heat-mod">
        <div class="zhs-heat-mod-head">
          <div class="zhs-mod-tags">
            <span class="zhs-pill-indigo">${escHtml(mod.code)}</span>
            <b>${escHtml(mod.name)}</b>
            <span class="zhs-pill-doc">配套讲义：${escHtml(mod.doc)}</span>
          </div>
          <span class="zhs-mod-pct">已练 ${mod.attempted_count}/${mod.task_count} · 模块掌握度 <b>${mod.module_mastery}%</b></span>
        </div>
        <div class="zhs-heat-cells">
          ${(mod.items || []).map(item => `
            <a class="zhs-heat-cell st-${escHtml(item.status)}" href="#/s-workspace?qid=${encodeURIComponent(item.question_id)}" title="点击进入《${escHtml(item.title)}》答题工作台">
              <span class="c-title">${escHtml(item.title)}</span>
              <span class="c-meta">${item.attempts > 0 ? `${item.mastery}% · ${item.status_label}` : '未学习'}</span>
            </a>`).join('')}
        </div>
      </div>`).join('');

    const renderTopList = (items, emptyText, isWeak = false) => items.length
      ? items.map((it, i) => `
          <a class="zhs-top-row" href="#/s-workspace?qid=${encodeURIComponent(it.question_id)}">
            <span class="zhs-rank-num r-${i + 1}">${i + 1}</span>
            <span class="zhs-top-title">${escHtml(it.title)}</span>
            <span class="zhs-top-val ${isWeak ? 'weak' : 'good'}">${it.attempts > 0 ? `${it.mastery}%` : '待参与'}</span>
          </a>`).join('')
      : `<div class="zhs-top-empty">${escHtml(emptyText)}</div>`;

    return `
      <div class="zhs-role-banner student">
        <div class="zhs-role-banner-left">
          <span class="zhs-role-pill student">学生端专属视图</span>
          <span><b>学习情况 AI 评价与能力画像</b> · 仅展示本人实测数据与班级匿名均值对比（隐藏测试集与同班他人成绩严格保密）</span>
        </div>
        <span class="zhs-meta-tag">${escHtml(info.class_name || '当前班级')} · ${escHtml(info.term || '')}</span>
      </div>

      <div class="zhs-badge-strip">${badgesHtml}</div>

      <div class="zhs-two-col">
        <!-- 左卡：智慧树风格五维对比雷达图 -->
        <section class="zhs-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar"><h3>智能学情五维对比</h3></div>
            <div class="zhs-legend-inline">
              <span><i class="dot cyan"></i>个人表现</span>
              <span><i class="dot purple"></i>班级平均</span>
            </div>
          </div>
          <div class="zhs-radar-wrap">
            ${buildRadarSvg(radar.axes, { dual: true })}
          </div>
          <div class="zhs-radar-summary">
            <span>综合学情参考 <b>${escHtml(radar.composite_score)}</b> 分（${info.rank_in_class != null ? `班级排名 <b>${escHtml(info.rank_in_class)}/${escHtml(info.class_size)}</b>` : '已确认样本不足，暂不参与班级排名'}）</span>
            <span class="zhs-grade-pill tone-${escHtml(radar.grade_tone)}">${escHtml(radar.grade_level)}</span>
          </div>
        </section>

        <!-- 右卡：淡蓝-淡紫渐变 AI 学习情况评价报告 -->
        <section class="zhs-card zhs-ai-report-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar ai">
              <span class="zhs-spark">✦</span>
              <h3>学习情况 AI 评价与诊断建议</h3>
            </div>
            <div class="zhs-ai-actions">
              <span class="zhs-time">更新：${escHtml(fmtShortTime(diag.updated_at))}</span>
              <button type="button" class="zhs-refresh-btn" data-refresh-student-ai ${refreshing ? 'disabled' : ''}>
                ${refreshing ? 'AI 分析中…' : '✦ 刷新 AI 诊断'}
              </button>
            </div>
          </div>

          <div class="zhs-ai-sections">
            <div class="zhs-ai-sec">
              <h4><i class="b-dot indigo"></i>个人整体学习情况</h4>
              <p>${escHtml(diag.overall_summary || '正在汇总你的编程学习表现…')}</p>
            </div>
            <div class="zhs-ai-sec">
              <h4><i class="b-dot amber"></i>主要薄弱问题定位</h4>
              <ul>${(diag.key_issues || []).map(x => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
            <div class="zhs-ai-sec">
              <h4><i class="b-dot violet"></i>优势表现与下一步建议</h4>
              <ul>
                ${(diag.strengths || []).map(x => `<li><b>[优势]</b> ${escHtml(x)}</li>`).join('')}
                ${(diag.next_steps || []).map(x => `<li><b>[建议]</b> ${escHtml(x)}</li>`).join('')}
              </ul>
            </div>
          </div>
          ${recTasksHtml}
        </section>
      </div>

      <!-- 下卡：知识点掌握度概览 + 模块热力矩阵 + TOP 排行 -->
      <section class="zhs-card" style="margin-top:20px">
        <div class="zhs-card-head">
          <div class="zhs-title-bar"><h3>课程知识点掌握度全景</h3></div>
          <span class="zhs-sub-note">点击任意知识点色块可直接跳转至答题工作台练习或订正</span>
        </div>

        <div class="zhs-mastery-top">
          <div class="zhs-donut-box">
            ${buildDonutSvg(donutSegments, `${mo.average_mastery || 0}%`, '已练平均掌握')}
            <div class="zhs-donut-legend">
              ${donutSegments.map(s => `
                <div class="zhs-leg-item">
                  <i style="background:${s.color}"></i>
                  <span>${escHtml(s.label)}</span>
                  <b>${s.count} 个</b>
                  <em>(${s.pct}%)</em>
                </div>`).join('')}
            </div>
          </div>

          <div class="zhs-top-cols">
            <div class="zhs-top-card">
              <h4>知识点掌握程度 TOP</h4>
              ${renderTopList(mo.top_mastered || [], '完成首次提交后解锁掌握榜单', false)}
            </div>
            <div class="zhs-top-card">
              <h4>需要重点加强的知识点 TOP</h4>
              ${renderTopList(mo.top_to_strengthen || [], '全部任务均已高分掌握！', true)}
            </div>
          </div>
        </div>

        <div class="zhs-heatmap-wrap">
          ${heatmapModulesHtml}
        </div>
      </section>
    `;
  }

  /* =========================================================
     二、教师 / 管理员端：「班级 AI 学情画像与教学预警看板」
     ========================================================= */
  function renderClassPortraitHtml(data, { tierFilter = 'all', refreshing = false, isAdmin = false } = {}) {
    if (!data) return '';
    const scope = data.scope_info || {};
    const kpis = data.kpis || {};
    const classes = data.available_classes || [];
    const dist = data.score_distribution || [];
    const errs = data.error_attribution || [];
    const mods = data.module_heatmap || [];
    const students = data.student_portraits || [];
    const report = data.ai_teaching_report || {};

    const classOptionsHtml = [
      `<option value="" ${scope.selected_class_id === null ? 'selected' : ''}>${isAdmin ? '全站全部班级汇总' : '所带全部班级汇总'}</option>`,
      ...classes.map(c =>
        `<option value="${escHtml(c.id)}" ${String(scope.selected_class_id) === String(c.id) ? 'selected' : ''}>${escHtml(c.name)}（${c.student_count} 人）</option>`
      ),
    ].join('');

    const maxBucket = Math.max(1, ...dist.map(b => b.count || 0));
    const histHtml = dist.map(b => {
      const hPct = Math.round(((b.count || 0) / maxBucket) * 100);
      return `
        <div class="zhs-bar-col">
          <span class="b-cnt">${b.count}人</span>
          <div class="b-track"><div class="b-fill tone-${escHtml(b.tone)}" style="height:${Math.max(8, hPct)}%"></div></div>
          <span class="b-lbl">${escHtml(b.label)}</span>
        </div>`;
    }).join('');

    const totalErrCount = errs.reduce((s, e) => s + (e.count || 0), 0);
    const errDonutSegs = errs.map(e => ({ label: e.label, value: e.count || 0, color: e.color }));
    const errBarsHtml = errs.map(e => `
      <div class="zhs-err-row">
        <div class="zhs-err-top">
          <span><i style="background:${escHtml(e.color)}"></i><b>${escHtml(e.label)}</b></span>
          <span><b>${e.count}</b> 人次 <em>(${e.percentage}%)</em></span>
        </div>
        <div class="zhs-err-track">
          <div class="zhs-err-fill" style="width:${Math.min(100, e.percentage)}%;background:${escHtml(e.color)}"></div>
        </div>
        <p>${escHtml(e.desc)}</p>
      </div>`).join('');

    const modMatrixHtml = mods.map(m => `
      <div class="zhs-heat-mod">
        <div class="zhs-heat-mod-head">
          <div class="zhs-mod-tags">
            <span class="zhs-pill-indigo">${escHtml(m.code)}</span>
            <b>${escHtml(m.name)}</b>
            <span class="zhs-pill-doc">${escHtml(m.doc)}</span>
          </div>
          <span class="zhs-mod-pct">班级模块均分 <b>${m.avg_mastery}%</b></span>
        </div>
        <div class="zhs-heat-cells">
          ${(m.tasks || []).map(t => `
            <button type="button" class="zhs-heat-cell st-${escHtml(t.tone)}" data-view-q-subs="${escHtml(t.question_id)}" title="点击查看《${escHtml(t.title)}》全班提交明细">
              <span class="c-title">${escHtml(t.title)}</span>
              <span class="c-meta">提交率 ${t.submission_rate}% · 掌握 ${t.avg_mastery}% · ${escHtml(t.focus_tag)}</span>
            </button>`).join('')}
        </div>
      </div>`).join('');

    const tierCounts = {
      all: students.length,
      red: students.filter(s => s.tier === 'red').length,
      yellow: students.filter(s => s.tier === 'yellow').length,
      green: students.filter(s => s.tier === 'green').length,
    };
    const filteredStudents = tierFilter === 'all' ? students : students.filter(s => s.tier === tierFilter);
    const reviewRoute = isAdmin ? '#/a-reviews' : '#/t-reviews';

    const studentRowsHtml = filteredStudents.length
      ? filteredStudents.map(s => `
          <tr>
            <td class="mono">#${s.rank}</td>
            <td><b>${escHtml(s.username)}</b></td>
            <td><span class="tier-badge tier-${escHtml(s.tier)}">${escHtml(s.tier_label)}</span></td>
            <td>${s.attempted_count} / ${s.total_questions} <small style="color:var(--text-3)">(${s.submission_count}次提交)</small></td>
            <td><b>${s.avg_mastery}%</b>${s.avg_published_score !== null ? ` <small style="color:var(--text-3)">(出分 ${s.avg_published_score})</small>` : ''}</td>
            <td><span class="zhs-edge-val ${s.edge_mastery < 70 ? 'low' : 'ok'}">${s.edge_mastery}%</span></td>
            <td>
              <div class="zhs-tag-row">
                ${(s.tags || []).map(tg => `<span class="zhs-mini-tag">${escHtml(tg)}</span>`).join('')}
              </div>
            </td>
            <td class="zhs-tip-cell">${escHtml(s.ai_intervention_tip)}</td>
            <td>
              ${s.latest_pending_review_id
                ? `<a class="link" href="${reviewRoute}?rid=${encodeURIComponent(s.latest_pending_review_id)}">去复核 (${s.pending_review_count}) →</a>`
                : `<button type="button" class="link" data-portrait-search-student="${escHtml(s.username)}">查看复核记录</button>`}
            </td>
          </tr>`).join('')
      : `<tr><td colspan="9" style="text-align:center;padding:28px;color:var(--text-3)">当前分层筛选下暂无学生记录</td></tr>`;

    return `
      <div class="zhs-role-banner teacher">
        <div class="zhs-role-banner-left">
          <span class="zhs-role-pill teacher">${isAdmin ? '管理员全局学情监管' : '教师端专属决策视图'}</span>
          <span><b>班级 AI 学情画像</b> · 学生端不可见（聚合全班隐藏边界用例失分归因、知识模块薄弱点与个体分层预警名单）</span>
        </div>
        <div class="zhs-toolbar-inline">
          <label for="portraitClassSelect">目标班级：</label>
          <select id="portraitClassSelect" class="zhs-class-select">${classOptionsHtml}</select>
          <button type="button" class="zhs-refresh-btn dark" data-refresh-class-ai ${refreshing ? 'disabled' : ''}>
            ${refreshing ? 'AI 生成中…' : '✦ 刷新班级 AI 画像报告'}
          </button>
        </div>
      </div>

      <!-- 6 张智慧树风格低饱和粉彩 KPI 卡片 -->
      <div class="zhs-pastel-kpis">
        <div class="zhs-pkpi p-indigo">
          <span>班级平均掌握度</span>
          <b>${kpis.avg_mastery ?? 0}%</b>
          <em>活跃学生 ${scope.active_student_count ?? 0}/${scope.student_count ?? 0} 人</em>
        </div>
        <div class="zhs-pkpi p-blue">
          <span>任务参与覆盖率</span>
          <b>${kpis.submission_coverage ?? 0}%</b>
          <em>已发布 ${scope.published_task_count ?? 0} 项任务</em>
        </div>
        <div class="zhs-pkpi p-emerald">
          <span>班级已出分均分</span>
          <b>${kpis.avg_published_score !== null && kpis.avg_published_score !== undefined ? `${kpis.avg_published_score}分` : '待出分'}</b>
          <em>累计提交 ${scope.total_submissions ?? 0} 份代码</em>
        </div>
        <div class="zhs-pkpi p-amber">
          <span>隐藏边界通过率</span>
          <b>${kpis.hidden_edge_pass_rate ?? 0}%</b>
          <em>教师专属隐藏测试集诊断</em>
        </div>
        <div class="zhs-pkpi p-rose">
          <span>智能预警关注人数</span>
          <b>${kpis.risk_student_count ?? 0} 人</b>
          <em>含重点预警与待巩固学生</em>
        </div>
        <div class="zhs-pkpi p-cyan">
          <span>教师复核完成率</span>
          <b>${kpis.review_completion_rate ?? 100}%</b>
          <em>当前待复核 ${scope.pending_reviews ?? 0} 份</em>
        </div>
      </div>

      <div class="zhs-two-col">
        <!-- 左卡：班级五维能力达成雷达 + 成绩分布柱状图 -->
        <section class="zhs-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar"><h3>班级能力达成与成绩段分布</h3></div>
            <span class="zhs-sub-note">${escHtml(scope.class_name || '')}</span>
          </div>
          <div class="zhs-class-charts-split">
            <div class="zhs-radar-wrap compact">
              ${buildRadarSvg(data.class_radar || [], { dual: false })}
            </div>
            <div class="zhs-hist-box">
              <h4>全班学情档位人数分布</h4>
              <div class="zhs-bar-chart">${histHtml}</div>
            </div>
          </div>
        </section>

        <!-- 右卡：淡蓝-淡紫渐变 AI 班级学情诊断与教学干预建议 -->
        <section class="zhs-card zhs-ai-report-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar ai">
              <span class="zhs-spark">✦</span>
              <h3>AI 班级学情诊断与课堂讲评建议</h3>
            </div>
            <span class="zhs-time">生成时间：${escHtml(fmtShortTime(report.updated_at))}</span>
          </div>

          <div class="zhs-ai-sections">
            <div class="zhs-ai-sec">
              <h4><i class="b-dot indigo"></i>班级整体学情综述</h4>
              <p>${escHtml(report.class_overview || '')}</p>
            </div>
            <div class="zhs-ai-sec">
              <h4><i class="b-dot coral"></i>共性薄弱点与隐藏用例失分归因</h4>
              <ul>${(report.common_weaknesses || []).map(x => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
            <div class="zhs-ai-sec">
              <h4><i class="b-dot emerald"></i>下节课重点讲评与分层教学干预建议</h4>
              <ul>${(report.teaching_suggestions || []).map(x => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
          </div>
        </section>
      </div>

      <!-- 第三行：全班高频错误归因分布 + 五大模块班级热力矩阵 -->
      <div class="zhs-two-col" style="margin-top:20px">
        <section class="zhs-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar"><h3>全班高频失分错因归因</h3></div>
            <span class="zhs-sub-note">基于沙箱日志与 AI 量规初评自动聚合</span>
          </div>
          <div class="zhs-err-layout">
            <div class="zhs-err-donut">
              ${buildDonutSvg(errDonutSegs, String(totalErrCount), '失分样本人次')}
            </div>
            <div class="zhs-err-list">${errBarsHtml}</div>
          </div>
        </section>

        <section class="zhs-card">
          <div class="zhs-card-head">
            <div class="zhs-title-bar"><h3>五大课程模块掌握度热力矩阵</h3></div>
            <span class="zhs-sub-note">点击任意题目色块可查看该题全班提交代码</span>
          </div>
          <div class="zhs-heatmap-wrap compact">${modMatrixHtml}</div>
        </section>
      </div>

      <!-- 第四行：学生分层学情画像与智能预警名单 -->
      <section class="zhs-card" style="margin-top:20px">
        <div class="zhs-card-head" style="flex-wrap:wrap;gap:12px">
          <div>
            <div class="zhs-title-bar"><h3>学生个体学情画像与智能预警分层名单</h3></div>
            <p class="zhs-sub-note" style="margin-top:4px">按综合掌握度与隐藏边界达成率自动分层，辅助教师开展精准答疑与差异化复核</p>
          </div>
          <div class="t-filter-row" role="group" aria-label="按预警等级筛选学生画像">
            <button type="button" class="t-filter-btn ${tierFilter === 'all' ? 'active' : ''}" data-portrait-tier="all">全部学生 (${tierCounts.all})</button>
            <button type="button" class="t-filter-btn ${tierFilter === 'red' ? 'active' : ''}" data-portrait-tier="red">重点预警 (${tierCounts.red})</button>
            <button type="button" class="t-filter-btn ${tierFilter === 'yellow' ? 'active' : ''}" data-portrait-tier="yellow">待巩固 (${tierCounts.yellow})</button>
            <button type="button" class="t-filter-btn ${tierFilter === 'green' ? 'active' : ''}" data-portrait-tier="green">稳健领跑 (${tierCounts.green})</button>
          </div>
        </div>

        <div class="table-scroll" tabindex="0" role="region" aria-label="班级学生学情画像明细表">
          <table class="clean-table zhs-portrait-table">
            <thead>
              <tr>
                <th>排名</th>
                <th>学生账号</th>
                <th>学情分层</th>
                <th>任务进度</th>
                <th>平均掌握度</th>
                <th>隐藏边界</th>
                <th>个体错因与特征标签</th>
                <th>AI 教学干预建议</th>
                <th>协同操作</th>
              </tr>
            </thead>
            <tbody>${studentRowsHtml}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  global.AnalyticsUI = {
    renderStudentEvaluationHtml,
    renderClassPortraitHtml,
  };
})(typeof window !== 'undefined' ? window : globalThis);
