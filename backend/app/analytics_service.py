from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .ai_service import _call_deepseek, _strip_json_fence
from .config import settings
from .models import (
    ClassGroup,
    ClassStudent,
    Question,
    Submission,
    SubmissionReview,
    User,
    utcnow,
)

KNOWLEDGE_MODULES: list[dict[str, Any]] = [
    {
        "key": "m1_expr",
        "code": "知识模块 1",
        "name": "表达式与数值计算",
        "doc": "01-表达式与类型.md",
        "entry_points": {"ticket_total", "reading_minutes", "split_seconds"},
        "keywords": ("票", "时长", "秒", "整除", "取余", "运算", "表达式", "温度转换", "金额", "均值"),
    },
    {
        "key": "m2_str_branch",
        "code": "知识模块 2",
        "name": "字符串与分支逻辑",
        "doc": "02-字符串与分支.md",
        "entry_points": {"score_band", "temperature_band", "clean_tag", "normalize_tag", "is_palindrome"},
        "keywords": ("等级", "区间", "标签", "回文", "字符串", "分支", "判断", "清洗", "大小写", "切片"),
    },
    {
        "key": "m3_loop_coll",
        "code": "知识模块 3",
        "name": "循环与列表字典",
        "doc": "03-循环与列表字典.md",
        "entry_points": {"sum_positive", "count_even", "running_totals", "word_frequencies", "count_submissions"},
        "keywords": ("列表", "正整数", "偶数", "累计", "频次", "字典", "统计", "遍历", "循环", "去重", "求和"),
    },
    {
        "key": "m4_func_comb",
        "code": "知识模块 4",
        "name": "函数封装与区间组合",
        "doc": "04-函数定义与返回值.md",
        "entry_points": {"longest_streak", "first_pair", "merge_slots"},
        "keywords": ("连续", "组合", "合并", "预约", "时段", "排序", "多参", "筛选", "函数", "filter"),
    },
    {
        "key": "m5_edge_adv",
        "code": "知识模块 5",
        "name": "复杂边界与算法进阶",
        "doc": "05-常见报错与边界检查.md",
        "entry_points": {"count_target_segments"},
        "keywords": ("片段", "目标和", "进阶", "边界", "异常", "滑动", "前缀", "子数组"),
    },
]


def classify_question_module(q: Question) -> dict[str, Any]:
    ep = (q.entry_point or "").strip()
    for m in KNOWLEDGE_MODULES:
        if ep and ep in m["entry_points"]:
            return m
    blob = f"{q.title} {q.description} {q.requirement} {ep}".lower()
    best_mod = KNOWLEDGE_MODULES[2]
    best_hits = 0
    for m in KNOWLEDGE_MODULES:
        hits = sum(1 for kw in m["keywords"] if kw.lower() in blob)
        if hits > best_hits:
            best_hits = hits
            best_mod = m
    return best_mod


def _parse_criteria(rev: SubmissionReview | None) -> list[dict[str, Any]]:
    if not rev or not rev.criterion_scores_json:
        return []
    try:
        raw = json.loads(rev.criterion_scores_json)
        return raw if isinstance(raw, list) else []
    except Exception:
        return []


def _effective_score_pct(sub: Submission, max_score: float) -> float:
    denom = max(1.0, float(max_score or 100.0))
    rev = sub.review
    if rev and rev.status == "published" and rev.final_score is not None:
        return max(0.0, min(100.0, (float(rev.final_score) / denom) * 100.0))
    if rev and rev.ai_suggested_score is not None:
        return max(0.0, min(100.0, (float(rev.ai_suggested_score) / denom) * 100.0))
    return max(0.0, min(100.0, (float(sub.test_score or 0.0) / denom) * 100.0))


def classify_submission_error(sub: Submission) -> str | None:
    """将未满分的提交归因到五大典型教学错误类型；若已满分无缺陷则返回 None。"""
    q_max = float(sub.question.max_score if sub.question else 100.0) or 100.0
    pct = _effective_score_pct(sub, q_max)
    log = (sub.test_log or "")
    rev = sub.review
    issues = f"{rev.ai_issues if rev else ''} {rev.ai_logic_analysis if rev else ''} {rev.warning_message if rev else ''}"
    combined = f"{log}\n{issues}"

    if "禁止" in combined or "安全" in combined or "Timeout" in combined or "超时" in combined or "死循环" in combined:
        return "timeout_or_security"
    if "SyntaxError" in combined or "IndentationError" in combined or "语法错误" in combined or "冒号" in combined:
        return "syntax_error"
    if "返回 None" in combined or "返回值为 None" in combined or ("print" in combined and "return" in combined and pct < 50):
        return "return_none_error"
    if pct >= 98.0:
        return None
    if "隐藏" in combined or "边界" in combined or ("公开" in log and "通过" in log and pct >= 45.0):
        return "hidden_edge_miss"
    return "logic_deviation"


ERROR_CATALOG: dict[str, dict[str, str]] = {
    "hidden_edge_miss": {
        "key": "hidden_edge_miss",
        "label": "隐藏边界条件遗漏",
        "short": "边界易漏",
        "color": "#f59e0b",
        "desc": "公开样例通过，但空输入、0、负数或区间端点等隐藏边界用例失分",
    },
    "return_none_error": {
        "key": "return_none_error",
        "label": "返回值规范错误 (print代return)",
        "short": "print代return",
        "color": "#fb7185",
        "desc": "函数末尾仅使用 print 打印到终端而未写 return，导致判题器收到 None",
    },
    "syntax_error": {
        "key": "syntax_error",
        "label": "语法与缩进报错",
        "short": "语法缩进",
        "color": "#ef4444",
        "desc": "def 缺少冒号、括号不匹配或缩进层级错误导致代码无法解析执行",
    },
    "timeout_or_security": {
        "key": "timeout_or_security",
        "label": "死循环超时或受限调用",
        "short": "超时/受限",
        "color": "#8b5cf6",
        "desc": "while 循环缺少终止条件触发沙箱超时，或导入了题目禁止的系统模块",
    },
    "logic_deviation": {
        "key": "logic_deviation",
        "label": "核心算法逻辑偏差",
        "short": "逻辑偏差",
        "color": "#3b82f6",
        "desc": "主体计算公式、分支条件或累加逻辑与题面要求不一致",
    },
}


MIN_CONFIRMED_FOR_RANK = 3


