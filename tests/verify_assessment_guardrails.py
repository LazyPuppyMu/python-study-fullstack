"""考核安全护栏与判题校准回归测试（独立临时库，不修改本机 pyke_local.db）。"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="pyke_guardrails_") as tmpdir:
        db_file = Path(tmpdir) / "guardrails.db"
        os.environ["DATABASE_URL"] = f"sqlite:///{db_file.as_posix()}"
        os.environ["DEEPSEEK_API_KEY"] = ""
        os.environ["SUBMIT_RATE_LIMIT_PER_MIN"] = "200"

        from fastapi.testclient import TestClient
        from sqlalchemy import select
        from app.auth import hash_password
        from app.database import SessionLocal, engine
        from app.main import app
        from app.models import ClassGroup, ClassStudent, Question, Submission, SubmissionReview, User
        from app.sandbox import run_python_sandbox

        with TestClient(app) as client:
            r_adm = client.post("/api/auth/login", data={"username": "admin", "password": "admin123"})
            assert r_adm.status_code == 200
            adm_hdr = {"Authorization": f"Bearer {r_adm.json()['access_token']}"}

            r_tch1 = client.post("/api/auth/login", data={"username": "teacher01", "password": "123456"})
            assert r_tch1.status_code == 200
            tch1_hdr = {"Authorization": f"Bearer {r_tch1.json()['access_token']}"}

            # =========================================================
            # 1. 出题发布校验 & 沙箱配置异常 / 类型 / 入参副作用合同
            # =========================================================
            r_no_cases = client.post(
                "/api/questions/",
                headers=tch1_hdr,
                json={
                    "title": "无用例禁发题",
                    "entry_point": "sq",
                    "status": "published",
                    "test_cases": [],
                },
            )
            assert r_no_cases.status_code == 400, f"无用例不应允许发布: {r_no_cases.status_code} {r_no_cases.text}"

            r_no_exp = client.post(
                "/api/questions/",
                headers=tch1_hdr,
                json={
                    "title": "缺期望禁发题",
                    "entry_point": "sq",
                    "status": "published",
                    "test_cases": [{"input_data": "3", "expected_output": "   ", "is_hidden": False}],
                },
            )
            assert r_no_exp.status_code == 400, f"缺期望值不应允许发布: {r_no_exp.status_code} {r_no_exp.text}"

            # 沙箱直接测试：0 用例与缺失期望值均记 0 分且标记 config_error
            sbx_empty = run_python_sandbox("def f(x): return 999\n", [], max_score=100.0, entry_point="f")
            assert sbx_empty.score == 0.0 and sbx_empty.status == "config_error", sbx_empty

            sbx_missing_exp = run_python_sandbox(
                "def f(x): return 999\n",
                [{"input_data": "3", "expected_output": "", "is_hidden": False}],
                max_score=100.0,
                entry_point="f",
            )
            assert sbx_missing_exp.score == 0.0 and sbx_missing_exp.status == "config_error", sbx_missing_exp

            # 返回类型严格检查：返回字符串 "28" 不得通过期望整数 28
            sbx_type_err = run_python_sandbox(
                "def ticket_total(pair): return '28'\n",
                [{"input_data": "[1, 0]", "expected_output": "28", "is_hidden": False}],
                max_score=100.0,
                entry_point="ticket_total",
            )
            assert sbx_type_err.score == 0.0 and sbx_type_err.passed_count == 0, sbx_type_err

            # 原地修改输入参数检测：原地 sort 必须被拦截
            sbx_mutate = run_python_sandbox(
                (
                    "def merge_slots(slots):\n"
                    "    slots.sort()\n"
                    "    return slots\n"
                ),
                [{"input_data": "[[5, 6], [1, 2]]", "expected_output": "[[1, 2], [5, 6]]", "is_hidden": False}],
                max_score=100.0,
                entry_point="merge_slots",
            )
            assert sbx_mutate.score == 0.0 and "原地修改" in sbx_mutate.log, sbx_mutate
            print("[GUARD 1 PASS] 出题校验 + 沙箱零用例/缺期望/返回类型/原地改参合同全部生效")

            # =========================================================
            # 2. 题库 56 个增量用例合入 & 典型错解区分 & 诚实规则反馈
            # =========================================================
            qs_all = client.get("/api/questions/", headers=tch1_hdr).json()["items"]
            total_cases = sum(len(q["test_cases"]) for q in qs_all)
            assert len(qs_all) == 17 and total_cases == 85 + 56, f"预期 17 题 141 用例，实际 {len(qs_all)} 题 {total_cases} 用例"
            by_ep = {q["entry_point"]: q for q in qs_all}

            r_stu1 = client.post("/api/auth/login", data={"username": "student01", "password": "123456"})
            stu1_hdr = {"Authorization": f"Bearer {r_stu1.json()['access_token']}"}

            # 第 1 题先去重错解：原 5 用例曾满分，现在遇到 [4, 4, -1] 必扣分
            r_dup_bug = client.post(
                "/api/questions/submit",
                headers=stu1_hdr,
                json={
                    "question_id": by_ep["sum_positive"]["id"],
                    "code_content": "def sum_positive(values):\n    return sum(v for v in set(values) if v > 0)\n",
                },
            )
            assert r_dup_bug.status_code == 201
            assert r_dup_bug.json()["test_score"] < 100.0, f"去重错解不应满分: {r_dup_bug.json()}"
            assert r_dup_bug.json()["eval_source"] == "rule"

            # 第 3 题 clean_tag 只按空格分词：不得再出现误导的“仅累加严格大于 0 的元素”
            r_tag_bug = client.post(
                "/api/questions/submit",
                headers=stu1_hdr,
                json={
                    "question_id": by_ep["clean_tag"]["id"],
                    "code_content": "def clean_tag(text):\n    return '-'.join(p for p in text.strip().lower().split(' ') if p)\n",
                },
            )
            assert r_tag_bug.status_code == 201
            assert r_tag_bug.json()["test_score"] < 100.0
            assert "大于 0" not in r_tag_bug.json()["ai_feedback"]
            assert "大于 0" not in r_tag_bug.json()["ai_logic_analysis"]
            print("[GUARD 2 PASS] 56 个增量用例已合入(共 141 条)，定向错解被拦截且反馈诚实标明 rule 来源")

            # =========================================================
            # 3. 两班 200 人队列范围、跨班权限、最新卷收口、并发防覆盖
            # =========================================================
            with SessionLocal() as db:
                t1 = db.scalar(select(User).where(User.username == "teacher01"))
                t2 = User(username="teacher02", password_hash=hash_password("123456"), role="teacher")
                db.add(t2)
                db.flush()

                cls_a = ClassGroup(name="甲班-200人模拟", term="2026秋", teacher_id=t1.id)
                cls_b = ClassGroup(name="乙班-200人模拟", term="2026秋", teacher_id=t2.id)
                db.add_all([cls_a, cls_b])
                db.flush()
                cls_a_id, cls_b_id = cls_a.id, cls_b.id

                q1_id = by_ep["sum_positive"]["id"]
                q2_id = by_ep["score_band"]["id"]

                stu_a_list = []
                stu_b_list = []
                for i in range(100):
                    sa = User(username=f"sim_a_{i:03d}", password_hash=hash_password("123456"), role="student")
                    sb = User(username=f"sim_b_{i:03d}", password_hash=hash_password("123456"), role="student")
                    db.add_all([sa, sb])
                    stu_a_list.append(sa)
                    stu_b_list.append(sb)
                db.flush()

                for sa in stu_a_list:
                    db.add(ClassStudent(class_id=cls_a.id, student_id=sa.id))
                for sb in stu_b_list:
                    db.add(ClassStudent(class_id=cls_b.id, student_id=sb.id))
                db.flush()

                # 每人第一题交 2 版，第二题交 1 版 -> 两班合计 600 条待审
                sample_b_rev_id = None
                sample_a_pair_revs: list[int] = []
                for group_idx, stus in enumerate((stu_a_list, stu_b_list)):
                    for s_idx, stu in enumerate(stus):
                        for qid, ver_cnt in ((q1_id, 2), (q2_id, 1)):
                            for _ in range(ver_cnt):
                                sub = Submission(
                                    student_id=stu.id,
                                    question_id=qid,
                                    code_content="def f(x): return x\n",
                                    test_score=100.0,
                                    test_log="PASS",
                                )
                                db.add(sub)
                                db.flush()
                                rev = SubmissionReview(
                                    submission_id=sub.id,
                                    ai_suggested_score=100.0,
                                    ai_feedback="PASS",
                                    status="pending",
                                )
                                db.add(rev)
                                db.flush()
                                if group_idx == 1 and sample_b_rev_id is None:
                                    sample_b_rev_id = rev.id
                                if group_idx == 0 and s_idx == 0 and qid == q1_id:
                                    sample_a_pair_revs.append(rev.id)
                db.commit()

            # 教师 1（带甲班）筛选甲班第一题 + latest_only=true -> 严格 100 份
            r_scoped = client.get(
                f"/api/questions/reviews/pending?latest_only=true&class_id={cls_a_id}&question_id={q1_id}",
                headers=tch1_hdr,
            )
            assert r_scoped.status_code == 200
            scoped_items = r_scoped.json()["items"]
            assert len(scoped_items) == 100, f"甲班第一题最新卷应严格为 100 份，实际 {len(scoped_items)}"
            assert all(cls_a_id in it["class_ids"] and it["question_id"] == q1_id for it in scoped_items)

            # 跨班权限：教师 1 无法查看或发布教师 2（乙班）的复核记录
            r_cross_detail = client.get(f"/api/questions/reviews/{sample_b_rev_id}", headers=tch1_hdr)
            assert r_cross_detail.status_code == 403, f"跨班详情应被 403 拒绝: {r_cross_detail.status_code}"

            r_cross_pub = client.post(
                f"/api/questions/reviews/{sample_b_rev_id}/publish",
                headers=tch1_hdr,
                json={"final_score": 100, "teacher_feedback": "越权测试"},
            )
            assert r_cross_pub.status_code == 403, f"跨班发布应被 403 拒绝: {r_cross_pub.status_code}"

            # 批量发布同生同题多版去重 + 并发重复发布保护
            r_dup_batch = client.post(
                "/api/questions/reviews/batch-publish",
                headers=tch1_hdr,
                json={
                    "expected_class_id": cls_a_id,
                    "expected_question_id": q1_id,
                    "items": [
                        {"review_id": sample_a_pair_revs[1], "final_score": 95, "teacher_feedback": "最终卷"},
                        {"review_id": sample_a_pair_revs[0], "final_score": 80, "teacher_feedback": "旧版本"},
                        {"review_id": sample_b_rev_id, "final_score": 100, "teacher_feedback": "跨班夹带"},
                    ],
                },
            )
            assert r_dup_batch.status_code == 200
            res_list = r_dup_batch.json()["results"]
            assert res_list[0]["ok"] is True
            assert res_list[1]["ok"] is False and "重复" in res_list[1]["error"]
            assert res_list[2]["ok"] is False and "无权" in res_list[2]["error"]

            # 再次发布已发布的记录（模拟两位教师并发打开旧页面）-> 409 Conflict
            r_conflict = client.post(
                f"/api/questions/reviews/{sample_a_pair_revs[1]}/publish",
                headers=tch1_hdr,
                json={"final_score": 60, "teacher_feedback": "旧页面误覆盖"},
            )
            assert r_conflict.status_code == 409, f"并发重复发布应返回 409: {r_conflict.status_code}"
            print("[GUARD 3 PASS] 两班 200 人最新卷收口(100 份)、跨班 403、同批去重与 409 并发冲突保护全部通过")

            # =========================================================
            # 4. 学情口径与已发布成绩保护（重交待审不覆盖、关题不丢分、小样本不排名）
            # =========================================================
            r_stu2 = client.post("/api/auth/login", data={"username": "student02", "password": "123456"})
            stu2_hdr = {"Authorization": f"Bearer {r_stu2.json()['access_token']}"}
            q_score_id = by_ep["ticket_total"]["id"]

            # 提交一版并由教师确认为 65 分
            r_s2_v1 = client.post(
                "/api/questions/submit",
                headers=stu2_hdr,
                json={
                    "question_id": q_score_id,
                    "code_content": "def ticket_total(pair):\n    return pair[0] * 28 + pair[1] * 16\n",
                },
            )
            assert r_s2_v1.status_code == 201
            rev_s2_v1 = r_s2_v1.json()["review_id"]
            r_pub_65 = client.post(
                f"/api/questions/reviews/{rev_s2_v1}/publish",
                headers=tch1_hdr,
                json={"final_score": 65.0, "teacher_feedback": "确认 65 分"},
            )
            assert r_pub_65.status_code == 200

            # 学生再交一份待审稿 -> 已确认均分必须仍为 65.0，且样本不足不显示排名
            r_s2_v2 = client.post(
                "/api/questions/submit",
                headers=stu2_hdr,
                json={
                    "question_id": q_score_id,
                    "code_content": "def ticket_total(pair):\n    a, b = pair\n    return a * 28 + b * 16\n",
                },
            )
            assert r_s2_v2.status_code == 201

            ev_after_resubmit = client.get("/api/analytics/student-evaluation", headers=stu2_hdr).json()
            assert ev_after_resubmit["mastery_overview"]["avg_published_score"] == 65.0, ev_after_resubmit["mastery_overview"]
            assert ev_after_resubmit["mastery_overview"]["pending_review_count"] == 1
            assert ev_after_resubmit["student_info"]["rank_in_class"] is None, "已确认题数 < 3 时不应输出排名"
            assert "已完成" not in ev_after_resubmit["ai_diagnosis"]["overall_summary"]

            # 教师画像中，仅 1 题已确认的学生不应被评为“稳健领跑”
            portrait = client.get("/api/analytics/class-portrait", headers=adm_hdr).json()
            stu2_card = next(p for p in portrait["student_portraits"] if p["username"] == "student02")
            assert stu2_card["tier_label"] != "稳健领跑", stu2_card

            # 关闭该题 -> 学生历史已确认分 65.0 仍须保留在报告与归档记录中
            r_close = client.post(f"/api/questions/{q_score_id}/close", headers=tch1_hdr)
            assert r_close.status_code == 200
            ev_after_close = client.get("/api/analytics/student-evaluation", headers=stu2_hdr).json()
            assert ev_after_close["mastery_overview"]["avg_published_score"] == 65.0, ev_after_close["mastery_overview"]
            assert len(ev_after_close["mastery_overview"]["archived_published_records"]) == 1
            print("[GUARD 4 PASS] 重交待审保旧确认分、关题保留归档分、小样本停排名停标签全部通过")

            # =========================================================
            # 5. 56 个增量隐藏用例幂等同步脚本验证（老库升级路径）
            # =========================================================
            from app.models import QuestionTestCase
            from app.sync_hidden_cases import sync_extra_hidden_cases

            with SessionLocal() as db:
                # 新库已含全部 56 条，首次运行应 added=0, skipped=56
                s1 = sync_extra_hidden_cases(db)
                assert s1["questions_matched"] == 17 and s1["added"] == 0 and s1["skipped"] == 56, s1
                # 模拟老库缺少 1 条隐藏用例，运行后应精确补回 1 条且再次运行 added=0
                one_extra = db.scalar(
                    select(QuestionTestCase).where(QuestionTestCase.description == "补充检验 1-1")
                )
                assert one_extra is not None
                db.delete(one_extra)
                db.commit()
                s2 = sync_extra_hidden_cases(db)
                assert s2["added"] == 1 and s2["skipped"] == 55, s2
                s3 = sync_extra_hidden_cases(db)
                assert s3["added"] == 0 and s3["skipped"] == 56, s3
            print("[GUARD 5 PASS] sync_hidden_cases 幂等增量同步验证通过")

        engine.dispose()
    print("\nALL_ASSESSMENT_GUARDRAIL_CHECKS_PASSED")


if __name__ == "__main__":
    main()
