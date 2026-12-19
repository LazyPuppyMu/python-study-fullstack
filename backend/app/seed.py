from __future__ import annotations

import json
from pathlib import Path
from sqlalchemy import select
from sqlalchemy.orm import Session

from .auth import hash_password
from .config import settings
from .models import (
    ClassGroup,
    ClassStudent,
    KBDocument,
    KnowledgeBase,
    Question,
    QuestionRubric,
    QuestionTestCase,
    User,
)

ASSETS_DIR = Path(__file__).resolve().parent / "seed_assets"
KB_DOCS_DIR = ASSETS_DIR / "kb-docs"
EXTRA_QUESTIONS_FILE = ASSETS_DIR / "extra_questions.json"
EXTRA_HIDDEN_CASES_FILE = ASSETS_DIR / "extra_hidden_cases.json"


def format_positional_args_for_runner(raw_args: list) -> str:
    """将位置参数数组（如 [[3,1,2]] 或 [[4,1,6,5], 7]）转换为与前端 py-runner.js 和后端沙箱一致的入参字符串。"""
    if not isinstance(raw_args, list):
        return json.dumps(raw_args, ensure_ascii=False)
    if len(raw_args) == 0:
        return ""
    return ", ".join(json.dumps(arg, ensure_ascii=False) for arg in raw_args)


CLASSIC_QUESTIONS = [
    {
        "title": "计算展览门票",
        "description": "一个小组准备参观科学展。全价票每张 28 元，学生票每张 16 元。`counts` 依次给出两类票的张数，请返回总票价（元）。",
        "requirement": "实现函数 `ticket_total(counts)`：`counts` 包含两个非负整数 `[全价票数, 学生票数]`，某类票数可为 0，返回整数总金额。",
        "entry_point": "ticket_total",
        "starter_code": "def ticket_total(counts):\n    pass\n",
        "cases": [
            ("混合购票", [[2, 3]], 104, False),
            ("只买学生票", [[0, 4]], 64, False),
            ("两类票都不买", [[0, 0]], 0, True),
            ("只买全价票", [[7, 0]], 196, True),
            ("两类各一张", [[1, 1]], 44, True),
        ],
    },
    {
        "title": "估算阅读时长",
        "description": "阅读计划按每分钟 200 字估算，剩余不足 200 字时也需要安排 1 分钟。给定文章字数 `words`，请返回需要安排的整分钟数。",
        "requirement": "实现函数 `reading_minutes(words)`：`words` 为非负整数；字数为 0 时返回 0，恰好为 200 倍数时不额外加 1 分钟。",
        "entry_point": "reading_minutes",
        "starter_code": "def reading_minutes(words):\n    pass\n",
        "cases": [
            ("有剩余字数", [610], 4, False),
            ("恰好用完两分钟", [400], 2, False),
            ("空文章", [0], 0, True),
            ("一字文章", [1], 1, True),
            ("超过整分钟一字", [201], 2, True),
        ],
    },
    {
        "title": "拆解计时器秒数",
        "description": "计时器记录了一段活动经过的总秒数 `total`。请把它拆成小时、分钟、秒，并按 `[时, 分, 秒]` 顺序返回包含三个整数的列表。",
        "requirement": "实现函数 `split_seconds(total)`：分钟和秒均在 0~59 之间；超过一天时小时数可大于等于 24。",
        "entry_point": "split_seconds",
        "starter_code": "def split_seconds(total):\n    pass\n",
        "cases": [
            ("时分秒都有", [3725], [1, 2, 5], False),
            ("整分钟", [60], [0, 1, 0], False),
            ("未开始计时", [0], [0, 0, 0], True),
            ("整小时", [3600], [1, 0, 0], True),
            ("跨过一天", [90061], [25, 1, 1], True),
        ],
    },
    {
        "title": "整理课程标签",
        "description": "将一段只含英文字母和空格的 `text` 转成小写，去掉两端多余空格，并用单个短横线 `-` 连接各个单词。",
        "requirement": "实现函数 `normalize_tag(text)`：连续空格只算作单词分隔；输入为空或全为空格时返回空字符串 `\"\"`。",
        "entry_point": "normalize_tag",
        "starter_code": "def normalize_tag(text):\n    pass\n",
        "cases": [
            ("重复空格和大写", ["  Python   Basics  "], "python-basics", False),
            ("单个单词", ["Lab"], "lab", False),
            ("全为空格", ["    "], "", True),
            ("三个单词", ["STUDENT   Study Group"], "student-study-group", True),
            ("空字符串", [""], "", True),
        ],
    },
    {
        "title": "划分温度区间",
        "description": "给校园气象记录标注体感温度区间：低于 10℃ 返回 `\"偏冷\"`，10 至 25℃（含两端点）返回 `\"舒适\"`，高于 25℃ 返回 `\"偏热\"`。",
        "requirement": "实现函数 `temperature_band(temperature)`：`temperature` 为整数（可为负），严格返回对应两个汉字字符串。",
        "entry_point": "temperature_band",
        "starter_code": "def temperature_band(temperature):\n    pass\n",
        "cases": [
            ("舒适区间内", [20], "舒适", False),
            ("零下温度", [-3], "偏冷", False),
            ("区间下端点", [10], "舒适", True),
            ("区间上端点", [25], "舒适", True),
            ("刚超出上端点", [26], "偏热", True),
        ],
    },
    {
        "title": "判断回文短语",
        "description": "输入 `text` 只含英文字母和空格。忽略空格与大小写后，若正读与反读为同一个非空文本则返回 `True`，否则返回 `False`。",
        "requirement": "实现函数 `is_palindrome(text)`：空字符串或全空格文本返回 `False`；单个字母返回 `True`。",
        "entry_point": "is_palindrome",
        "starter_code": "def is_palindrome(text):\n    pass\n",
        "cases": [
            ("忽略大小写和空格", ["Never odd or even"], True, False),
            ("普通短语", ["Code Lab"], False, False),
            ("单个字母", ["A"], True, True),
            ("偶长度回文", ["No on"], True, True),
            ("全为空格", ["  "], False, True),
        ],
    },
    {
        "title": "统计列表中的偶数",
        "description": "给定一个整数列表 `numbers`，编写函数统计其中的偶数，并返回偶数的个数。",
        "requirement": "实现函数 `count_even(numbers)`：空列表返回 0；`0` 和负偶数同样计入偶数。",
        "entry_point": "count_even",
        "starter_code": "def count_even(numbers):\n    pass\n",
        "cases": [
            ("混合整数", [[3, 8, 12, 5, 0]], 3, False),
            ("包含负数", [[-4, -1, 7, 2]], 2, False),
            ("空列表", [[]], 0, True),
            ("全部为奇数", [[1, 3, 7, 9]], 0, True),
            ("全部为偶数", [[0, 2, -6, 10]], 4, True),
        ],
    },
    {
        "title": "计算累计和",
        "description": "给定一组按顺序记录的变化量 `numbers`。每读到一个数字就加到当前总和中（初始为 0），返回每一步处理后的累计和列表。",
        "requirement": "实现函数 `running_totals(numbers)`：输入允许包含 0 和负数；空列表输入返回 `[]`。",
        "entry_point": "running_totals",
        "starter_code": "def running_totals(numbers):\n    pass\n",
        "cases": [
            ("连续累加", [[3, 1, 4]], [3, 4, 8], False),
            ("正负变化", [[8, -3, 0, -7]], [8, 5, 5, -2], False),
            ("空记录", [[]], [], True),
            ("单个输入", [[-4]], [-4], True),
            ("抵消归零", [[2, -2, 2, -2]], [2, 0, 2, 0], True),
        ],
    },
    {
        "title": "统计单词频次",
        "description": "给定只含英文字母和空格的 `text`。忽略大小写，统计每个单词出现的次数，并返回 `{小写单词: 次数}` 字典。",
        "requirement": "实现函数 `word_frequencies(text)`：任意数量空格均作分隔符；空文本或全空格返回 `{}`。",
        "entry_point": "word_frequencies",
        "starter_code": "def word_frequencies(text):\n    pass\n",
        "cases": [
            ("重复单词与大小写", ["Loop code LOOP"], {"loop": 2, "code": 1}, False),
            ("多个连续空格", ["  lab    study lab "], {"lab": 2, "study": 1}, False),
            ("只有空格", ["   "], {}, True),
            ("同一单词重复", ["go GO Go gO"], {"go": 4}, True),
            ("三个不同单词", ["data list dict"], {"data": 1, "list": 1, "dict": 1}, True),
        ],
    },
]


