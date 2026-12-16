from __future__ import annotations

"""生产环境安全幂等的汇报演示数据灌入脚本（支持 PostgreSQL 与 SQLite）。

用法（Docker 容器内）：
    docker compose exec -T backend python -m app.seed_demo_report
特性：
    - 绝不删除已有用户、题目或真实业务数据；
    - 仅补充缺失的演示学生账号（student01~student08）到「计科 2401 班」；
    - 通过 idempotency_key 幂等写入 23 份经真实沙箱评测的分层提交（17 已出分 + 6 待复核）。
"""

import json
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from .ai_service import _fallback_evaluate
from .auth import hash_password
from .config import settings
from .database import Base, SessionLocal, engine
from .models import (
    ClassGroup,
    ClassStudent,
    Question,
    Submission,
    SubmissionReview,
    User,
)
from .sandbox import run_python_sandbox
from .seed import ensure_seed_data

DEMO_STUDENTS = [
    "student01",
    "student02",
    "student03",
    "student04",
    "student05",
    "student06",
    "student07",
    "student08",
]

SUBMISSION_SCENARIOS: list[dict] = [
    {
        "student": "student01",
        "entry_point": "ticket_total",
        "code": "def ticket_total(counts):\n    return counts[0] * 28 + counts[1] * 16\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "索引取值与总价公式简洁准确，隐藏零张票边界全部通过。",
        "minutes_ago": 320,
    },
    {
        "student": "student01",
        "entry_point": "reading_minutes",
        "code": "def reading_minutes(words):\n    if words == 0:\n        return 0\n    return (words + 199) // 200\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "向上取整写法很地道，0 字与整百倍数端点处理完美。",
        "minutes_ago": 290,
    },
    {
        "student": "student01",
        "entry_point": "score_band",
        "code": (
            "def score_band(score):\n"
            "    if score < 0 or score > 100:\n"
            "        return 'invalid'\n"
            "    if score >= 90:\n"
            "        return 'A'\n"
            "    elif score >= 75:\n"
            "        return 'B'\n"
            "    elif score >= 60:\n"
            "        return 'C'\n"
            "    return 'D'\n"
        ),
        "publish": True,
        "final_score": 98,
        "teacher_feedback": "非法越界优先拦截，多分支阈值清晰规范。",
        "minutes_ago": 250,
    },
    {
        "student": "student01",
        "entry_point": "count_even",
        "code": (
            "def count_even(numbers):\n"
            "    cnt = 0\n"
            "    for x in numbers:\n"
            "        if x > 0 and x % 2 == 0:\n"
            "            cnt += 1\n"
            "    return cnt\n"
        ),
        "publish": True,
        "final_score": 68,
        "teacher_feedback": "注意题面要求：0 和负偶数同样计入偶数，去掉 x > 0 限制后再试。",
        "minutes_ago": 210,
    },
    {
        "student": "student01",
        "entry_point": "count_even",
        "code": "def count_even(numbers):\n    return sum(1 for x in numbers if x % 2 == 0)\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "订正非常及时！生成器表达式优雅且覆盖了 0 与负偶数。",
        "minutes_ago": 185,
    },
    {
        "student": "student01",
        "entry_point": "is_palindrome",
        "code": (
            "def is_palindrome(text):\n"
            "    s = text.replace(' ', '').lower()\n"
            "    return s == s[::-1]\n"
        ),
        "publish": True,
        "final_score": 76,
        "teacher_feedback": "回文切片思路很好，但漏掉了空字符串或全空格文本应返回 False 的边界条件。",
        "minutes_ago": 140,
    },
    {
        "student": "student01",
        "entry_point": "longest_streak",
        "code": (
            "def longest_streak(records):\n"
            "    best = cur = 0\n"
            "    for x in records:\n"
            "        if x == 1:\n"
            "            cur += 1\n"
            "            best = max(best, cur)\n"
            "        else:\n"
            "            cur = 0\n"
            "    return best\n"
        ),
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "状态变量维护清晰，时间复杂度 O(n) 最优。",
        "minutes_ago": 95,
    },
    {
        "student": "student03",
        "entry_point": "ticket_total",
        "code": "def ticket_total(counts):\n    return counts[0] * 28 + counts[1] * 16\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "满分通过。",
        "minutes_ago": 300,
    },
    {
        "student": "student03",
        "entry_point": "sum_positive",
        "code": "def sum_positive(values):\n    return sum(v for v in values if v > 0)\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "正数筛选与空列表求和一次通过。",
        "minutes_ago": 240,
    },
    {
        "student": "student03",
        "entry_point": "word_frequencies",
        "code": (
            "def word_frequencies(text):\n"
            "    res = {}\n"
            "    for w in text.lower().split():\n"
            "        res[w] = res.get(w, 0) + 1\n"
            "    return res\n"
        ),
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "split() 自动合并多空格，字典计数写法规范。",
        "minutes_ago": 180,
    },
    {
        "student": "student03",
        "entry_point": "merge_slots",
        "code": (
            "def merge_slots(slots):\n"
            "    if not slots:\n"
            "        return []\n"
            "    arr = sorted(slots, key=lambda x: (x[0], x[1]))\n"
            "    merged = [list(arr[0])]\n"
            "    for s, e in arr[1:]:\n"
            "        if s <= merged[-1][1]:\n"
            "            merged[-1][1] = max(merged[-1][1], e)\n"
            "        else:\n"
            "            merged.append([s, e])\n"
            "    return merged\n"
        ),
        "publish": False,
        "minutes_ago": 42,
    },
    {
        "student": "student05",
        "entry_point": "split_seconds",
        "code": (
            "def split_seconds(total):\n"
            "    h = total // 3600\n"
            "    m = (total % 3600) // 60\n"
            "    s = total % 60\n"
            "    return [h, m, s]\n"
        ),
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "整除与取余拆解准确，跨天小时数边界正确。",
        "minutes_ago": 260,
    },
    {
        "student": "student05",
        "entry_point": "normalize_tag",
        "code": "def normalize_tag(text):\n    return '-'.join(text.lower().split())\n",
        "publish": True,
        "final_score": 100,
        "teacher_feedback": "简洁优雅，全空格自动返回空串。",
        "minutes_ago": 190,
    },
    {
        "student": "student05",
        "entry_point": "running_totals",
        "code": (
            "def running_totals(numbers):\n"
            "    out = []\n"
            "    cur = 0\n"
            "    for n in numbers:\n"
            "        cur += n\n"
            "        out.append(cur)\n"
            "    return out\n"
        ),
        "publish": False,
        "minutes_ago": 36,
    },
    {
        "student": "student02",
        "entry_point": "sum_positive",
        "code": "def sum_positive(values):\n    return sum(values)\n",
        "publish": False,
        "minutes_ago": 28,
    },
    {
        "student": "student02",
        "entry_point": "temperature_band",
        "code": (
            "def temperature_band(temperature):\n"
            "    if temperature < 10:\n"
            "        return '偏冷'\n"
            "    elif temperature < 25:\n"
            "        return '舒适'\n"
            "    return '偏热'\n"
        ),
        "publish": True,
        "final_score": 72,
        "teacher_feedback": "公开样例通过，但 25℃ 上端点被误判成了偏热（应使用 <= 25）。",
        "minutes_ago": 220,
    },
    {
        "student": "student04",
        "entry_point": "ticket_total",
        "code": "def ticket_total(counts):\n    return counts[0] * 28 + counts[1] * 16\n",
        "publish": False,
        "minutes_ago": 31,
    },
    {
        "student": "student04",
        "entry_point": "reading_minutes",
        "code": "def reading_minutes(words):\n    return words // 200 + 1\n",
        "publish": True,
        "final_score": 65,
        "teacher_feedback": "忽略了 0 字文章和恰好 400 字整除时不该额外 +1 分钟的两个边界。",
        "minutes_ago": 205,
    },
    {
        "student": "student06",
        "entry_point": "normalize_tag",
        "code": "def normalize_tag(text):\n    return text.strip().lower().replace(' ', '-')\n",
        "publish": False,
        "minutes_ago": 22,
    },
    {
        "student": "student06",
        "entry_point": "count_even",
        "code": "def count_even(numbers):\n    return len([x for x in numbers if x > 0 and x % 2 == 0])\n",
        "publish": True,
        "final_score": 70,
        "teacher_feedback": "漏计了 0 和负偶数，请对照边界说明检查。",
        "minutes_ago": 175,
    },
    {
        "student": "student07",
        "entry_point": "sum_positive",
        "code": (
            "def sum_positive(values):\n"
            "    total = 0\n"
            "    for v in values:\n"
            "        if v > 0:\n"
            "            total += v\n"
            "    print(total)\n"
        ),
        "publish": False,
        "minutes_ago": 15,
    },
    {
        "student": "student07",
        "entry_point": "ticket_total",
        "code": "def ticket_total(counts)\n    return counts[0] * 28 + counts[1] * 16\n",
        "publish": True,
        "final_score": 0,
        "teacher_feedback": "第 1 行 def 函数定义末尾漏写了英文冒号 `:`，提交前请先点「运行样例」自检语法。",
        "minutes_ago": 270,
    },
    {
        "student": "student08",
        "entry_point": "count_target_segments",
        "code": (
            "def count_target_segments(nums, target):\n"
            "    i = 0\n"
            "    while i < len(nums):\n"
            "        if nums[i] == target:\n"
            "            pass\n"
            "    return 0\n"
        ),
        "publish": True,
        "final_score": 0,
        "teacher_feedback": "while 循环体内没有递增索引 i 导致死循环超时，请补充循环步进并主动联系老师答疑。",
        "minutes_ago": 160,
    },
]