def _parse_q_target_class_ids(q: Question) -> list[int]:
    raw = getattr(q, "target_class_ids_json", "[]") or "[]"
    try:
        arr = json.loads(raw)
        if not isinstance(arr, list):
            return []
        return sorted({int(x) for x in arr if isinstance(x, int) or (isinstance(x, str) and x.isdigit())})
    except Exception:
        return []


def _filter_questions_for_class_ids(questions: list[Question], class_ids: set[int] | None) -> list[Question]:
    if class_ids is None:
        return list(questions)
    out: list[Question] = []
    for q in questions:
        targets = _parse_q_target_class_ids(q)
        if not targets or bool(class_ids & set(targets)):
            out.append(q)
    return out


def _compute_student_metrics(
    student: User,
    published_questions: list[Question],
    student_subs: list[Submission],
) -> dict[str, Any]:
    total_q = len(published_questions)
    published_q_ids = {q.id for q in published_questions}
    subs_by_q: dict[int, list[Submission]] = {}
    for s in sorted(student_subs, key=lambda x: (x.created_at, x.id), reverse=True):
        subs_by_q.setdefault(s.question_id, []).append(s)

    attempted_q = 0
    passed_q = 0
    published_scores: list[float] = []
    archived_published_records: list[dict[str, Any]] = []
    ambiguous_published_records: list[dict[str, Any]] = []
    effective_pcts: list[float] = []
    logic_ratios: list[float] = []
    edge_ratios: list[float] = []
    style_ratios: list[float] = []
    improved_revisions = 0
    multi_attempt_tasks = 0
    first_try_pass = 0
    pending_review_count = 0
    latest_pending_review_id: int | None = None
    error_counts: dict[str, int] = {k: 0 for k in ERROR_CATALOG}

    per_question: dict[int, dict[str, Any]] = {}

    for q in published_questions:
        q_subs = subs_by_q.get(q.id, [])
        q_max = float(q.max_score or 100.0)
        if not q_subs:
            per_question[q.id] = {
                "question_id": q.id,
                "title": q.title,
                "entry_point": q.entry_point,
                "max_score": q_max,
                "attempts": 0,
                "mastery": 0,
                "status": "unlearned",
                "status_label": "未学习",
                "published": False,
                "has_pending_resubmission": False,
                "final_score": None,
                "ai_score": None,
                "test_passed": False,
            }
            continue

        attempted_q += 1
        latest = q_subs[0]
        oldest = q_subs[-1]
        pub_subs_for_q = [
            s for s in q_subs if s.review and s.review.status == "published" and s.review.final_score is not None
        ]
        latest_pub_sub = pub_subs_for_q[0] if pub_subs_for_q else None
        if len(pub_subs_for_q) > 1:
            ambiguous_published_records.append(
                {
                    "student_id": student.id,
                    "username": student.username,
                    "question_id": q.id,
                    "question_title": q.title,
                    "effective_submission_id": latest_pub_sub.id if latest_pub_sub else None,
                    "effective_score": latest_pub_sub.review.final_score if (latest_pub_sub and latest_pub_sub.review) else None,
                    "published_records": [
                        {
                            "submission_id": ps.id,
                            "review_id": ps.review.id if ps.review else None,
                            "final_score": ps.review.final_score if ps.review else None,
                            "reviewer_id": ps.review.reviewer_id if ps.review else None,
                            "reviewed_at": ps.review.reviewed_at.isoformat() if (ps.review and ps.review.reviewed_at) else "",
                            "is_effective": bool(latest_pub_sub and ps.id == latest_pub_sub.id),
                        }
                        for ps in pub_subs_for_q
                    ],
                }
            )
        is_pub = latest_pub_sub is not None
        latest_rev = latest.review
        has_pending_latest = bool(latest_rev and latest_rev.status != "published")
        if has_pending_latest and latest_rev:
            pending_review_count += 1
            if latest_pending_review_id is None:
                latest_pending_review_id = latest_rev.id

        test_passed = any(float(s.test_score or 0.0) >= max(1.0, q_max) - 1e-6 for s in q_subs)
        if test_passed:
            passed_q += 1

        # 已确认成绩独立保护：有教师确认分时，不被新提交的待审稿覆盖
        if is_pub and latest_pub_sub and latest_pub_sub.review and latest_pub_sub.review.final_score is not None:
            pub_pct = (float(latest_pub_sub.review.final_score) / max(1.0, q_max)) * 100.0
            published_scores.append(pub_pct)
            eff_pct = round(max(0.0, min(100.0, pub_pct)), 1)
            anchor_rev = latest_pub_sub.review
        else:
            eff_pct = round(_effective_score_pct(latest, q_max), 1)
            anchor_rev = latest_rev

        effective_pcts.append(eff_pct)

        if len(q_subs) > 1:
            multi_attempt_tasks += 1
            if _effective_score_pct(latest, q_max) > _effective_score_pct(oldest, q_max) + 1.0:
                improved_revisions += 1
        if _effective_score_pct(oldest, q_max) >= 90.0:
            first_try_pass += 1

        # 分项评分比例提取（logic / edge / style）
        crits = _parse_criteria(anchor_rev)
        if crits:
            for idx, c in enumerate(crits):
                c_max = float(c.get("max_score") or 0.0)
                c_val = float(c.get("score") or 0.0)
                if c_max <= 0:
                    continue
                ratio = max(0.0, min(1.0, c_val / c_max)) * 100.0
                cname = str(c.get("criterion") or "")
                if "边界" in cname or idx == 1:
                    edge_ratios.append(ratio)
                elif "规范" in cname or "可读" in cname or idx == 2:
                    style_ratios.append(ratio)
                else:
                    logic_ratios.append(ratio)
        else:
            logic_ratios.append(eff_pct)
            edge_ratios.append(eff_pct if eff_pct >= 95 else max(0.0, eff_pct - 15.0))
            style_ratios.append(92.0 if eff_pct >= 60 else 55.0)

        # 统计所有历史提交中的错因，捕捉学习过程中的真实痛点
        for hist_sub in q_subs:
            err_key = classify_submission_error(hist_sub)
            if err_key:
                error_counts[err_key] = error_counts.get(err_key, 0) + 1

        if eff_pct >= 85.0:
            st, st_lbl = "good", "掌握较好" if is_pub else "待复核"
        elif eff_pct >= 60.0:
            st, st_lbl = "medium", "待巩固"
        else:
            st, st_lbl = "weak", "薄弱点"

        per_question[q.id] = {
            "question_id": q.id,
            "title": q.title,
            "entry_point": q.entry_point,
            "max_score": q_max,
            "attempts": len(q_subs),
            "mastery": round(eff_pct),
            "status": st,
            "status_label": st_lbl,
            "published": is_pub,
            "has_pending_resubmission": has_pending_latest,
            "final_score": latest_pub_sub.review.final_score if (is_pub and latest_pub_sub and latest_pub_sub.review) else None,
            "ai_score": latest_rev.ai_suggested_score if latest_rev else None,
            "test_passed": test_passed,
        }

    # 关题/归档保护：即使题目已关闭，历史上教师已确认发布的成绩仍保留并计入已确认均分
    for qid, q_subs in subs_by_q.items():
        if qid in published_q_ids:
            continue
        arch_pub = next(
            (s for s in q_subs if s.review and s.review.status == "published" and s.review.final_score is not None),
            None,
        )
        if not arch_pub or not arch_pub.review:
            continue
        q_obj = arch_pub.question
        q_max = float(q_obj.max_score) if (q_obj and q_obj.max_score) else 100.0
        pub_pct = (float(arch_pub.review.final_score) / max(1.0, q_max)) * 100.0
        published_scores.append(pub_pct)
        archived_published_records.append(
            {
                "question_id": qid,
                "title": q_obj.title if q_obj else f"已归档题目 #{qid}",
                "status": q_obj.status if q_obj else "closed",
                "final_score": arch_pub.review.final_score,
                "max_score": q_max,
            }
        )

    coverage_dim = round((attempted_q / total_q) * 100.0) if total_q else 0
    logic_dim = round(sum(logic_ratios) / len(logic_ratios)) if logic_ratios else 0
    edge_dim = round(sum(edge_ratios) / len(edge_ratios)) if edge_ratios else 0
    style_dim = round(sum(style_ratios) / len(style_ratios)) if style_ratios else 0
    if attempted_q == 0:
        refine_dim = 0
    elif multi_attempt_tasks > 0:
        refine_dim = min(100, round(62 + (improved_revisions / multi_attempt_tasks) * 38))
    else:
        refine_dim = min(100, round(75 + (first_try_pass / max(1, attempted_q)) * 20))

    avg_attempted_mastery = round(sum(effective_pcts) / len(effective_pcts), 1) if effective_pcts else 0.0
    avg_published_score = round(sum(published_scores) / len(published_scores), 1) if published_scores else None
    sufficient_evidence = len(published_scores) >= MIN_CONFIRMED_FOR_RANK
    composite = round(
        coverage_dim * 0.22
        + logic_dim * 0.28
        + edge_dim * 0.24
        + style_dim * 0.14
        + refine_dim * 0.12
    )

    return {
        "student_id": student.id,
        "username": student.username,
        "attempted_count": attempted_q,
        "passed_count": passed_q,
        "total_questions": total_q,
        "submission_count": len(student_subs),
        "published_count": len(published_scores),
        "archived_published_count": len(archived_published_records),
        "archived_published_records": archived_published_records,
        "ambiguous_published_records": ambiguous_published_records,
        "sufficient_evidence": sufficient_evidence,
        "pending_review_count": pending_review_count,
        "latest_pending_review_id": latest_pending_review_id,
        "avg_mastery": avg_attempted_mastery,
        "avg_published_score": avg_published_score,
        "first_try_pass_rate": round((first_try_pass / attempted_q) * 100) if attempted_q else 0,
        "improved_revisions": improved_revisions,
        "dimensions": {
            "coverage": coverage_dim,
            "logic": logic_dim,
            "edge": edge_dim,
            "style": style_dim,
            "refinement": refine_dim,
        },
        "composite_score": composite,
        "error_counts": error_counts,
        "per_question": per_question,
    }