def _load_kb_markdown_docs() -> list[tuple[str, str, str]]:
    docs: list[tuple[str, str, str]] = []
    if KB_DOCS_DIR.is_dir():
        for md_path in sorted(KB_DOCS_DIR.glob("*.md")):
            docs.append((md_path.name, "md", md_path.read_text(encoding="utf-8").strip()))
    return docs


def _load_extra_questions() -> list[dict]:
    if not EXTRA_QUESTIONS_FILE.is_file():
        return []
    return json.loads(EXTRA_QUESTIONS_FILE.read_text(encoding="utf-8"))


def _load_extra_hidden_cases() -> dict[str, list[dict]]:
    if not EXTRA_HIDDEN_CASES_FILE.is_file():
        return {}
    return json.loads(EXTRA_HIDDEN_CASES_FILE.read_text(encoding="utf-8"))


def ensure_seed_data(db: Session) -> None:
    """幂等初始化演示账号、示范班级、5 份默认课程讲义以及 17 道（8 道新题 + 9 道经典题）编程任务。"""
    existing = db.scalar(select(User.id).limit(1))
    if existing is not None:
        return

    admin = User(username="admin", password_hash=hash_password(settings.seed_admin_password), role="admin")
    teacher = User(username="teacher01", password_hash=hash_password(settings.seed_teacher_password), role="teacher")
    stu1 = User(username="student01", password_hash=hash_password(settings.seed_student_password), role="student")
    stu2 = User(username="student02", password_hash=hash_password(settings.seed_student_password), role="student")
    db.add_all([admin, teacher, stu1, stu2])
    db.flush()

    cls = ClassGroup(name="计科 2401 班", term="2026 秋季学期", teacher_id=teacher.id)
    db.add(cls)
    db.flush()
    db.add_all(
        [
            ClassStudent(class_id=cls.id, student_id=stu1.id),
            ClassStudent(class_id=cls.id, student_id=stu2.id),
        ]
    )

    kb = KnowledgeBase(
        name="《Python 程序设计》核心讲义与实验指导",
        description="涵盖表达式与类型、字符串与分支、循环与列表字典、函数定义与返回值、常见报错与边界检查五篇标准课程讲义。",
        creator_id=teacher.id,
    )
    db.add(kb)
    db.flush()

    for fname, ftype, text in _load_kb_markdown_docs():
        db.add(
            KBDocument(
                kb_id=kb.id,
                filename=fname,
                filetype=ftype,
                status="ready",
                content_text=text,
                uploader_id=teacher.id,
            )
        )

    extra_hidden_map = _load_extra_hidden_cases()

    # 先导入 extra_questions.json 中的 8 道分级题目（便于直接验证 Q1 sum_positive 及多参数题）
    for eq in _load_extra_questions():
        q = Question(
            title=eq["title"],
            description=eq.get("description", ""),
            requirement=eq.get("requirement", ""),
            language=eq.get("language", "python"),
            entry_point=eq.get("entry_point", ""),
            starter_code=eq.get("starter_code", ""),
            max_score=float(eq.get("max_score", 100)),
            task_level=eq.get("task_level") or ("challenge" if eq.get("entry_point") in {"count_target_segments", "merge_slots"} else "basic"),
            status=eq.get("status", "published"),
            creator_id=teacher.id,
        )
        db.add(q)
        db.flush()

        base_cases = eq.get("test_cases", [])
        for idx, tc in enumerate(base_cases):
            db.add(
                QuestionTestCase(
                    question_id=q.id,
                    description=tc.get("description", f"用例 {idx + 1}"),
                    input_data=format_positional_args_for_runner(tc.get("input_data", [])),
                    expected_output=json.dumps(tc.get("expected_output"), ensure_ascii=False),
                    is_hidden=bool(tc.get("is_hidden", False)),
                    sort_order=idx,
                )
            )
        for offset, extra_tc in enumerate(extra_hidden_map.get(q.entry_point, [])):
            db.add(
                QuestionTestCase(
                    question_id=q.id,
                    description=extra_tc.get("description", f"补充检验 {offset + 1}"),
                    input_data=str(extra_tc.get("input_data", "")),
                    expected_output=str(extra_tc.get("expected_output", "")),
                    is_hidden=bool(extra_tc.get("is_hidden", True)),
                    sort_order=len(base_cases) + offset,
                )
            )

        for idx, rb in enumerate(eq.get("rubrics", [])):
            db.add(
                QuestionRubric(
                    question_id=q.id,
                    criterion=rb["criterion"],
                    score=float(rb["score"]),
                    type=rb.get("type", "logic"),
                    description=rb.get("description", ""),
                    sort_order=idx,
                )
            )

    # 再合并原有的 9 道经典练习题
    default_rubrics = [
        ("核心逻辑", 65.0, "logic", "公开样例与常规输入计算结果准确"),
        ("边界处理", 25.0, "edge", "正确处理 0、空值、端点等隐藏测试边界"),
        ("代码规范", 10.0, "style", "保留函数签名，命名清晰，直接 return 返回结果"),
    ]
    for q_data in CLASSIC_QUESTIONS:
        q = Question(
            title=q_data["title"],
            description=q_data["description"],
            requirement=q_data["requirement"],
            language="python",
            entry_point=q_data["entry_point"],
            starter_code=q_data["starter_code"],
            max_score=100.0,
            status="published",
            creator_id=teacher.id,
        )
        db.add(q)
        db.flush()

        for idx, (desc, raw_args, exp, hidden) in enumerate(q_data["cases"]):
            db.add(
                QuestionTestCase(
                    question_id=q.id,
                    description=desc,
                    input_data=format_positional_args_for_runner(raw_args),
                    expected_output=json.dumps(exp, ensure_ascii=False),
                    is_hidden=hidden,
                    sort_order=idx,
                )
            )
        for offset, extra_tc in enumerate(extra_hidden_map.get(q.entry_point, [])):
            db.add(
                QuestionTestCase(
                    question_id=q.id,
                    description=extra_tc.get("description", f"补充检验 {offset + 1}"),
                    input_data=str(extra_tc.get("input_data", "")),
                    expected_output=str(extra_tc.get("expected_output", "")),
                    is_hidden=bool(extra_tc.get("is_hidden", True)),
                    sort_order=len(q_data["cases"]) + offset,
                )
            )

        for idx, (crit, sc, rtype, rdesc) in enumerate(default_rubrics):
            db.add(
                QuestionRubric(
                    question_id=q.id,
                    criterion=crit,
                    score=sc,
                    type=rtype,
                    description=rdesc,
                    sort_order=idx,
                )
            )

    db.commit()
