"""幂等追加 56 个补充隐藏用例到已有数据库（不删除或覆盖任何现有题目、提交与成绩）。

用法（宿主机或容器内 backend 目录）：
    python -m app.sync_hidden_cases
"""
from __future__ import annotations

import json
from pathlib import Path
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .database import SessionLocal
from .models import Question, QuestionTestCase

EXTRA_HIDDEN_CASES_FILE = Path(__file__).resolve().parent / "seed_assets" / "extra_hidden_cases.json"


def sync_extra_hidden_cases(db: Session) -> dict[str, int]:
    if not EXTRA_HIDDEN_CASES_FILE.is_file():
        return {"questions_matched": 0, "added": 0, "skipped": 0}

    mapping: dict[str, list[dict]] = json.loads(EXTRA_HIDDEN_CASES_FILE.read_text(encoding="utf-8"))
    questions = db.scalars(
        select(Question).options(selectinload(Question.test_cases))
    ).all()

    questions_matched = 0
    added = 0
    skipped = 0

    for q in questions:
        ep = (q.entry_point or "").strip()
        extra_cases = mapping.get(ep)
        if not extra_cases:
            continue
        questions_matched += 1
        existing_keys = {
            (str(c.input_data or "").strip(), str(c.expected_output or "").strip())
            for c in q.test_cases
        }
        next_order = max((int(c.sort_order or 0) for c in q.test_cases), default=-1) + 1
        for tc in extra_cases:
            inp = str(tc.get("input_data", "")).strip()
            exp = str(tc.get("expected_output", "")).strip()
            key = (inp, exp)
            if key in existing_keys:
                skipped += 1
                continue
            db.add(
                QuestionTestCase(
                    question_id=q.id,
                    description=str(tc.get("description") or "补充检验"),
                    input_data=inp,
                    expected_output=exp,
                    is_hidden=bool(tc.get("is_hidden", True)),
                    sort_order=next_order,
                )
            )
            existing_keys.add(key)
            next_order += 1
            added += 1

    db.commit()
    return {"questions_matched": questions_matched, "added": added, "skipped": skipped}


def main() -> None:
    with SessionLocal() as db:
        stats = sync_extra_hidden_cases(db)
    print(
        f"[sync_hidden_cases] 匹配题目 {stats['questions_matched']} 道，"
        f"新增隐藏用例 {stats['added']} 条，跳过已存在 {stats['skipped']} 条。"
    )


if __name__ == "__main__":
    main()