async def build_student_evaluation(
    db: Session,
    student: User,
    refresh_ai: bool = False,
) -> dict[str, Any]:
    """构建给学生本人看的「学习情况 AI 评价与知识点掌握度画像」（班级对比严格匿名脱敏）。"""
    published_qs = db.scalars(
        select(Question)
        .options(selectinload(Question.rubrics))
        .where(Question.status == "published")
        .order_by(Question.id.asc())
    ).all()

    # 查找学生所属班级与同班同学（无班级时对比全站学生平均，仅输出均值与名次，绝不泄露他人名单与代码）
    stu_class_links = db.scalars(select(ClassStudent).where(ClassStudent.student_id == student.id)).all()
    stu_class_ids = {lk.class_id for lk in stu_class_links}
    cls_link = stu_class_links[0] if stu_class_links else None
    cls_obj = db.get(ClassGroup, cls_link.class_id) if cls_link else None
    published_qs = _filter_questions_for_class_ids(published_qs, stu_class_ids)
    if cls_obj:
        peer_ids = list(
            db.scalars(select(ClassStudent.student_id).where(ClassStudent.class_id == cls_obj.id)).all()
        )
        peers = db.scalars(select(User).where(User.id.in_(peer_ids), User.role == "student")).all()
    else:
        peers = db.scalars(select(User).where(User.role == "student")).all()
    if not any(p.id == student.id for p in peers):
        peers = [student, *peers]

    peer_id_list = [p.id for p in peers]
    all_subs = db.scalars(
        select(Submission)
        .options(selectinload(Submission.review), selectinload(Submission.question))
        .where(Submission.student_id.in_(peer_id_list))
        .order_by(Submission.id.desc())
    ).all()
    subs_by_stu: dict[int, list[Submission]] = {pid: [] for pid in peer_id_list}
    for s in all_subs:
        subs_by_stu.setdefault(s.student_id, []).append(s)

    peer_metrics = [_compute_student_metrics(p, published_qs, subs_by_stu.get(p.id, [])) for p in peers]
    me_m = next(m for m in peer_metrics if m["student_id"] == student.id)

    # 按综合指数计算班级匿名名次（仅在已确认样本数达标时公开排名）
    sorted_peers = sorted(peer_metrics, key=lambda x: (x["composite_score"], x["avg_mastery"]), reverse=True)
    raw_rank = next((i + 1 for i, m in enumerate(sorted_peers) if m["student_id"] == student.id), 1)
    peer_cnt = max(1, len(peer_metrics))
    my_rank = raw_rank if me_m["sufficient_evidence"] else None

    def _avg_dim(k: str) -> int:
        return round(sum(m["dimensions"][k] for m in peer_metrics) / peer_cnt)

    radar_axes = [
        {"key": "coverage", "label": "任务覆盖进度", "personal": me_m["dimensions"]["coverage"], "class_avg": _avg_dim("coverage")},
        {"key": "logic", "label": "核心逻辑达成", "personal": me_m["dimensions"]["logic"], "class_avg": _avg_dim("logic")},
        {"key": "edge", "label": "边界与鲁棒性", "personal": me_m["dimensions"]["edge"], "class_avg": _avg_dim("edge")},
        {"key": "style", "label": "代码规范质量", "personal": me_m["dimensions"]["style"], "class_avg": _avg_dim("style")},
        {"key": "refinement", "label": "订正与进阶力", "personal": me_m["dimensions"]["refinement"], "class_avg": _avg_dim("refinement")},
    ]

    comp = me_m["composite_score"]
    if not me_m["sufficient_evidence"]:
        grade_level, grade_tone = f"样本不足（已确认 {me_m['published_count']} 题）", "info"
    elif comp >= 85:
        grade_level, grade_tone = "优秀", "good"
    elif comp >= 70:
        grade_level, grade_tone = "良好", "info"
    elif comp >= 50:
        grade_level, grade_tone = "待巩固", "warn"
    else:
        grade_level, grade_tone = "需加强", "weak"

    # 构建五大知识模块热力矩阵与环形占比
    counts = {"good": 0, "medium": 0, "weak": 0, "unlearned": 0}
    modules_payload: list[dict[str, Any]] = []
    mod_buckets: dict[str, list[dict[str, Any]]] = {m["key"]: [] for m in KNOWLEDGE_MODULES}

    for q in published_qs:
        m = classify_question_module(q)
        cell = me_m["per_question"][q.id]
        counts[cell["status"]] += 1
        mod_buckets[m["key"]].append(cell)

    for m in KNOWLEDGE_MODULES:
        cells = mod_buckets[m["key"]]
        attempted_cells = [c for c in cells if c["attempts"] > 0]
        mod_mastery = round(sum(c["mastery"] for c in attempted_cells) / len(attempted_cells)) if attempted_cells else 0
        modules_payload.append(
            {
                "key": m["key"],
                "code": m["code"],
                "name": m["name"],
                "doc": m["doc"],
                "task_count": len(cells),
                "attempted_count": len(attempted_cells),
                "module_mastery": mod_mastery,
                "items": cells,
            }
        )

    all_cells = list(me_m["per_question"].values())
    attempted_all = [c for c in all_cells if c["attempts"] > 0]
    top_mastered = sorted(attempted_all, key=lambda c: (c["mastery"], c["attempts"]), reverse=True)[:4]
    weak_candidates = sorted(
        [c for c in all_cells if c["status"] in {"weak", "medium", "unlearned"}],
        key=lambda c: (0 if c["status"] == "weak" else (1 if c["status"] == "medium" else 2), c["mastery"]),
    )[:4]

    # 3 枚智慧树风格成就徽章
    badges = [
        {
            "title": "知识探索先锋",
            "en": "Knowledge Explorer",
            "unlocked": me_m["attempted_count"] >= 3,
            "desc": f"已参与 {me_m['attempted_count']}/{me_m['total_questions']} 项课程编程任务",
        },
        {
            "title": "边界守护达人",
            "en": "Boundary Guardian",
            "unlocked": me_m["dimensions"]["edge"] >= 80 and me_m["attempted_count"] >= 2,
            "desc": f"边界与异常处理达成度 {me_m['dimensions']['edge']}%",
        },
        {
            "title": "规范代码工匠",
            "en": "Clean Code Artisan",
            "unlocked": me_m["dimensions"]["style"] >= 85 and me_m["attempted_count"] >= 1,
            "desc": f"函数签名与返回规范达成度 {me_m['dimensions']['style']}%",
        },
    ]

    # 生成三段式 AI 学习情况评价报告（支持规则引擎秒出 + 可选 DeepSeek 实时刷新）
    ai_diagnosis = await _synthesize_student_ai_report(
        student=student,
        class_name=cls_obj.name if cls_obj else "当前教学班",
        me_m=me_m,
        my_rank=my_rank,
        peer_cnt=peer_cnt,
        modules_payload=modules_payload,
        weak_candidates=weak_candidates,
        refresh_ai=refresh_ai,
    )

    total_q = max(1, len(published_qs))
    return {
        "student_info": {
            "id": student.id,
            "username": student.username,
            "class_name": cls_obj.name if cls_obj else "未分配班级",
            "term": cls_obj.term if cls_obj else "2026 秋冬学期",
            "rank_in_class": my_rank,
            "class_size": peer_cnt,
            "updated_at": utcnow().isoformat(),
        },
        "badges": badges,
        "radar": {
            "composite_score": comp,
            "grade_level": grade_level,
            "grade_tone": grade_tone,
            "axes": radar_axes,
        },
        "mastery_overview": {
            "total_points": len(published_qs),
            "attempted_points": me_m["attempted_count"],
            "passed_points": me_m["passed_count"],
            "published_count": me_m["published_count"],
            "pending_review_count": me_m["pending_review_count"],
            "sufficient_evidence": me_m["sufficient_evidence"],
            "archived_published_records": me_m["archived_published_records"],
            "ambiguous_published_records": me_m["ambiguous_published_records"],
            "average_mastery": round(me_m["avg_mastery"]),
            "avg_published_score": me_m["avg_published_score"],
            "submission_count": me_m["submission_count"],
            "counts": counts,
            "ratios": {
                "good": round(counts["good"] / total_q * 100, 1),
                "medium": round(counts["medium"] / total_q * 100, 1),
                "weak": round(counts["weak"] / total_q * 100, 1),
                "unlearned": round(counts["unlearned"] / total_q * 100, 1),
            },
            "modules": modules_payload,
            "top_mastered": top_mastered,
            "top_to_strengthen": weak_candidates,
        },
        "ai_diagnosis": ai_diagnosis,
    }


