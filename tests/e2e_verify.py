from __future__ import annotations

import os
import sys
import tempfile
import time
import secrets
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_tmp_dir = tempfile.TemporaryDirectory(prefix="pyke_test_")
TMP_DB = Path(_tmp_dir.name) / "check.db"

# 独立数据库、临时签名和本地规则评分。测试不会继承个人模型配置。
os.environ.update(
    DATABASE_URL=f"sqlite:///{TMP_DB.as_posix()}",
    JWT_SECRET=secrets.token_hex(32),
    DEEPSEEK_API_KEY="",
    SEED_ADMIN_PASSWORD="admin123",
    SEED_TEACHER_PASSWORD="123456",
    SEED_STUDENT_PASSWORD="123456",
    CHALLENGE_MIN_DURATION_SEC="8",
    SUBMIT_RATE_LIMIT_PER_MIN="8",
    SANDBOX_TIMEOUT_SEC="3",
)
os.environ["SERVE_FRONTEND_DIR"] = str(ROOT / "frontend")

sys.path.insert(0, str(ROOT / "backend"))

from fastapi.testclient import TestClient  # noqa: E402
from app.database import engine  # noqa: E402
from app.main import app  # noqa: E402


def run_e2e():
    with TestClient(app) as client:
        # 1. 健康检查与同源静态前端检查
        r = client.get("/api/health")
        assert r.status_code == 200 and r.json()["status"] == "ok", r.text
        r_html = client.get("/")
        assert r_html.status_code == 200 and "config.js" in r_html.text
        r_cfg = client.get("/config.js")
        assert r_cfg.status_code == 200 and "__PYKE_CONFIG__" in r_cfg.text

        # 协作方可能通过 OpenAPI 生成客户端，兼容路由也要有唯一的操作标识。
        spec = client.get("/openapi.json")
        assert spec.status_code == 200
        paths = spec.json()["paths"]
        assert {"/api/knowledge/bases/", "/api/knowledge-bases/"} <= paths.keys()
        ids = [op["operationId"] for route in paths.values()
               for op in route.values() if isinstance(op, dict) and "operationId" in op]
        assert ids and len(ids) == len(set(ids)), "OpenAPI 操作标识重复"

        # 2. 管理员登录 + 建新学生 + 班级 CRUD 持久化验证
        r_adm = client.post("/api/auth/login", data={"username": "admin", "password": "admin123"})
        assert r_adm.status_code == 200, r_adm.text
        adm_hdr = {"Authorization": f"Bearer {r_adm.json()['access_token']}"}

        r_u = client.post(
            "/api/users",
            headers=adm_hdr,
            json={"username": "student03", "password": "123456", "role": "student"},
        )
        assert r_u.status_code == 201, r_u.text
        stu3_id = r_u.json()["id"]

        r_cls = client.get("/api/classes/", headers=adm_hdr)
        assert r_cls.status_code == 200 and len(r_cls.json()["items"]) >= 1
        cls0 = r_cls.json()["items"][0]
        r_cls_up = client.put(
            f"/api/classes/{cls0['id']}",
            headers=adm_hdr,
            json={
                "name": cls0["name"],
                "term": cls0["term"],
                "teacher_id": cls0["teacher_id"],
                "student_ids": cls0["student_ids"] + [stu3_id],
            },
        )
        assert r_cls_up.status_code == 200 and stu3_id in r_cls_up.json()["student_ids"]

        # 3. 教师登录 + 上传讲义 + AI 生成草稿题并发布
        r_tch = client.post("/api/auth/login", data={"username": "teacher01", "password": "123456"})
        assert r_tch.status_code == 200
        tch_hdr = {"Authorization": f"Bearer {r_tch.json()['access_token']}"}

        kbs = client.get("/api/knowledge/bases/", headers=tch_hdr).json()["items"]
        assert len(kbs) >= 1
        kb_id = kbs[0]["id"]

        r_up = client.post(
            "/api/documents/upload",
            headers=tch_hdr,
            data={"kb_id": str(kb_id)},
            files={"file": ("extra_notes.md", "# 列表推导式\n使用 `[x for x in nums if x > 0]` 过滤正数。".encode("utf-8"), "text/markdown")},
        )
        assert r_up.status_code == 201, r_up.text

        r_gen = client.post(
            "/api/questions/ai-generate",
            headers=tch_hdr,
            json={"kb_id": kb_id, "topic": "过滤正整数并排序", "entry_point": "filter_positive"},
        )
        assert r_gen.status_code == 201, r_gen.text
        gen_q_id = r_gen.json()["question_id"]
        assert r_gen.json()["generated_data"]["status"] == "draft"

        r_pub_q = client.post(f"/api/questions/{gen_q_id}/publish", headers=tch_hdr)
        assert r_pub_q.status_code == 200 and r_pub_q.json()["status"] == "published"

        # 4. 学生登录 + 题目列表隐藏用例隔离校验 + 知识库问答 + 沙箱拦截与满分提交
        r_stu = client.post("/api/auth/login", data={"username": "student01", "password": "123456"})
        assert r_stu.status_code == 200
        stu_hdr = {"Authorization": f"Bearer {r_stu.json()['access_token']}"}

        stu_qs = client.get("/api/questions/", headers=stu_hdr).json()["items"]
        assert len(stu_qs) >= 18  # 17 预置 + 1 新发布
        q1 = next(q for q in stu_qs if q["entry_point"] == "ticket_total")
        assert all(not c["is_hidden"] for c in q1["test_cases"]), "学生端严禁泄露隐藏用例"

        r_chat = client.post(
            "/api/knowledge/chat",
            headers=stu_hdr,
            json={"kb_id": kb_id, "query": "展览门票这道题怎么用列表索引取值？"},
        )
        assert r_chat.status_code == 200 and len(r_chat.json()["answer"]) > 10

        # 恶意系统调用拦截测试
        r_bad = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={"question_id": q1["id"], "code_content": "import os\ndef ticket_total(counts):\n    return 0\n"},
        )
        assert r_bad.status_code == 201 and r_bad.json()["test_score"] == 0.0
        assert "禁止导入" in r_bad.json()["test_log"]

        # 正确代码提交测试（含幂等键校验）
        good_code = "def ticket_total(counts):\n    # 全价28，学生16\n    return counts[0] * 28 + counts[1] * 16\n"
        r_good = client.post(
            "/api/questions/submit",
            headers={**stu_hdr, "X-Idempotency-Key": "idem_test_001"},
            json={"question_id": q1["id"], "code_content": good_code},
        )
        assert r_good.status_code == 201, r_good.text
        sub_data = r_good.json()
        assert sub_data["test_score"] == 100.0
        assert sub_data["published"] is False and sub_data["final_score"] is None
        sub_id = sub_data["submission_id"]

        # 重复幂等键不重复入库
        r_dup = client.post(
            "/api/questions/submit",
            headers={**stu_hdr, "X-Idempotency-Key": "idem_test_001"},
            json={"question_id": q1["id"], "code_content": good_code},
        )
        assert r_dup.json()["submission_id"] == sub_id

        # 5. 教师端查看待复核队列 -> 发布成绩 + 批量发布接口验证
        pending = client.get("/api/questions/reviews/pending", headers=tch_hdr).json()["items"]
        assert len(pending) >= 2
        good_rev = next(r for r in pending if r["submission_id"] == sub_id)
        bad_rev = next(r for r in pending if r["submission_id"] == r_bad.json()["submission_id"])

        r_pub_rev = client.post(
            f"/api/questions/reviews/{good_rev['review_id']}/publish",
            headers=tch_hdr,
            json={"final_score": 98, "teacher_feedback": "逻辑清晰，五组用例全过！"},
        )
        assert r_pub_rev.status_code == 200 and r_pub_rev.json()["published"] is True

        # F1 新契约：同一生同一题第 2 版已发布后，历史第 1 版旧稿禁止经批量入口再次发布
        r_old_batch = client.post(
            "/api/questions/reviews/batch-publish",
            headers=tch_hdr,
            json={"items": [{"review_id": bad_rev["review_id"], "final_score": 0, "teacher_feedback": "旧稿应被拦截"}]},
        )
        assert r_old_batch.status_code == 200 and r_old_batch.json()["results"][0]["ok"] is False

        # 使用另一名学生（student02）提交 0 分最新稿，验证批量发布 + H05 零分已发布不误判
        r_stu2 = client.post("/api/auth/login", data={"username": "student02", "password": "123456"})
        stu2_hdr = {"Authorization": f"Bearer {r_stu2.json()['access_token']}"}
        r_bad2 = client.post(
            "/api/questions/submit",
            headers=stu2_hdr,
            json={"question_id": q1["id"], "code_content": "import os\ndef sum_positive(values):\n    return 0\n"},
        )
        assert r_bad2.status_code == 201 and r_bad2.json()["test_score"] == 0.0
        bad2_rev_id = r_bad2.json()["review_id"]
        r_batch = client.post(
            "/api/questions/reviews/batch-publish",
            headers=tch_hdr,
            json={"items": [{"review_id": bad2_rev_id, "final_score": 0, "teacher_feedback": "禁止导入系统模块"}]},
        )
        assert r_batch.status_code == 200 and r_batch.json()["results"][0]["ok"] is True

        # 6. 学生查询最终成绩（含最终 0 分已发布不误判校验 H05）
        res_good = client.get(f"/api/questions/submissions/{sub_id}/result", headers=stu_hdr).json()
        assert res_good["published"] is True and res_good["final_score"] == 98.0

        res_zero = client.get(
            f"/api/questions/submissions/submission_id/result?submission_id={r_bad2.json()['submission_id']}",
            headers=stu2_hdr,
        ).json()
        assert res_zero["published"] is True and res_zero["final_score"] == 0.0

        # 6.5 双视角 AI 学情评价与班级画像权限隔离验证
        r_stu_eval = client.get("/api/analytics/student-evaluation", headers=stu_hdr)
        assert r_stu_eval.status_code == 200, r_stu_eval.text
        eval_body = r_stu_eval.json()
        assert len(eval_body["radar"]["axes"]) == 5
        assert len(eval_body["mastery_overview"]["modules"]) == 5
        assert "overall_summary" in eval_body["ai_diagnosis"]

        # 学生严禁访问教师/管理员专属的班级 AI 学情画像
        r_stu_forbidden = client.get("/api/analytics/class-portrait", headers=stu_hdr)
        assert r_stu_forbidden.status_code == 403

        # 教师与管理员正常读取班级 AI 学情画像
        r_tch_portrait = client.get(f"/api/analytics/class-portrait?class_id={cls0['id']}", headers=tch_hdr)
        assert r_tch_portrait.status_code == 200, r_tch_portrait.text
        p_body = r_tch_portrait.json()
        assert p_body["scope_info"]["student_count"] >= 3
        assert len(p_body["error_attribution"]) == 5
        assert len(p_body["student_portraits"]) >= 3

        # 6.6 任务层级（basic/challenge）、used_ai 提交与挑战题 400 拦截验证
        r_ch_create = client.post(
            "/api/questions/",
            headers=tch_hdr,
            json={
                "title": "挑战：两数之和",
                "description": "返回两整数之和",
                "requirement": "实现 add_two(a, b)",
                "language": "python",
                "entry_point": "add_two",
                "max_score": 100,
                "task_level": "challenge",
                "status": "draft",
                "test_cases": [{"input_data": "1, 2", "expected_output": "3", "is_hidden": False}],
                "rubrics": [{"criterion": "逻辑", "score": 100, "type": "logic"}],
            },
        )
        assert r_ch_create.status_code == 201 and r_ch_create.json()["task_level"] == "challenge", r_ch_create.text
        ch_id = r_ch_create.json()["id"]

        r_ch_put = client.put(
            f"/api/questions/{ch_id}",
            headers=tch_hdr,
            json={
                "title": "挑战：两数之和（修订）",
                "description": "返回两整数之和",
                "requirement": "实现 add_two(a, b)",
                "language": "python",
                "entry_point": "add_two",
                "max_score": 100,
                "task_level": "challenge",
                "status": "published",
                "test_cases": [{"input_data": "1, 2", "expected_output": "3", "is_hidden": False}],
                "rubrics": [{"criterion": "逻辑", "score": 100, "type": "logic"}],
            },
        )
        assert r_ch_put.status_code == 200 and r_ch_put.json()["task_level"] == "challenge"

        # 挑战题携带 used_ai=true 必须被后端 400 拦截并返回指定文案
        r_ch_block = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={"question_id": ch_id, "code_content": "def add_two(a, b):\n    return a + b\n", "used_ai": True},
        )
        assert r_ch_block.status_code == 400, r_ch_block.text
        assert r_ch_block.json()["detail"] == "挑战任务要求脱机独立完成，请关闭AI学伴后重新提交！"

        # 挑战题无 attempt_token 直接脚本调接口必须被 400 拦截
        r_no_tok = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={"question_id": ch_id, "code_content": "def add_two(a, b):\n    return a + b\n", "used_ai": False},
        )
        assert r_no_tok.status_code == 400 and "作答会话令牌" in r_no_tok.json()["detail"]

        # 挑战题刚拿到令牌就瞬间提交（< 8s）被 400 拦截
        r_tok = client.post(f"/api/questions/{ch_id}/attempt-token", headers=stu_hdr)
        assert r_tok.status_code == 200 and r_tok.json()["attempt_token"]
        r_fast = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={
                "question_id": ch_id,
                "code_content": "def add_two(a, b):\n    return a + b\n",
                "used_ai": False,
                "attempt_token": r_tok.json()["attempt_token"],
            },
        )
        assert r_fast.status_code == 400 and "作答时长异常过短" in r_fast.json()["detail"]

        # 挑战题携带 webdriver_detected=true 被 400 拦截
        r_wd = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={
                "question_id": ch_id,
                "code_content": "def add_two(a, b):\n    return a + b\n",
                "used_ai": False,
                "attempt_token": r_tok.json()["attempt_token"],
                "behavior_metrics": {"webdriver_detected": True},
            },
        )
        assert r_wd.status_code == 400 and "WebDriver" in r_wd.json()["detail"]

        # 使用真实作答会话，等待其达到最短时长后验证教师端提醒。
        time.sleep(r_tok.json()["min_duration_sec"])
        valid_tok = r_tok.json()["attempt_token"]
        r_ch_ok = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={
                "question_id": ch_id,
                "code_content": "def add_two(a, b):\n    return a + b\n",
                "used_ai": False,
                "attempt_token": valid_tok,
                "behavior_metrics": {
                    "key_count": 68,
                    "backspace_count": 0,
                    "avg_interval_ms": 35.0,
                    "interval_std_ms": 3.2,
                    "duration_sec": 30.0,
                },
            },
        )
        assert r_ch_ok.status_code == 201 and r_ch_ok.json()["used_ai"] is False
        assert r_ch_ok.json()["warning_message"] == "", "过程性风控预警严禁暴露给学生端"

        # 基础题携带 used_ai=true 正常提交，且教师待复核接口同时返回 used_ai=True 与挑战题 Computer Use 预警
        r_basic_ai = client.post(
            "/api/questions/submit",
            headers=stu_hdr,
            json={"question_id": q1["id"], "code_content": good_code, "used_ai": True},
        )
        assert r_basic_ai.status_code == 201 and r_basic_ai.json()["used_ai"] is True
        pending_after = client.get("/api/questions/reviews/pending", headers=tch_hdr).json()["items"]
        ai_rev = next(r for r in pending_after if r["submission_id"] == r_basic_ai.json()["submission_id"])
        assert ai_rev["used_ai"] is True and ai_rev["task_level"] == "basic"
        ch_rev = next(r for r in pending_after if r["submission_id"] == r_ch_ok.json()["submission_id"])
        assert "Computer Use" in ch_rev["warning_message"]

        # 本组使用服务端默认的 8 次/分钟上限，重复幂等提交不重复计数。
        over_limit = client.post(
            "/api/questions/submit", headers=stu_hdr,
            json={"question_id": q1["id"], "code_content": good_code},
        )
        assert over_limit.status_code == 429, over_limit.text

        # 7. 登出吊销 Token 验证 (H03)
        client.post("/api/auth/logout", headers=stu_hdr)
        r_after_logout = client.get("/api/users/me", headers=stu_hdr)
        assert r_after_logout.status_code == 401

    engine.dispose()
    _tmp_dir.cleanup()
    print("ALL_E2E_CHECKS_PASSED")


if __name__ == "__main__":
    run_e2e()
