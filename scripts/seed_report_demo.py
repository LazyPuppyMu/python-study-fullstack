from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB_FILE = ROOT / "pyke_local.db"

# 本机演示和重置只操作项目内 SQLite，禁止继承终端中的部署数据库。
os.environ["DATABASE_URL"] = f"sqlite:///{DB_FILE.as_posix()}"

sys.path.insert(0, str(ROOT / "backend"))

from sqlalchemy import select  # noqa: E402
from sqlalchemy.orm import Session, selectinload  # noqa: E402

from app.ai_service import _fallback_evaluate  # noqa: E402
from app.auth import hash_password  # noqa: E402
from app.config import settings  # noqa: E402
from app.database import Base, SessionLocal, engine  # noqa: E402
from app.models import (  # noqa: E402
    ClassGroup,
    ClassStudent,
    Question,
    Submission,
    SubmissionReview,
    User,
)
from app.sandbox import run_python_sandbox  # noqa: E402
from app.seed import ensure_seed_data  # noqa: E402


DEMO_STUDENTS = [
    "student01",  # 视频录制主视角学生（良好偏优：已完成多题，有1次订正提分，保留入门题与新发布题供现场演示）
    "student02",  # 待巩固：核心逻辑尚可，常漏负数/空列表隐藏边界
    "student03",  # 稳健领跑：多模块满分通过
    "student04",  # 待巩固：区间端点与边界偶有疏漏
    "student05",  # 稳健领跑：代码简洁规范
    "student06",  # 待巩固：字符串清洗与多空格边界失分
    "student07",  # 重点预警：频繁用 print 代替 return、语法漏冒号
    "student08",  # 重点预警：参与题数少且出现死循环超时
]


# 真实可执行的学生代码样本（全部经真实 Python 安全沙箱跑出真实日志与初评）
SUBMISSION_SCENARIOS: list[dict] = [
    # ---------- student01（录制主角：先交过错版再订正提分，既有亮点也有真实边界提醒） ----------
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
    # student01 在 count_even 上第一次漏了负偶数/边界、第二次订正满分（体现订正成长轨迹！）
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
    # student01 在 clean_tag / normalize_tag 上留有一道 72 分边界待巩固题，让个人 AI 评价诊断有真实抓手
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

    # ---------- student03 & student05（稳健领跑绿灯代表 + 留待复核绿灯供现场一键批量采纳） ----------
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
        "publish": False,  # 留作待复核【高置信绿灯 #1】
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
        "publish": False,  # 留作待复核【高置信绿灯 #2】
        "minutes_ago": 36,
    },

    # ---------- student02, student04, student06（待巩固黄灯代表：典型隐藏边界条件遗漏） ----------
    {
        "student": "student02",
        "entry_point": "sum_positive",
        "code": "def sum_positive(values):\n    return sum(values)\n",
        "publish": False,  # 留作待复核【常规核对黄灯 #1：公开全正数通过，隐藏含负数失败】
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
        "publish": False,  # 留作待复核【高置信绿灯 #3】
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
        "publish": False,  # 留作待复核【常规核对黄灯 #2：连续多个空格未合并】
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

    # ---------- student07 & student08（重点预警红灯代表：print代return、语法错误、死循环超时） ----------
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
        "publish": False,  # 留作待复核【高风险红灯：只 print 未 return 返回 None】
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


def seed_rich_report_demo(reset: bool = False) -> None:
    if reset:
        Base.metadata.drop_all(bind=engine)
        print(f"[RESET] 已清空旧数据表并准备重建: {DB_FILE}")

    Base.metadata.create_all(bind=engine)

    with SessionLocal() as db:
        ensure_seed_data(db)

        teacher = db.scalar(select(User).where(User.username == "teacher01"))
        cls = db.scalar(select(ClassGroup).where(ClassGroup.name == "计科 2401 班"))
        assert teacher and cls

        # 1. 确保 8 名演示学生全部在册并加入「计科 2401 班」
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

        # 若已有演示提交且未传 --reset，则幂等跳过重复写入
        existing_sub_cnt = db.scalar(select(Submission.id).limit(1))
        if existing_sub_cnt is not None and not reset:
            print("[SKIP] 数据库中已存在提交记录（如需重置为干净录制初始态，请附加 --reset 参数）。")
            return

        questions_by_ep = {
            q.entry_point: q
            for q in db.scalars(
                select(Question).options(selectinload(Question.test_cases), selectinload(Question.rubrics))
            ).all()
        }

        now = datetime.now(timezone.utc)
        created_published = 0
        created_pending = 0

        for idx, item in enumerate(SUBMISSION_SCENARIOS, start=1):
            stu = existing_users[item["student"]]
            q = questions_by_ep.get(item["entry_point"])
            if not q:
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
                idempotency_key=f"demo_seed_{idx:03d}",
                test_score=sandbox_res.score,
                test_log=sandbox_res.log,
                created_at=ts,
            )
            db.add(sub)
            db.flush()

            is_pub = bool(item.get("publish"))
            rev = SubmissionReview(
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
            db.add(rev)
            if is_pub:
                created_published += 1
            else:
                created_pending += 1

        db.commit()
        print(
            f"[OK] 汇报演示数据准备完毕：班级「计科 2401 班」共 {len(DEMO_STUDENTS)} 名学生，"
            f"生成真实沙箱提交 {created_published + created_pending} 份（已出分 {created_published} 份 + 待复核队列 {created_pending} 份）。"
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="初始化或重置汇报录制专用的饱满班级学情数据")
    parser.add_argument("--reset", action="store_true", help="重建 pyke_local.db 并写入干净的录制初始数据")
    args = parser.parse_args()
    seed_rich_report_demo(reset=args.reset)