async def _synthesize_student_ai_report(
    student: User,
    class_name: str,
    me_m: dict[str, Any],
    my_rank: int,
    peer_cnt: int,
    modules_payload: list[dict[str, Any]],
    weak_candidates: list[dict[str, Any]],
    refresh_ai: bool,
) -> dict[str, Any]:
    att = me_m["attempted_count"]
    tot = me_m["total_questions"]
    dims = me_m["dimensions"]

    # 归纳高频错因
    active_errs = sorted(
        [(k, cnt) for k, cnt in me_m["error_counts"].items() if cnt > 0],
        key=lambda x: x[1],
        reverse=True,
    )

    if att == 0:
        overall = (
            f"{student.username} 同学你好！当前你在「{class_name}」尚未提交编程任务（课程共发布 {tot} 项任务）。"
            "完成首次代码提交后，系统将自动结合沙箱评测与评分量规为你生成五维能力画像与错因诊断。"
        )
        issues = ["当前任务覆盖率为 0%，尚未建立代码沙箱实测样本。"]
        strengths = ["课程知识库 5 篇配套讲义与 Pyodide 浏览器试运行环境已为你就绪。"]
        next_steps = [
            "建议先从《模块 1 · 表达式与数值计算》或《【入门】累计正整数》入手，在工作台点击「运行样例」体验实时反馈。"
        ]
    else:
        score_str = f"，教师已确认均分 {me_m['avg_published_score']} 分" if me_m["avg_published_score"] is not None else "，暂无教师确认分"
        rank_str = f"（班级综合排名 {my_rank}/{peer_cnt}）" if my_rank is not None else f"（已确认 {me_m['published_count']} 题，满 {MIN_CONFIRMED_FOR_RANK} 题后启用班级排名）"
        overall = (
            f"截至当前，你已尝试 {att}/{tot} 项课程编程任务（机测通过 {me_m['passed_count']} 项、教师已确认 {me_m['published_count']} 项、待复核 {me_m['pending_review_count']} 项，累计提交 {me_m['submission_count']} 次），"
            f"练习过程平均掌握度 {round(me_m['avg_mastery'])}%{score_str}，"
            f"综合学情参考指数 {me_m['composite_score']} 分{rank_str}。"
        )
        issues = []
        for err_key, cnt in active_errs[:2]:
            meta = ERROR_CATALOG[err_key]
            issues.append(f"历史提交中出现 {cnt} 次「{meta['label']}」：{meta['desc']}。")
        if dims["edge"] < 80:
            issues.append(f"「边界与鲁棒性」维度当前为 {dims['edge']}%，低于常规逻辑得分，需重点留意空列表、0 与负数输入。")
        if att < tot:
            unlearned_mods = [m["name"] for m in modules_payload if m["attempted_count"] < m["task_count"]]
            if unlearned_mods:
                issues.append(f"仍有 {tot - att} 项已发布任务待攻克，主要分布在「{'、'.join(unlearned_mods[:2])}」。")
        if not issues:
            issues.append("目前已提交任务未发现明显逻辑或边界短板，建议继续挑战高阶综合题检验稳定性。")

        strengths = []
        best_mods = sorted([m for m in modules_payload if m["attempted_count"] > 0], key=lambda x: x["module_mastery"], reverse=True)
        if best_mods:
            strengths.append(f"「{best_mods[0]['name']}」模块表现突出，模块平均掌握度达 {best_mods[0]['module_mastery']}%。")
        if dims["style"] >= 85:
            strengths.append(f"代码规范习惯优秀（{dims['style']}%），能够严格保持入口函数签名并规范使用 return 返回计算值。")
        if me_m["improved_revisions"] > 0:
            strengths.append(f"具备良好的调试反思习惯，已有 {me_m['improved_revisions']} 道题在阅读评测反馈后订正提分。")
        if not strengths:
            strengths.append("已迈出动手编程实践的关键一步，坚持结合试运行日志逐步排错即可快速进阶。")

        next_steps = []
        if weak_candidates:
            target_titles = "、".join(f"《{c['title']}》" for c in weak_candidates[:2])
            next_steps.append(f"优先巩固练习：{target_titles}，提交前先在工作台用「运行样例」自测空值与负数边界。")
        if active_errs and active_errs[0][0] in {"hidden_edge_miss", "return_none_error"}:
            doc_hint = "05-常见报错与边界检查.md" if active_errs[0][0] == "hidden_edge_miss" else "04-函数定义与返回值.md"
            next_steps.append(f"建议在答题工作台打开知识库讲义《{doc_hint}》，或使用右侧 AI 辅导的「帮我检查逻辑边界」功能。")
        else:
            next_steps.append("保持节奏推进剩余章节任务，冲刺全模块 90%+ 掌握度。")

    if refresh_ai and settings.deepseek_api_key and att > 0:
        sys_prompt = (
            "你是高校《Python程序设计》AI学情导师。请根据学生的真实编程评测统计数据，生成温和、专业、有针对性的个性化学习情况评价。"
            "严禁编造不存在的数据或泄露隐藏测试用例答案。严格输出 JSON 对象，字段为："
            "overall_summary (字符串，80~130字), key_issues (字符串数组，2~3条), strengths (字符串数组，2条), next_steps (字符串数组，2条)。"
        )
        user_prompt = json.dumps(
            {
                "student": student.username,
                "class_name": class_name,
                "attempted": f"{att}/{tot}",
                "submissions": me_m["submission_count"],
                "avg_mastery": me_m["avg_mastery"],
                "composite_score": me_m["composite_score"],
                "rank": f"{my_rank}/{peer_cnt}",
                "dimensions": dims,
                "error_counts": {ERROR_CATALOG[k]["label"]: v for k, v in active_errs},
                "weak_tasks": [c["title"] for c in weak_candidates[:3]],
            },
            ensure_ascii=False,
        )
        raw = await _call_deepseek(
            [{"role": "system", "content": sys_prompt}, {"role": "user", "content": user_prompt}],
            temperature=0.3,
            json_mode=True,
        )
        if raw:
            try:
                parsed = json.loads(_strip_json_fence(raw))
                if isinstance(parsed.get("overall_summary"), str) and parsed["overall_summary"].strip():
                    return {
                        "overall_summary": parsed["overall_summary"].strip(),
                        "key_issues": [str(x) for x in (parsed.get("key_issues") or issues)][:3],
                        "strengths": [str(x) for x in (parsed.get("strengths") or strengths)][:3],
                        "next_steps": [str(x) for x in (parsed.get("next_steps") or next_steps)][:3],
                        "recommended_tasks": weak_candidates[:3],
                        "generated_by": "deepseek",
                        "updated_at": utcnow().isoformat(),
                    }
            except Exception:
                pass

    return {
        "overall_summary": overall,
        "key_issues": issues[:3],
        "strengths": strengths[:3],
        "next_steps": next_steps[:3],
        "recommended_tasks": weak_candidates[:3],
        "generated_by": "deepseek_rule_hybrid" if settings.deepseek_api_key else "rule_engine",
        "updated_at": utcnow().isoformat(),
    }


