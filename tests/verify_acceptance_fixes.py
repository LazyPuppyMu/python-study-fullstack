"""Python 课练 v3 验收问题 F1/F5/F6/F7 后端与契约回归测试（隔离临时库）。"""
from __future__ import annotations

import concurrent.futures
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _hex_to_rgb(hex_color: str) -> tuple[int, int, int]:
    h = hex_color.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def _rel_luminance(rgb: tuple[int, int, int]) -> float:
    def _lin(c: int) -> float:
        s = c / 255.0
        return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4

    r, g, b = rgb
    return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)


def contrast_ratio(fg_hex: str, bg_hex: str) -> float:
    l1 = _rel_luminance(_hex_to_rgb(fg_hex))
    l2 = _rel_luminance(_hex_to_rgb(bg_hex))
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="pyke_acceptance_fixes_") as tmpdir:
        db_file = Path(tmpdir) / "fixes.db"
        os.environ["DATABASE_URL"] = f"sqlite:///{db_file.as_posix()}"
        os.environ["DEEPSEEK_API_KEY"] = ""
        os.environ["SUBMIT_RATE_LIMIT_PER_MIN"] = "200"

        from fastapi.testclient import TestClient
        from sqlalchemy import select
        from app.auth import hash_password
        from app.database import SessionLocal
        from app.main import app
        from app.models import ClassGroup, ClassStudent, SubmissionReview, User, utcnow

        with TestClient(app) as client:
            adm_h = {"Authorization": f"Bearer {client.post('/api/auth/login', data={'username': 'admin', 'password': 'admin123'}).json()['access_token']}"}
            tch_h = {"Authorization": f"Bearer {client.post('/api/auth/login', data={'username': 'teacher01', 'password': '123456'}).json()['access_token']}"}

            # 准备甲乙两班、各一名合成学生及同一任课教师，另建第二位同权限教师测并发
            with SessionLocal() as db:
                t1 = db.scalar(select(User).where(User.username == "teacher01"))
                sa = User(username="acc_stu_jia", password_hash=hash_password("123456"), role="student")
                sb = User(username="acc_stu_yi", password_hash=hash_password("123456"), role="student")
                db.add_all([sa, sb])
                db.flush()
                ca = ClassGroup(name="甲班-验收", term="2026秋", teacher_id=t1.id)
                cb = ClassGroup(name="乙班-验收", term="2026秋", teacher_id=t1.id)
                db.add_all([ca, cb])
                db.flush()
                db.add_all([
                    ClassStudent(class_id=ca.id, student_id=sa.id),
                    ClassStudent(class_id=cb.id, student_id=sb.id),
                ])
                db.commit()
                ca_id, cb_id = ca.id, cb.id

            sa_h = {"Authorization": f"Bearer {client.post('/api/auth/login', data={'username': 'acc_stu_jia', 'password': '123456'}).json()['access_token']}"}
            sb_h = {"Authorization": f"Bearer {client.post('/api/auth/login', data={'username': 'acc_stu_yi', 'password': '123456'}).json()['access_token']}"}

            # =========================================================
            # F1-A: 局部发题（仅发甲班）+ 6 版不回流 + 第 7 版重交 + 并发防双发
            # =========================================================
            r_q = client.post(
                "/api/questions/",
                headers=tch_h,
                json={
                    "title": "统计及格人数",
                    "description": "统计列表中 >= 60 的人数",
                    "requirement": "包含等号 >= 60",
                    "entry_point": "count_pass",
                    "task_level": "basic",
                    "target_class_ids": [ca_id],
                    "status": "published",
                    "test_cases": [
                        {"description": "公开-含60边界", "input_data": "[59, 60, 80]", "expected_output": "2", "is_hidden": False},
                        {"description": "隐藏-空列表", "input_data": "[]", "expected_output": "0", "is_hidden": True},
                    ],
                    "rubrics": [{"criterion": "正确性", "score": 100, "type": "logic", "description": "含等号"}],
                },
            )
            assert r_q.status_code == 201, r_q.text
            qid = r_q.json()["id"]
            assert r_q.json()["target_class_ids"] == [ca_id]

            # 局部发题验证：甲班可见，乙班不可见且详情/预览/提交均 403
            jia_qids = [q["id"] for q in client.get("/api/questions/", headers=sa_h).json()["items"]]
            yi_qids = [q["id"] for q in client.get("/api/questions/", headers=sb_h).json()["items"]]
            assert qid in jia_qids and qid not in yi_qids, "局部发题隔离失败"
            assert client.get(f"/api/questions/{qid}", headers=sb_h).status_code == 403
            assert client.post(f"/api/questions/{qid}/preview-run", headers=sb_h, json={"code_content": "def count_pass(s): return 0"}).status_code == 403
            assert client.post("/api/questions/submit", headers=sb_h, json={"question_id": qid, "code_content": "def count_pass(s): return 0"}).status_code == 403

            # F5 独立样例预览：在正式提交前反复试跑正确和错误代码，不增加提交数/待审数，不泄露隐藏用例
            r_prev_ok = client.post(
                f"/api/questions/{qid}/preview-run",
                headers=sa_h,
                json={"code_content": "def count_pass(scores):\n    return sum(1 for x in scores if x >= 60)\n"},
            )
            assert r_prev_ok.status_code == 200, r_prev_ok.text
            prev_ok = r_prev_ok.json()
            assert prev_ok["counts_as_submission"] is False
            assert len(prev_ok["results"]) == 1 and prev_ok["results"][0]["passed"] is True
            r_prev_err = client.post(
                f"/api/questions/{qid}/preview-run",
                headers=sa_h,
                json={"code_content": "def count_pass(scores):\n    return sum(1 for x in scores if x > 60)\n"},
            )
            assert r_prev_err.status_code == 200
            assert r_prev_err.json()["results"][0]["passed"] is False
            assert len(client.get("/api/questions/my-submissions", headers=sa_h).json()["items"]) == 0
            print("[PASS F5] 独立样例预览不接触隐藏用例、正确与错误样例均准确、不新增提交")

            # 甲班学生同一题连续提交 6 版
            subs = []
            for i in range(6):
                r = client.post(
                    "/api/questions/submit",
                    headers=sa_h,
                    json={
                        "question_id": qid,
                        "code_content": f"def count_pass(scores):\n    # v{i+1}\n    return sum(1 for x in scores if x >= 60)\n",
                        "used_ai": False,
                    },
                )
                assert r.status_code == 201
                subs.append(r.json())

            pend_before = client.get(
                f"/api/questions/reviews/pending?latest_only=true&class_id={ca_id}&question_id={qid}",
                headers=tch_h,
            ).json()["items"]
            assert len(pend_before) == 1
            assert pend_before[0]["submission_id"] == subs[5]["id"]
            assert pend_before[0]["submission_version"] == 6
            v6_rev_id = pend_before[0]["review_id"]
            v5_rev_id = subs[4]["review_id"]

            # 发布第 6 版为 91
            r_pub6 = client.post(
                f"/api/questions/reviews/{v6_rev_id}/publish",
                headers=tch_h,
                json={"final_score": 91, "teacher_feedback": "v6 confirmed", "expected_submission_id": subs[5]["id"]},
            )
            assert r_pub6.status_code == 200 and r_pub6.json()["final_score"] == 91.0

            # 刷新待审队列 -> 有效待审必须为 0，第 5 版绝不回流！
            pend_after = client.get(
                f"/api/questions/reviews/pending?latest_only=true&class_id={ca_id}&question_id={qid}",
                headers=tch_h,
            ).json()["items"]
            assert len(pend_after) == 0, f"旧稿回流未修复: {pend_after}"

            # 尝试强行单条或批量发布第 5 版 -> 必须被服务端 409 拦截
            r_v5_single = client.post(
                f"/api/questions/reviews/{v5_rev_id}/publish",
                headers=tch_h,
                json={"final_score": 75, "teacher_feedback": "old draft"},
            )
            assert r_v5_single.status_code == 409, f"历史第5版不应允许单条发布: {r_v5_single.status_code}"

            r_v5_batch = client.post(
                "/api/questions/reviews/batch-publish",
                headers=tch_h,
                json={"items": [{"review_id": v5_rev_id, "final_score": 75, "teacher_feedback": "old draft"}]},
            )
            assert r_v5_batch.status_code == 200
            assert r_v5_batch.json()["results"][0]["ok"] is False

            # 重复发布第 6 版 -> 409
            r_dup6 = client.post(
                f"/api/questions/reviews/{v6_rev_id}/publish",
                headers=tch_h,
                json={"final_score": 88, "teacher_feedback": "dup"},
            )
            assert r_dup6.status_code == 409

            # 三端均分核对：个人评估 & 班级画像均为 91.0，待审数 0
            stu_eval = client.get("/api/analytics/student-evaluation", headers=sa_h).json()
            cls_port = client.get(f"/api/analytics/class-portrait?class_id={ca_id}", headers=tch_h).json()
            assert stu_eval["mastery_overview"]["avg_published_score"] == 91.0
            assert cls_port["kpis"]["avg_published_score"] == 91.0
            assert cls_port["scope_info"]["pending_reviews"] == 0

            # F1-B: 历史双发布兼容快照验证（直接向隔离库写入第 5 版 75 的历史 published 状态）
            with SessionLocal() as db:
                r5 = db.get(SubmissionReview, v5_rev_id)
                r5.status = "published"
                r5.final_score = 75.0
                r5.teacher_feedback = "legacy double publish"
                r5.reviewed_at = utcnow()
                db.commit()

            stu_eval_dup = client.get("/api/analytics/student-evaluation", headers=sa_h).json()
            cls_port_dup = client.get(f"/api/analytics/class-portrait?class_id={ca_id}", headers=tch_h).json()
            assert stu_eval_dup["mastery_overview"]["avg_published_score"] == 91.0, "双发布历史快照不应把均分算成 83"
            assert cls_port_dup["kpis"]["avg_published_score"] == 91.0
            assert len(cls_port_dup["ambiguous_published_records"]) == 1
            assert len(cls_port_dup["ambiguous_published_records"][0]["published_records"]) == 2

            # F1-C: 再交第 7 版 -> 待审期间仍保留 91；预览旧快照提交被拦；确认第 7 版后更新为 96
            sub7 = client.post(
                "/api/questions/submit",
                headers=sa_h,
                json={"question_id": qid, "code_content": "def count_pass(scores):\n    # v7\n    return sum(1 for x in scores if x >= 60)\n"},
            ).json()
            assert client.get("/api/analytics/student-evaluation", headers=sa_h).json()["mastery_overview"]["avg_published_score"] == 91.0
            # 旧预期提交号（v6）尝试发布 v7 -> 409
            assert client.post(
                f"/api/questions/reviews/{sub7['review_id']}/publish",
                headers=tch_h,
                json={"final_score": 96, "teacher_feedback": "v7", "expected_submission_id": subs[5]["id"]},
            ).status_code == 409
            # 两位有权限账号（teacher01 与 admin）并发确认第 7 版 -> 仅一次成功，另一次 409
            def _try_pub(hdr):
                return client.post(
                    f"/api/questions/reviews/{sub7['review_id']}/publish",
                    headers=hdr,
                    json={"final_score": 96, "teacher_feedback": "v7 ok", "expected_submission_id": sub7["id"]},
                ).status_code

            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                codes = list(pool.map(_try_pub, [tch_h, adm_h]))
            assert sorted(codes) == [200, 409], f"并发双发保护失败: {codes}"
            assert client.get("/api/analytics/student-evaluation", headers=sa_h).json()["mastery_overview"]["avg_published_score"] == 96.0
            print("[PASS F1] 局部发题 + 6版防回流 + 历史双发布兼容与歧义清单 + 第7版重交 + 并发防双发全部通过")

            # =========================================================
            # F6: 知识库重复上传预警（同内容/改名同内容/同名新内容/跨库/不支持格式/并发）
            # =========================================================
            kb1 = client.post("/api/knowledge/bases/", headers=adm_h, json={"name": "测试库A", "description": "A"}).json()["id"]
            kb2 = client.post("/api/knowledge/bases/", headers=adm_h, json={"name": "测试库B", "description": "B"}).json()["id"]

            u1 = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb1)}, files={"file": ("note.txt", b"pass >= 60", "text/plain")})
            assert u1.status_code == 201
            doc1_id = u1.json()["id"]

            # 同名同内容 -> 409 same_content
            u2 = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb1)}, files={"file": ("note.txt", b"pass >= 60", "text/plain")})
            assert u2.status_code == 409 and u2.json()["detail"]["conflict_type"] == "same_content"

            # 改名同内容 -> 409 same_content
            u3 = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb1)}, files={"file": ("renamed.txt", b"pass >= 60", "text/plain")})
            assert u3.status_code == 409 and u3.json()["detail"]["conflict_type"] == "same_content"
            assert len(client.get(f"/api/documents/kb/{kb1}", headers=adm_h).json()["items"]) == 1

            # 同名改内容 -> 先 409 same_filename_new_content，带 duplicate_action=new_version 生成 v2 且保留 v1
            u4 = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb1)}, files={"file": ("note.txt", b"pass >= 60 updated", "text/plain")})
            assert u4.status_code == 409 and u4.json()["detail"]["conflict_type"] == "same_filename_new_content"
            u4_v2 = client.post(
                "/api/documents/upload",
                headers=adm_h,
                data={"kb_id": str(kb1), "duplicate_action": "new_version"},
                files={"file": ("note.txt", b"pass >= 60 updated", "text/plain")},
            )
            assert u4_v2.status_code == 201
            assert u4_v2.json()["version"] == 2 and u4_v2.json()["parent_document_id"] == doc1_id

            # 不同库互不干扰
            u_kb2 = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb2)}, files={"file": ("note.txt", b"pass >= 60", "text/plain")})
            assert u_kb2.status_code == 201

            # 不支持格式 .xyz 仍返回 400
            u_bad = client.post("/api/documents/upload", headers=adm_h, data={"kb_id": str(kb1)}, files={"file": ("bad.xyz", b"xyz", "application/octet-stream")})
            assert u_bad.status_code == 400

            # 并发重复上传 -> 仅 1 次 201，另 1 次 409
            def _upload_concurrent(_idx):
                return client.post(
                    "/api/documents/upload",
                    headers=adm_h,
                    data={"kb_id": str(kb2)},
                    files={"file": ("concurrent.txt", b"unique concurrent content", "text/plain")},
                ).status_code

            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                up_codes = list(pool.map(_upload_concurrent, [1, 2]))
            assert sorted(up_codes) == [201, 409], f"并发重复上传未拦截: {up_codes}"
            print("[PASS F6] 知识库同内容/改名同内容/同名新版本/跨库隔离/不支持格式/并发重复上传全部通过")

            # =========================================================
            # F7: 对比度未取整精确校验（全部 >= 4.5:1）
            # =========================================================
            pairs = [
                (".level-badge.level-basic", "#0b6b3a", "#e7f6ee"),
                (".card.todo.featured .level-badge.level-basic", "#a8f9cf", "#0c3b24"),
                (".level-badge.level-challenge", "#b71c1c", "#fdecec"),
                (".card.todo.featured .level-badge.level-challenge", "#ffd4d4", "#5c1616"),
                (".ai-used-badge.solo", "#0b6b3a", "#e8f6ef"),
                (".ai-used-badge.used", "#9a5200", "#fff3df"),
            ]
            for name, fg, bg in pairs:
                ratio = contrast_ratio(fg, bg)
                assert ratio >= 4.5, f"{name} ({fg} on {bg}) 对比度不足: {ratio:.4f}"
                print(f"[PASS F7] {name}: {fg} on {bg} = {ratio:.4f}:1 (>= 4.5)")

            # =========================================================
            # F8: 侧边栏 AI 辅导上下文感知（眼睛）+ 自动公开样例沙箱试跑（手）+ 隐私/挑战题护栏
            # =========================================================
            sub_cnt_before_ai = len(client.get("/api/questions/my-submissions", headers=sa_h).json()["items"])

            # 1) 旧版契约 {kb_id, query} 向后兼容
            r_legacy = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={"kb_id": kb1, "query": "什么是列表推导式？"},
            )
            assert r_legacy.status_code == 200 and len(r_legacy.json()["answer"]) > 10
            assert "run_summary" not in r_legacy.json()

            # 2) 空模板直接点「给我下一步思路提示」-> 跳过沙箱但识别题面与入口函数
            r_starter = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={
                    "kb_id": kb1,
                    "query": "给我下一步思路提示",
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    pass\n",
                },
            )
            assert r_starter.status_code == 200, r_starter.text
            d_starter = r_starter.json()
            assert d_starter["run_summary"]["executed_by"] == "skipped"
            assert "统计及格人数" in d_starter["answer"] and "count_pass" in d_starter["answer"]

            # 3) 学生写了错解（> 60 漏掉等号）且没点运行样例 -> 后端自动试跑公开样例（不碰隐藏用例）
            r_auto = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={
                    "kb_id": kb1,
                    "query": "为什么测试没通过",
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    return sum(1 for x in scores if x > 60)\n",
                },
            )
            assert r_auto.status_code == 200, r_auto.text
            d_auto = r_auto.json()
            rs = d_auto["run_summary"]
            assert rs["executed_by"] == "server_auto"
            assert rs["total_count"] == 1 and rs["passed_count"] == 0, f"仅应运行1个公开样例，绝不碰隐藏用例: {rs}"
            assert "[59, 60, 80]" in d_auto["answer"] and "隐藏-空列表" not in d_auto["answer"]

            # 4) 只 print 不 return -> 自动识别 return_none_with_print
            r_none = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={
                    "kb_id": kb1,
                    "query": "给我下一步思路提示",
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    print(sum(1 for x in scores if x >= 60))\n",
                },
            )
            assert r_none.status_code == 200
            d_none = r_none.json()
            assert d_none["run_summary"]["return_none_with_print"] is True
            assert "return" in d_none["answer"]

            # 5) 复用前端缓存的试运行结果 -> executed_by == client_cache
            r_cached = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={
                    "kb_id": kb1,
                    "query": "帮我检查逻辑边界",
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    return sum(1 for x in scores if x >= 60)\n",
                    "client_run": {
                        "mode": "pyodide",
                        "code_matched": True,
                        "results": [
                            {"label": "公开-含60边界", "input": "[59, 60, 80]", "expected": "2", "actual": "2", "passed": True, "error": ""}
                        ],
                    },
                },
            )
            assert r_cached.status_code == 200
            assert r_cached.json()["run_summary"]["executed_by"] == "client_cache"
            assert r_cached.json()["run_summary"]["passed_count"] == 1

            # 6) 跨班未授权学生访问该题 AI 辅导 -> 403
            r_unauth = client.post(
                "/api/knowledge/chat",
                headers=sb_h,
                json={"kb_id": kb1, "query": "帮我看看", "question_id": qid},
            )
            assert r_unauth.status_code == 403

            # 7) 挑战题后端硬拦截 AI 辅导 -> 400
            r_ch_q = client.post(
                "/api/questions/",
                headers=tch_h,
                json={
                    "title": "挑战题-禁止AI辅导",
                    "description": "独立实现",
                    "requirement": "禁止AI",
                    "entry_point": "solo_fn",
                    "task_level": "challenge",
                    "target_class_ids": [ca_id],
                    "status": "published",
                    "test_cases": [{"input_data": "1", "expected_output": "1", "is_hidden": False}],
                    "rubrics": [{"criterion": "正确性", "score": 100, "type": "logic"}],
                },
            )
            assert r_ch_q.status_code == 201
            ch_qid = r_ch_q.json()["id"]
            r_ch_chat = client.post(
                "/api/knowledge/chat",
                headers=sa_h,
                json={"kb_id": kb1, "query": "给我提示", "question_id": ch_qid},
            )
            assert r_ch_chat.status_code == 400

            # 8) 自动试跑绝不产生额外正式提交记录
            sub_cnt_after_ai = len(client.get("/api/questions/my-submissions", headers=sa_h).json()["items"])
            assert sub_cnt_after_ai == sub_cnt_before_ai
            print("[PASS F8] 侧边栏 AI 辅导上下文感知、自动公开样例试跑、隐藏用例隔离、跨班403与挑战题400拦截全部通过")

            # =========================================================
            # F9: 脚本精简标注 + 逐行白话建议 + 48h学生复议 + 邀请码扫码注册入班 + Excel批量导入
            # =========================================================
            # F9-1: 模拟 GPT Computer Use 触发重复暴涨预警 -> 精简去重 + script_suspected 徽章 + 行级白话建议
            r_bot = client.post(
                "/api/questions/submit",
                headers=sa_h,
                json={
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    print(sum(1 for x in scores if x >= 60))\n",
                    "used_ai": False,
                    "behavior_metrics": {
                        "burst_count": 134,
                        "tab_switch_count": 1,
                        "anomaly_note": "2 秒内累计异常暴涨 +74 字符；2 秒内累计异常暴涨 +75 字符；2 秒内累计异常暴涨 +76 字符",
                    },
                },
            )
            assert r_bot.status_code == 201, r_bot.text
            bot_sub = r_bot.json()
            assert len(bot_sub["ai_line_suggestions"]) >= 1
            assert bot_sub["ai_line_suggestions"][0]["line"] == 2
            rev_bot = client.get(f"/api/questions/reviews/{bot_sub['review_id']}", headers=tch_h).json()
            assert "script_suspected" in rev_bot["risk_flags"]
            assert any("疑似脚本" in b["label"] for b in rev_bot["risk_badges"])
            assert "+76" in rev_bot["warning_summary"] and "+74" not in rev_bot["warning_summary"]

            # F9-2: 90 秒内从 0 分骤升至 100 分 -> 触发 sudden_jump
            r_jump = client.post(
                "/api/questions/submit",
                headers=sa_h,
                json={
                    "question_id": qid,
                    "code_content": "def count_pass(scores):\n    return sum(1 for x in scores if x >= 60)\n",
                    "used_ai": False,
                },
            )
            assert r_jump.status_code == 201
            jump_sub = r_jump.json()
            rev_jump = client.get(f"/api/questions/reviews/{jump_sub['review_id']}", headers=tch_h).json()
            assert "sudden_jump" in rev_jump["risk_flags"]

            # F9-3: 48 小时学生异议复议闭环（发布 -> 申诉重回待审标红 -> 防二次申诉409 -> 教师重发解决）
            r_pub_j = client.post(
                f"/api/questions/reviews/{jump_sub['review_id']}/publish",
                headers=tch_h,
                json={"final_score": 85, "teacher_feedback": "核对通过"},
            )
            assert r_pub_j.status_code == 200
            res_before_app = client.get(f"/api/questions/submissions/{jump_sub['id']}/result", headers=sa_h).json()
            assert res_before_app["can_appeal"] is True

            r_app = client.post(
                f"/api/questions/submissions/{jump_sub['id']}/appeal",
                headers=sa_h,
                json={"reason": "全部公开与隐藏用例均已通过，申请核对扣分点"},
            )
            assert r_app.status_code == 200 and r_app.json()["appeal_status"] == "pending"
            # 重复申诉拦截
            r_app_dup = client.post(
                f"/api/questions/submissions/{jump_sub['id']}/appeal",
                headers=sa_h,
                json={"reason": "重复申诉"},
            )
            assert r_app_dup.status_code in (400, 409)
            # 教师待复核队列中应带 student_appeal 标红
            rev_appealed = client.get(f"/api/questions/reviews/{jump_sub['review_id']}", headers=tch_h).json()
            assert rev_appealed["status"] == "pending" and "student_appeal" in rev_appealed["risk_flags"]
            # 教师重新发布后复议状态为 resolved 且不可再申诉
            r_repub = client.post(
                f"/api/questions/reviews/{jump_sub['review_id']}/publish",
                headers=tch_h,
                json={"final_score": 98, "teacher_feedback": "复议核实通过，调整为 98 分"},
            )
            assert r_repub.status_code == 200
            res_after_app = client.get(f"/api/questions/submissions/{jump_sub['id']}/result", headers=sa_h).json()
            assert res_after_app["appeal_status"] == "resolved" and res_after_app["can_appeal"] is False and res_after_app["final_score"] == 98.0

            # F9-4: 教师邀请码生成/刷新 + 扫码新学生自助注册入班 + 已有学生加入 + 关闭拦截
            r_inv = client.post(f"/api/classes/{ca_id}/invite-code", headers=tch_h, json={"refresh": True, "enabled": True})
            assert r_inv.status_code == 200
            inv_code = r_inv.json()["invite_code"]
            assert len(inv_code) >= 6
            r_inv_pub = client.get(f"/api/classes/invite/{inv_code}")
            assert r_inv_pub.status_code == 200 and r_inv_pub.json()["class_id"] == ca_id

            # 新学生扫码自助注册入班
            r_reg_join = client.post(
                "/api/auth/register-join",
                json={"username": "qr_stu_new01", "password": "pw123456", "invite_code": inv_code},
            )
            assert r_reg_join.status_code == 201, r_reg_join.text
            new_stu_h = {"Authorization": f"Bearer {r_reg_join.json()['access_token']}"}
            assert qid in [q["id"] for q in client.get("/api/questions/", headers=new_stu_h).json()["items"]]

            # 已有学生凭邀请码入班（幂等）
            r_join_old = client.post("/api/classes/join", headers=sb_h, json={"invite_code": inv_code})
            assert r_join_old.status_code == 200 and r_join_old.json()["joined"] is True
            r_join_dup = client.post("/api/classes/join", headers=sb_h, json={"invite_code": inv_code})
            assert r_join_dup.status_code == 200 and r_join_dup.json()["already_member"] is True

            # 关闭邀请码后不可再扫码加入
            assert client.post(f"/api/classes/{ca_id}/invite-code", headers=tch_h, json={"enabled": False}).status_code == 200
            assert client.get(f"/api/classes/invite/{inv_code}").status_code == 404

            # F9-5: 管理员模板下载 + Excel (.xlsx) 预览与幂等批量建班建号
            r_tpl = client.get("/api/admin/roster-template", headers=adm_h)
            assert r_tpl.status_code == 200 and "班级名称" in r_tpl.content.decode("utf-8-sig")

            import io as _io
            import openpyxl as _openpyxl
            wb = _openpyxl.Workbook()
            ws = wb.active
            ws.append(["班级名称", "学期", "授课教师账号", "教师初始密码", "学生账号", "学生初始密码"])
            ws.append(["数据科学2601", "2026秋", "tch_ds_01", "123456", "ds_stu_01", "123456"])
            ws.append(["数据科学2601", "2026秋", "tch_ds_01", "123456", "ds_stu_02", "123456"])
            ws.append(["人工智能2602", "2026秋", "tch_ai_01", "123456", "ai_stu_01", "123456"])
            xlsx_buf = _io.BytesIO()
            wb.save(xlsx_buf)
            xlsx_bytes = xlsx_buf.getvalue()

            r_prev = client.post(
                "/api/admin/roster-import/preview",
                headers=adm_h,
                files={"file": ("roster.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev.status_code == 200, r_prev.text
            ps = r_prev.json()["summary"]
            assert ps["new_teachers"] == 2 and ps["new_classes"] == 2 and ps["new_students"] == 3

            r_comm = client.post(
                "/api/admin/roster-import/commit",
                headers=adm_h,
                files={"file": ("roster.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_comm.status_code == 200, r_comm.text
            cs = r_comm.json()["summary"]
            assert cs["created_teachers"] == 2 and cs["created_classes"] == 2 and cs["created_students"] == 3 and cs["added_memberships"] == 3

            # 二次导入完全幂等（不重复新建）
            r_comm2 = client.post(
                "/api/admin/roster-import/commit",
                headers=adm_h,
                files={"file": ("roster.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_comm2.status_code == 200
            cs2 = r_comm2.json()["summary"]
            assert cs2["created_teachers"] == 0 and cs2["created_classes"] == 0 and cs2["created_students"] == 0 and cs2["added_memberships"] == 0
            print("[PASS F9] 脚本精简徽章 + 异常跳变 + 逐行白话建议 + 48h学生复议 + 邀请码扫码注册入班 + Excel批量建班建号全部通过")

    print("\nALL_ACCEPTANCE_FIX_CHECKS_PASSED")


if __name__ == "__main__":
    main()