def seed_demo_additive() -> None:
    Base.metadata.create_all(bind=engine)
    with SessionLocal() as db:
        ensure_seed_data(db)

        teacher = db.scalar(select(User).where(User.username == "teacher01"))
        if not teacher:
            teacher = db.scalar(select(User).where(User.role == "teacher").order_by(User.id.asc()))
        cls = db.scalar(select(ClassGroup).where(ClassGroup.name == "计科 2401 班"))
        if not cls and teacher:
            cls = ClassGroup(name="计科 2401 班", term="2026 秋季学期", teacher_id=teacher.id)
            db.add(cls)
            db.flush()
        if not teacher or not cls:
            print("[WARN] 未找到教师或示范班级，跳过灌入。")
            return

        existing_users = {u.username: u for u in db.scalars(select(User)).all()}
        existing_members = set(
            db.scalars(select(ClassStudent.student_id).where(ClassStudent.class_id == cls.id)).all()
        )
        for uname in DEMO_STUDENTS:
            u = existing_users.get(uname)
            if not u:
                u = User(
                    username=uname,
                    password_hash=hash_password(settings.seed_student_password),
                    role="student",
                )
                db.add(u)
                db.flush()
                existing_users[uname] = u
            if u.id not in existing_members:
                db.add(ClassStudent(class_id=cls.id, student_id=u.id))
                existing_members.add(u.id)
        db.commit()

        questions_by_ep = {
            q.entry_point: q
            for q in db.scalars(
                select(Question).options(selectinload(Question.test_cases), selectinload(Question.rubrics))
            ).all()
        }
        existing_keys = set(
            db.scalars(select(Submission.idempotency_key).where(Submission.idempotency_key.is_not(None))).all()
        )

        now = datetime.now(timezone.utc)
        added = 0
        for idx, item in enumerate(SUBMISSION_SCENARIOS, start=1):
            idem = f"report_demo_v1_{idx:03d}"
            if idem in existing_keys:
                continue
            stu = existing_users.get(item["student"])
            q = questions_by_ep.get(item["entry_point"])
            if not stu or not q:
                continue

            cases_payload = [
                {
                    "description": tc.description,
                    "input_data": tc.input_data,
                    "expected_output": tc.expected_output,
                    "is_hidden": tc.is_hidden,
                }
                for tc in q.test_cases
            ]
            rubrics_payload = [
                {
                    "criterion": rb.criterion,
                    "score": rb.score,
                    "type": rb.type,
                    "description": rb.description,
                }
                for rb in q.rubrics
            ]
            sandbox_res = run_python_sandbox(
                code=item["code"],
                entry_point=q.entry_point,
                test_cases=cases_payload,
                max_score=q.max_score,
            )
            ai_res = _fallback_evaluate(
                code=item["code"],
                rubrics=rubrics_payload,
                max_score=q.max_score,
                sandbox=sandbox_res,
            )

            ts = now - timedelta(minutes=int(item.get("minutes_ago", 60)))
            sub = Submission(
                question_id=q.id,
                student_id=stu.id,
                code_content=item["code"],
                idempotency_key=idem,
                test_score=sandbox_res.score,
                test_log=sandbox_res.log,
                created_at=ts,
            )
            db.add(sub)
            db.flush()

            is_pub = bool(item.get("publish"))
            db.add(
                SubmissionReview(
                    submission_id=sub.id,
                    status="published" if is_pub else "pending",
                    ai_suggested_score=ai_res["ai_suggested_score"],
                    ai_feedback=ai_res["ai_feedback"],
                    ai_logic_analysis=ai_res["ai_logic_analysis"],
                    ai_issues=ai_res["ai_issues"],
                    warning_message=ai_res["warning_message"],
                    criterion_scores_json=json.dumps(ai_res["criterion_scores"], ensure_ascii=False),
                    final_score=float(item["final_score"]) if is_pub else None,
                    teacher_feedback=str(item.get("teacher_feedback", "")) if is_pub else "",
                    reviewer_id=teacher.id if is_pub else None,
                    reviewed_at=(ts + timedelta(minutes=8)) if is_pub else None,
                    created_at=ts,
                )
            )
            added += 1

        db.commit()
        print(f"[OK] 线上汇报演示数据核对完毕：班级「{cls.name}」共 {len(existing_members)} 名学生，本次新增提交 {added} 份。")


if __name__ == "__main__":
    seed_demo_additive()