async def build_class_portrait(
    db: Session,
    viewer: User,
    class_id: int | None = None,
    refresh_ai: bool = False,
) -> dict[str, Any]:
    """构建仅教师与管理员可见的「班级 AI 学情画像与教学预警决策看板」。"""
    all_classes = db.scalars(select(ClassGroup).options(selectinload(ClassGroup.memberships)).order_by(ClassGroup.id.asc())).all()
    if viewer.role == "teacher":
        visible_classes = [c for c in all_classes if c.teacher_id is None or c.teacher_id == viewer.id] or all_classes
    else:
        visible_classes = all_classes

    teacher_map = {
        u.id: u.username
        for u in db.scalars(select(User).where(User.role.in_(["teacher", "admin"]))).all()
    }

    selected_cls: ClassGroup | None = None
    if class_id is not None:
        selected_cls = next((c for c in visible_classes if c.id == class_id), None)
    elif len(visible_classes) == 1:
        selected_cls = visible_classes[0]

    if selected_cls:
        stu_ids = [m.student_id for m in selected_cls.memberships]
        students = db.scalars(select(User).where(User.id.in_(stu_ids), User.role == "student").order_by(User.id.asc())).all() if stu_ids else []
        scope_name = selected_cls.name
        scope_term = selected_cls.term or "2026 秋冬学期"
        scope_teacher = teacher_map.get(selected_cls.teacher_id or -1, viewer.username)
    else:
        if viewer.role == "teacher" and visible_classes:
            stu_ids = list({m.student_id for c in visible_classes for m in c.memberships})
            students = db.scalars(select(User).where(User.id.in_(stu_ids), User.role == "student").order_by(User.id.asc())).all() if stu_ids else []
            scope_name = "所带全部教学班汇总"
        else:
            students = db.scalars(select(User).where(User.role == "student").order_by(User.id.asc())).all()
            scope_name = "全站学生学情总览"
        scope_term = "2026 秋冬学期"
        scope_teacher = viewer.username

    published_qs = db.scalars(
        select(Question)
        .options(selectinload(Question.rubrics))
        .where(Question.status == "published")
        .order_by(Question.id.asc())
    ).all()
    if selected_cls:
        published_qs = _filter_questions_for_class_ids(published_qs, {selected_cls.id})
    elif viewer.role == "teacher" and visible_classes:
        published_qs = _filter_questions_for_class_ids(published_qs, {c.id for c in visible_classes})

    stu_id_list = [s.id for s in students]
    subs = (
        db.scalars(
            select(Submission)
            .options(selectinload(Submission.review), selectinload(Submission.question))
            .where(Submission.student_id.in_(stu_id_list))
            .order_by(Submission.id.desc())
        ).all()
        if stu_id_list
        else []
    )

    subs_by_stu: dict[int, list[Submission]] = {sid: [] for sid in stu_id_list}
    for s in subs:
        subs_by_stu.setdefault(s.student_id, []).append(s)

    stu_metrics = [_compute_student_metrics(stu, published_qs, subs_by_stu.get(stu.id, [])) for stu in students]
    stu_cnt = len(stu_metrics)
    total_q = len(published_qs)

    # 统计全班错因归因与有效待审数（历史旧稿退出待办计数）
    total_err_counts: dict[str, int] = {k: 0 for k in ERROR_CATALOG}
    reviewed_sub_count = sum(m["published_count"] for m in stu_metrics)
    pending_sub_count = sum(m["pending_review_count"] for m in stu_metrics)
    ambiguous_published_records = [rec for m in stu_metrics for rec in m.get("ambiguous_published_records", [])]
    for s in subs:
        ek = classify_submission_error(s)
        if ek:
            total_err_counts[ek] = total_err_counts.get(ek, 0) + 1

    total_err_sum = sum(total_err_counts.values())
    error_attribution = []
    for k, meta in ERROR_CATALOG.items():
        cnt = total_err_counts.get(k, 0)
        pct = round((cnt / total_err_sum) * 100, 1) if total_err_sum else 0.0
        error_attribution.append(
            {
                "key": k,
                "label": meta["label"],
                "short": meta["short"],
                "color": meta["color"],
                "desc": meta["desc"],
                "count": cnt,
                "percentage": pct,
            }
        )
    error_attribution.sort(key=lambda x: x["count"], reverse=True)

    # 分数段分布（以每位学生综合学情分或已出分均分为基准）
    buckets = [
        {"key": "excellent", "label": "90–100 优秀", "count": 0, "tone": "good"},
        {"key": "good", "label": "75–89 良好", "count": 0, "tone": "info"},
        {"key": "medium", "label": "60–74 待巩固", "count": 0, "tone": "warn"},
        {"key": "risk", "label": "<60 预警帮扶", "count": 0, "tone": "weak"},
        {"key": "inactive", "label": "暂未提交", "count": 0, "tone": "muted"},
    ]
    bucket_map = {b["key"]: b for b in buckets}

    # 分层学生个体画像
    sorted_stu = sorted(stu_metrics, key=lambda m: (m["composite_score"], m["avg_mastery"]), reverse=True)
    student_portraits: list[dict[str, Any]] = []
    risk_student_count = 0

    for idx, m in enumerate(sorted_stu):
        att = m["attempted_count"]
        ref_score = m["avg_published_score"] if m["avg_published_score"] is not None else m["avg_mastery"]
        if att == 0:
            bucket_map["inactive"]["count"] += 1
        elif ref_score >= 90:
            bucket_map["excellent"]["count"] += 1
        elif ref_score >= 75:
            bucket_map["good"]["count"] += 1
        elif ref_score >= 60:
            bucket_map["medium"]["count"] += 1
        else:
            bucket_map["risk"]["count"] += 1

        # 确定教师视角的红/黄/绿学情预警分层
        top_err_pair = max(m["error_counts"].items(), key=lambda x: x[1]) if any(m["error_counts"].values()) else (None, 0)
        top_err_meta = ERROR_CATALOG.get(top_err_pair[0]) if top_err_pair[0] else None

        if att == 0 or m["composite_score"] < 55 or m["avg_mastery"] < 60:
            tier, tier_label = "red", "重点预警"
            risk_student_count += 1
        elif not m["sufficient_evidence"]:
            tier, tier_label = "yellow", f"样本不足（已确认 {m['published_count']} 题）"
        elif m["composite_score"] < 78 or m["dimensions"]["edge"] < 72:
            tier, tier_label = "yellow", "待巩固"
            risk_student_count += 1
        else:
            tier, tier_label = "green", "稳健领跑"

        tags: list[str] = []
        if att == 0:
            tags.append("尚未参与提交")
            tip = "建议课后督促登录完成入门题首次提交，排查环境或语法起步障碍。"
        else:
            if top_err_meta and top_err_pair[1] > 0:
                tags.append(f"{top_err_meta['short']}×{top_err_pair[1]}")
            if m["dimensions"]["edge"] >= 88:
                tags.append("边界严谨")
            if m["improved_revisions"] > 0:
                tags.append(f"订正提分×{m['improved_revisions']}")
            if m["dimensions"]["style"] >= 90:
                tags.append("代码规范")
            if not tags:
                tags.append("常规推进")

            if tier == "red":
                issue_txt = top_err_meta["label"] if top_err_meta else "基础语法与返回逻辑"
                tip = f"存在「{issue_txt}」高频卡点，建议定向复核其提交代码并引导阅读对应讲义。"
            elif tier == "yellow":
                issue_txt = top_err_meta["label"] if top_err_meta else "隐藏边界用例覆盖"
                tip = f"主体思路可行，但在「{issue_txt}」有失分，讲评时建议提醒自测极端输入。"
            else:
                tip = "掌握扎实，可鼓励继续攻克提高/进阶多参数综合题或担任小组互助代表。"

        student_portraits.append(
            {
                "rank": idx + 1,
                "student_id": m["student_id"],
                "username": m["username"],
                "tier": tier,
                "tier_label": tier_label,
                "attempted_count": att,
                "total_questions": total_q,
                "submission_count": m["submission_count"],
                "avg_mastery": round(m["avg_mastery"]),
                "avg_published_score": m["avg_published_score"],
                "edge_mastery": m["dimensions"]["edge"],
                "composite_score": m["composite_score"],
                "pending_review_count": m["pending_review_count"],
                "latest_pending_review_id": m["latest_pending_review_id"],
                "primary_error": top_err_meta["label"] if top_err_meta else "无明显高频缺陷",
                "tags": tags[:3],
                "ai_intervention_tip": tip,
            }
        )

    # 五大知识模块班级掌握度热力矩阵
    module_heatmap: list[dict[str, Any]] = []
    for mod in KNOWLEDGE_MODULES:
        mod_qs = [q for q in published_qs if classify_question_module(q)["key"] == mod["key"]]
        q_cells = []
        for q in mod_qs:
            q_stu_cells = [m["per_question"][q.id] for m in stu_metrics if q.id in m["per_question"]]
            attempted_stu = [c for c in q_stu_cells if c["attempts"] > 0]
            sub_rate = round((len(attempted_stu) / stu_cnt) * 100) if stu_cnt else 0
            avg_m = round(sum(c["mastery"] for c in attempted_stu) / len(attempted_stu)) if attempted_stu else 0
            pass_cnt = sum(1 for c in attempted_stu if c["mastery"] >= 85)
            pass_rate = round((pass_cnt / len(attempted_stu)) * 100) if attempted_stu else 0

            if not attempted_stu:
                focus_tag = "待布置练习"
                tone = "unlearned"
            elif avg_m < 65:
                focus_tag = "共性薄弱点"
                tone = "weak"
            elif avg_m < 85:
                focus_tag = "重点巩固"
                tone = "medium"
            else:
                focus_tag = "掌握良好"
                tone = "good"

            q_cells.append(
                {
                    "question_id": q.id,
                    "title": q.title,
                    "submission_rate": sub_rate,
                    "attempted_students": len(attempted_stu),
                    "avg_mastery": avg_m,
                    "pass_rate": pass_rate,
                    "focus_tag": focus_tag,
                    "tone": tone,
                }
            )

        active_q = [c for c in q_cells if c["attempted_students"] > 0]
        mod_avg = round(sum(c["avg_mastery"] for c in active_q) / len(active_q)) if active_q else 0
        module_heatmap.append(
            {
                "key": mod["key"],
                "code": mod["code"],
                "name": mod["name"],
                "doc": mod["doc"],
                "avg_mastery": mod_avg,
                "tasks": q_cells,
            }
        )

    active_students = [m for m in stu_metrics if m["attempted_count"] > 0]
    avg_class_mastery = round(sum(m["avg_mastery"] for m in active_students) / len(active_students), 1) if active_students else 0.0
    pub_stu_scores = [m["avg_published_score"] for m in stu_metrics if m["avg_published_score"] is not None]
    avg_class_pub_score = round(sum(pub_stu_scores) / len(pub_stu_scores), 1) if pub_stu_scores else None
    avg_coverage = round(sum(m["dimensions"]["coverage"] for m in stu_metrics) / stu_cnt, 1) if stu_cnt else 0.0
    avg_edge = round(sum(m["dimensions"]["edge"] for m in active_students) / len(active_students), 1) if active_students else 0.0
    avg_logic = round(sum(m["dimensions"]["logic"] for m in active_students) / len(active_students), 1) if active_students else 0.0
    avg_style = round(sum(m["dimensions"]["style"] for m in active_students) / len(active_students), 1) if active_students else 0.0
    avg_first_pass = round(sum(m["first_try_pass_rate"] for m in active_students) / len(active_students), 1) if active_students else 0.0
    review_rate = round((reviewed_sub_count / len(subs)) * 100, 1) if subs else 100.0

    class_radar = [
        {"key": "participation", "label": "任务参与覆盖", "value": round(avg_coverage)},
        {"key": "logic", "label": "核心逻辑达成", "value": round(avg_logic)},
        {"key": "edge", "label": "隐藏边界通过", "value": round(avg_edge)},
        {"key": "style", "label": "代码规范质量", "value": round(avg_style)},
        {"key": "first_pass", "label": "首次提交达标", "value": round(avg_first_pass)},
    ]

    ai_teaching_report = await _synthesize_class_ai_report(
        scope_name=scope_name,
        stu_cnt=stu_cnt,
        active_cnt=len(active_students),
        total_subs=len(subs),
        avg_class_mastery=avg_class_mastery,
        avg_edge=avg_edge,
        error_attribution=error_attribution,
        module_heatmap=module_heatmap,
        student_portraits=student_portraits,
        refresh_ai=refresh_ai,
    )

    return {
        "scope_info": {
            "selected_class_id": selected_cls.id if selected_cls else None,
            "class_name": scope_name,
            "term": scope_term,
            "teacher_name": scope_teacher,
            "student_count": stu_cnt,
            "active_student_count": len(active_students),
            "published_task_count": total_q,
            "total_submissions": len(subs),
            "pending_reviews": pending_sub_count,
            "updated_at": utcnow().isoformat(),
        },
        "available_classes": [
            {"id": c.id, "name": c.name, "term": c.term, "student_count": len(c.memberships)}
            for c in visible_classes
        ],
        "kpis": {
            "avg_mastery": avg_class_mastery,
            "submission_coverage": avg_coverage,
            "avg_published_score": avg_class_pub_score,
            "hidden_edge_pass_rate": avg_edge,
            "risk_student_count": risk_student_count,
            "review_completion_rate": review_rate,
        },
        "class_radar": class_radar,
        "score_distribution": buckets,
        "error_attribution": error_attribution,
        "module_heatmap": module_heatmap,
        "student_portraits": student_portraits,
        "ambiguous_published_records": ambiguous_published_records,
        "ai_teaching_report": ai_teaching_report,
    }


