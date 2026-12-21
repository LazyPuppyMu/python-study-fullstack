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

    print("\nALL_ACCEPTANCE_FIX_CHECKS_PASSED")


if __name__ == "__main__":
    main()