async def _synthesize_class_ai_report(
    scope_name: str,
    stu_cnt: int,
    active_cnt: int,
    total_subs: int,
    avg_class_mastery: float,
    avg_edge: float,
    error_attribution: list[dict[str, Any]],
    module_heatmap: list[dict[str, Any]],
    student_portraits: list[dict[str, Any]],
    refresh_ai: bool,
) -> dict[str, Any]:
    top_errs = [e for e in error_attribution if e["count"] > 0][:3]
    red_students = [s for s in student_portraits if s["tier"] == "red"]
    yellow_students = [s for s in student_portraits if s["tier"] == "yellow"]
    weak_tasks = [
        t
        for m in module_heatmap
        for t in m["tasks"]
        if t["attempted_students"] > 0 and t["avg_mastery"] < 82
    ]
    weak_tasks.sort(key=lambda t: t["avg_mastery"])

    if total_subs == 0:
        overview = f"「{scope_name}」当前共有 {stu_cnt} 名在册学生，暂未产生正式代码提交记录。"
        weaknesses = ["尚无沙箱运行与错因样本，待学生提交作业后将自动聚合共性薄弱点。"]
        suggestions = ["建议先在「任务管理」通过 AI 提示词发布入门练习，并提醒学生登录完成课堂实操。"]
    else:
        overview = (
            f"「{scope_name}」共 {stu_cnt} 名学生（{active_cnt} 人已参与实操，累计提交 {total_subs} 份代码），"
            f"班级活跃学生平均掌握度 {avg_class_mastery}%，隐藏边界用例综合通过率 {avg_edge}%。"
            f"当前分层识别出稳健领跑 {sum(1 for s in student_portraits if s['tier'] == 'green')} 人、"
            f"待巩固 {len(yellow_students)} 人、重点预警 {len(red_students)} 人。"
        )
        weaknesses = []
        if top_errs:
            e0 = top_errs[0]
            weaknesses.append(f"头号失分归因为「{e0['label']}」（占非满分提交 {e0['percentage']}%，共 {e0['count']} 人次）：{e0['desc']}。")
        if len(top_errs) >= 2:
            e1 = top_errs[1]
            weaknesses.append(f"次要高频问题为「{e1['label']}」（占 {e1['percentage']}%，共 {e1['count']} 人次），集中出现在初学者函数封装环节。")
        if weak_tasks:
            wt_names = "、".join(f"《{t['title']}》（均分 {t['avg_mastery']}%）" for t in weak_tasks[:2])
            weaknesses.append(f"班级共性薄弱题目集中在 {wt_names}，公开样例与隐藏边界得分存在明显剪刀差。")
        if not weaknesses:
            weaknesses.append("全班已提交任务整体通过率较高，暂未出现大规模语法或死循环阻塞。")

        suggestions = []
        if any(e["key"] == "hidden_edge_miss" for e in top_errs):
            suggestions.append("下节课前 10 分钟建议针对「空列表 `[]`、数值 `0` 与负数混合输入」做现场对比演示，引导学生提交前先自测极端用例。")
        if any(e["key"] == "return_none_error" for e in top_errs):
            suggestions.append("建议结合知识库《04-函数定义与返回值.md》强调 `return` 与 `print` 的本质区别，消除函数返回 `None` 导致的零分失误。")
        if red_students:
            names = "、".join(s["username"] for s in red_students[:3])
            suggestions.append(f"分层干预建议：对 {names} 等 {len(red_students)} 名重点预警学生优先在「待批改复核」中人工点评，并开启课程知识库 AI 辅导辅助其订正重交。")
        else:
            suggestions.append("可利用「AI 提示词出题」基于当前知识库增设一道多参数提高题，保持领跑学生的挑战度。")

    if refresh_ai and settings.deepseek_api_key and total_subs > 0:
        sys_prompt = (
            "你是高校《Python程序设计》课程教学督导与AI学情分析专家。请依据班级真实沙箱评测与复核统计数据，"
            "面向授课教师生成精炼、专业、可直接用于教学改进与向上汇报的《班级AI学情画像诊断与干预建议》。"
            "严格输出 JSON 对象，字段为：class_overview (字符串，90~150字), common_weaknesses (字符串数组，2~3条), teaching_suggestions (字符串数组，2~3条)。"
        )
        user_prompt = json.dumps(
            {
                "scope": scope_name,
                "students": f"{active_cnt}/{stu_cnt}",
                "total_submissions": total_subs,
                "avg_mastery": avg_class_mastery,
                "hidden_edge_pass_rate": avg_edge,
                "top_errors": [{e["label"]: f"{e['count']}次 ({e['percentage']}%)"} for e in top_errs],
                "weak_tasks": [{t["title"]: t["avg_mastery"]} for t in weak_tasks[:3]],
                "red_alert_students": [s["username"] for s in red_students[:4]],
                "yellow_students": [s["username"] for s in yellow_students[:4]],
            },
            ensure_ascii=False,
        )
        raw = await _call_deepseek(
            [{"role": "system", "content": sys_prompt}, {"role": "user", "content": user_prompt}],
            temperature=0.3,
            json_mode=True,
        )
        if raw:
            try:
                parsed = json.loads(_strip_json_fence(raw))
                if isinstance(parsed.get("class_overview"), str) and parsed["class_overview"].strip():
                    return {
                        "class_overview": parsed["class_overview"].strip(),
                        "common_weaknesses": [str(x) for x in (parsed.get("common_weaknesses") or weaknesses)][:3],
                        "teaching_suggestions": [str(x) for x in (parsed.get("teaching_suggestions") or suggestions)][:3],
                        "generated_by": "deepseek",
                        "updated_at": utcnow().isoformat(),
                    }
            except Exception:
                pass

    return {
        "class_overview": overview,
        "common_weaknesses": weaknesses[:3],
        "teaching_suggestions": suggestions[:3],
        "generated_by": "deepseek_rule_hybrid" if settings.deepseek_api_key else "rule_engine",
        "updated_at": utcnow().isoformat(),
    }
