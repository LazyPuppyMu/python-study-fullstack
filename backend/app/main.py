from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import jwt

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import select, text, update
from sqlalchemy.orm import Session, selectinload

from .ai_service import evaluate_submission_ai, generate_question_draft_ai, knowledge_chat_ai
from .analytics_service import build_class_portrait, build_student_evaluation
from .auth import (
    bearer_scheme,
    create_access_token,
    decode_token,
    get_current_user,
    hash_password,
    require_roles,
    verify_password,
)
from .config import settings
from .database import Base, SessionLocal, engine, get_db
from .doc_parser import extract_document_text
from .models import (
    ClassGroup,
    ClassStudent,
    KBDocument,
    KnowledgeBase,
    Question,
    QuestionRubric,
    QuestionTestCase,
    RevokedToken,
    Submission,
    SubmissionReview,
    User,
    utcnow,
)
from .sandbox import run_python_sandbox
from .seed import ensure_seed_data


def _ensure_schema_columns() -> None:
    """幂等补齐新增列，保证既有 PostgreSQL 与 SQLite 库平滑升级零丢数。"""
    with engine.begin() as conn:
        if engine.dialect.name == "postgresql":
            conn.execute(text("ALTER TABLE questions ADD COLUMN IF NOT EXISTS task_level VARCHAR(20) NOT NULL DEFAULT 'basic'"))
            conn.execute(text("ALTER TABLE questions ADD COLUMN IF NOT EXISTS target_class_ids_json TEXT NOT NULL DEFAULT '[]'"))
            conn.execute(text("ALTER TABLE submissions ADD COLUMN IF NOT EXISTS used_ai BOOLEAN NOT NULL DEFAULT FALSE"))
            conn.execute(text("ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS content_sha256 VARCHAR(64) NOT NULL DEFAULT ''"))
            conn.execute(text("ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1"))
            conn.execute(text("ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS parent_document_id INTEGER NULL"))
        elif engine.dialect.name == "sqlite":
            q_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(questions)")).all()}
            if q_cols and "task_level" not in q_cols:
                conn.execute(text("ALTER TABLE questions ADD COLUMN task_level VARCHAR(20) NOT NULL DEFAULT 'basic'"))
            if q_cols and "target_class_ids_json" not in q_cols:
                conn.execute(text("ALTER TABLE questions ADD COLUMN target_class_ids_json TEXT NOT NULL DEFAULT '[]'"))
            s_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(submissions)")).all()}
            if s_cols and "used_ai" not in s_cols:
                conn.execute(text("ALTER TABLE submissions ADD COLUMN used_ai BOOLEAN NOT NULL DEFAULT 0"))
            d_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(kb_documents)")).all()}
            if d_cols and "content_sha256" not in d_cols:
                conn.execute(text("ALTER TABLE kb_documents ADD COLUMN content_sha256 VARCHAR(64) NOT NULL DEFAULT ''"))
            if d_cols and "version" not in d_cols:
                conn.execute(text("ALTER TABLE kb_documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1"))
            if d_cols and "parent_document_id" not in d_cols:
                conn.execute(text("ALTER TABLE kb_documents ADD COLUMN parent_document_id INTEGER NULL"))


def _normalize_task_level(raw: str | None) -> str:
    val = (raw or "basic").strip().lower()
    return "challenge" if val == "challenge" else "basic"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if engine.dialect.name == "postgresql":
        with engine.connect() as conn:
            conn.execute(text("SELECT pg_advisory_lock(20261203)"))
            conn.commit()
            try:
                Base.metadata.create_all(bind=engine)
                _ensure_schema_columns()
                with SessionLocal() as db:
                    ensure_seed_data(db)
            finally:
                conn.execute(text("SELECT pg_advisory_unlock(20261203)"))
                conn.commit()
    else:
        Base.metadata.create_all(bind=engine)
        _ensure_schema_columns()
        with SessionLocal() as db:
            ensure_seed_data(db)
    yield
    engine.dispose()


app = FastAPI(
    title="Python 课练 · 教-学-评三端后端服务",
    version="3.0.0",
    lifespan=lifespan,
)

origins = [o.strip() for o in settings.cors_origins.split(",") if o.strip()] or ["*"]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=origins != ["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ==================== Pydantic 请求模型 ====================


class CreateUserBody(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=4, max_length=128)
    role: str = Field(default="student")


class CreateKBBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    description: str | None = ""


class KnowledgeChatBody(BaseModel):
    kb_id: int
    query: str = Field(..., min_length=1, max_length=6000)


class ClassBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    term: str = ""
    teacher_id: int | None = None
    student_ids: list[int] = Field(default_factory=list)


class TestCaseIn(BaseModel):
    id: int | None = None
    input_data: Any = ""
    expected_output: Any = ""
    description: str | None = ""
    is_hidden: bool = False


class RubricIn(BaseModel):
    id: int | None = None
    criterion: str = Field(..., min_length=1, max_length=200)
    score: float = Field(..., gt=0)
    type: str = "logic"
    description: str | None = ""


class QuestionIn(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    description: str = ""
    requirement: str = ""
    language: str = "python"
    entry_point: str | None = None
    starter_code: str | None = None
    max_score: float = Field(default=100.0, gt=0, le=1000)
    task_level: str = "basic"
    target_class_ids: list[int] = Field(default_factory=list)
    status: str | None = "draft"
    test_cases: list[TestCaseIn] = Field(default_factory=list)
    rubrics: list[RubricIn] = Field(default_factory=list)


class AIGenerateBody(BaseModel):
    kb_id: int | None = None
    topic: str = Field(..., min_length=2, max_length=2000)
    entry_point: str | None = ""


class BehaviorMetricsIn(BaseModel):
    key_count: int = 0
    backspace_count: int = 0
    avg_interval_ms: float | None = None
    interval_std_ms: float | None = None
    duration_sec: float = 0.0
    paste_blocked_count: int = 0
    burst_count: int = 0
    tab_switch_count: int = 0
    webdriver_detected: bool = False
    anomaly_note: str = ""


class SubmitCodeBody(BaseModel):
    question_id: int
    code_content: str = Field(..., min_length=1, max_length=100_000)
    used_ai: bool = False
    attempt_token: str | None = None
    behavior_metrics: BehaviorMetricsIn | None = None


class PreviewRunBody(BaseModel):
    code_content: str = Field(..., min_length=1, max_length=100_000)


class PublishReviewBody(BaseModel):
    final_score: float = Field(..., ge=0)
    teacher_feedback: str = ""
    expected_class_id: int | None = None
    expected_question_id: int | None = None
    expected_submission_id: int | None = None
    allow_overwrite: bool = False


class BatchPublishItem(BaseModel):
    review_id: int
    final_score: float = Field(..., ge=0)
    teacher_feedback: str = ""
    expected_class_id: int | None = None
    expected_question_id: int | None = None
    expected_submission_id: int | None = None


class BatchPublishBody(BaseModel):
    items: list[BatchPublishItem] = Field(default_factory=list)
    expected_class_id: int | None = None
    expected_question_id: int | None = None
    allow_overwrite: bool = False


# ==================== 序列化辅助函数 ====================


def _iso(dt: datetime | None) -> str:
    if not dt:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _parse_target_class_ids(q: Question) -> list[int]:
    raw = getattr(q, "target_class_ids_json", "[]") or "[]"
    try:
        arr = json.loads(raw)
        if not isinstance(arr, list):
            return []
        out = sorted({int(x) for x in arr if isinstance(x, int) or (isinstance(x, str) and x.isdigit())})
        return [cid for cid in out if cid > 0]
    except Exception:
        return []


def _normalize_target_class_ids(db: Session, user: User, raw_ids: list[int] | None) -> list[int]:
    if not raw_ids:
        return []
    cleaned = sorted({int(x) for x in raw_ids if int(x) > 0})
    if not cleaned:
        return []
    existing = set(db.scalars(select(ClassGroup.id).where(ClassGroup.id.in_(cleaned))).all())
    missing = [cid for cid in cleaned if cid not in existing]
    if missing:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"指定的目标班级不存在：{missing}")
    if user.role == "teacher":
        owned = set(db.scalars(select(ClassGroup.id).where(ClassGroup.teacher_id == user.id)).all())
        forbidden = [cid for cid in cleaned if cid not in owned]
        if forbidden:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权向非本人授课班级定向发布题目")
    return cleaned


def _student_can_access_question(db: Session, user: User, q: Question) -> bool:
    if user.role != "student":
        return True
    target_cids = _parse_target_class_ids(q)
    if not target_cids:
        return True
    stu_cids = set(db.scalars(select(ClassStudent.class_id).where(ClassStudent.student_id == user.id)).all())
    return bool(stu_cids & set(target_cids))


def _serialize_question(q: Question, include_hidden: bool) -> dict[str, Any]:
    cases = []
    for c in q.test_cases:
        if c.is_hidden and not include_hidden:
            continue
        cases.append(
            {
                "id": c.id,
                "description": c.description,
                "input_data": c.input_data,
                "expected_output": c.expected_output,
                "is_hidden": c.is_hidden,
            }
        )
    rubrics = [
        {
            "id": r.id,
            "criterion": r.criterion,
            "score": r.score,
            "type": r.type,
            "description": r.description,
        }
        for r in q.rubrics
    ]
    starter = q.starter_code
    if not starter:
        starter = (
            f"def {q.entry_point}(arg):\n    # 在此处编写你的 Python 代码\n    pass\n"
            if q.entry_point
            else "# 在此处编写你的 Python 代码\n"
        )
    return {
        "id": q.id,
        "title": q.title,
        "description": q.description,
        "requirement": q.requirement,
        "language": q.language,
        "entry_point": q.entry_point,
        "starter_code": starter,
        "max_score": q.max_score,
        "task_level": _normalize_task_level(getattr(q, "task_level", "basic")),
        "target_class_ids": _parse_target_class_ids(q),
        "status": q.status,
        "creator_id": q.creator_id,
        "created_at": _iso(q.created_at),
        "test_cases": cases,
        "rubrics": rubrics,
    }


def _student_class_map(db: Session) -> dict[int, int]:
    rows = db.execute(select(ClassStudent.student_id, ClassStudent.class_id)).all()
    mapping: dict[int, int] = {}
    for sid, cid in rows:
        mapping.setdefault(sid, cid)
    return mapping


def _student_all_classes_map(db: Session) -> dict[int, set[int]]:
    rows = db.execute(select(ClassStudent.student_id, ClassStudent.class_id)).all()
    mapping: dict[int, set[int]] = {}
    for sid, cid in rows:
        mapping.setdefault(sid, set()).add(cid)
    return mapping


def _teacher_allowed_student_ids(db: Session, user: User) -> set[int] | None:
    """管理员返回 None（不限制）；教师返回本人授课班级下的学生 ID 集合。"""
    if user.role == "admin":
        return None
    class_ids = list(db.scalars(select(ClassGroup.id).where(ClassGroup.teacher_id == user.id)).all())
    if not class_ids:
        return set()
    return set(db.scalars(select(ClassStudent.student_id).where(ClassStudent.class_id.in_(class_ids))).all())


def _serialize_submission(
    sub: Submission,
    for_student: bool,
    class_map: dict[int, int] | None = None,
) -> dict[str, Any]:
    rev = sub.review
    published = bool(rev and rev.status == "published")
    crit_scores = []
    if rev and rev.criterion_scores_json:
        try:
            crit_scores = json.loads(rev.criterion_scores_json)
        except Exception:
            crit_scores = []

    return {
        "id": sub.id,
        "submission_id": sub.id,
        "review_id": rev.id if rev else None,
        "question_id": sub.question_id,
        "question_title": sub.question.title if sub.question else f"题目 #{sub.question_id}",
        "task_level": _normalize_task_level(getattr(sub.question, "task_level", "basic")) if sub.question else "basic",
        "used_ai": bool(getattr(sub, "used_ai", False)),
        "student_id": sub.student_id,
        "student_name": sub.student.username if sub.student else f"学生 #{sub.student_id}",
        "class_id": (class_map or {}).get(sub.student_id),
        "code_content": sub.code_content,
        "created_at": _iso(sub.created_at),
        "status": "published" if published else "pending",
        "is_reviewed": published,
        "published": published,
        "final_score": rev.final_score if published else None,
        "teacher_feedback": rev.teacher_feedback if published else "",
        "reviewer_id": rev.reviewer_id if published else None,
        "reviewed_at": _iso(rev.reviewed_at) if published else "",
        "test_score": sub.test_score,
        "test_log": sub.test_log,
        "ai_suggested_score": rev.ai_suggested_score if rev else None,
        "criterion_scores": crit_scores,
        "ai_logic_analysis": rev.ai_logic_analysis if rev else "",
        "ai_issues": rev.ai_issues if rev else "",
        "ai_feedback": rev.ai_feedback if rev else "",
        "eval_source": "teacher" if published else ("rule" if (not settings.deepseek_api_key or (rev and (rev.ai_logic_analysis or "").startswith("【规则初评】"))) else "model"),
        "warning_message": "" if for_student else (rev.warning_message if rev else ""),
    }


def _serialize_review(rev: SubmissionReview, class_map: dict[int, int] | None = None) -> dict[str, Any]:
    sub = rev.submission
    q = sub.question if sub else None
    stu = sub.student if sub else None
    published = rev.status == "published"
    crit_scores = []
    if rev.criterion_scores_json:
        try:
            crit_scores = json.loads(rev.criterion_scores_json)
        except Exception:
            crit_scores = []

    return {
        "id": rev.id,
        "review_id": rev.id,
        "submission_id": sub.id if sub else None,
        "question_id": sub.question_id if sub else None,
        "question_title": q.title if q else "课程题目",
        "task_level": _normalize_task_level(getattr(q, "task_level", "basic")) if q else "basic",
        "used_ai": bool(getattr(sub, "used_ai", False)) if sub else False,
        "max_score": q.max_score if q else 100.0,
        "student_id": sub.student_id if sub else None,
        "student_name": stu.username if stu else "",
        "class_id": (class_map or {}).get(sub.student_id) if sub else None,
        "code_content": sub.code_content if sub else "",
        "created_at": _iso(sub.created_at if sub else rev.created_at),
        "status": "published" if published else "pending",
        "is_reviewed": published,
        "published": published,
        "test_score": sub.test_score if sub else 0.0,
        "test_log": sub.test_log if sub else "",
        "ai_suggested_score": rev.ai_suggested_score,
        "ai_feedback": rev.ai_feedback,
        "ai_logic_analysis": rev.ai_logic_analysis,
        "ai_issues": rev.ai_issues,
        "eval_source": "teacher" if published else ("rule" if (not settings.deepseek_api_key or (rev.ai_logic_analysis or "").startswith("【规则初评】")) else "model"),
        "warning_message": rev.warning_message,
        "criterion_scores": crit_scores,
        "final_score": rev.final_score if published else None,
        "teacher_feedback": rev.teacher_feedback if published else "",
        "reviewer_id": rev.reviewer_id if published else None,
        "reviewed_at": _iso(rev.reviewed_at) if published else "",
    }


def _serialize_class(cls: ClassGroup) -> dict[str, Any]:
    return {
        "id": cls.id,
        "name": cls.name,
        "term": cls.term,
        "teacher_id": cls.teacher_id,
        "teacher_name": cls.teacher.username if cls.teacher else "",
        "student_ids": [m.student_id for m in cls.memberships],
        "created_at": _iso(cls.created_at),
    }


# ==================== 健康检查与认证接口 ====================


@app.get("/api/health")
def health_check():
    return {
        "status": "ok",
        "ai_configured": bool(settings.deepseek_api_key),
        "ai_model": settings.deepseek_model,
    }


@app.post("/api/auth/login")
async def login(request: Request, db: Session = Depends(get_db)):
    content_type = (request.headers.get("content-type") or "").lower()
    username = ""
    password = ""
    if "application/json" in content_type:
        body = await request.json()
        username = str(body.get("username") or "").strip()
        password = str(body.get("password") or "")
    else:
        form = await request.form()
        username = str(form.get("username") or "").strip()
        password = str(form.get("password") or "")

    if not username or not password:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请输入账号和密码")

    user = db.scalar(select(User).where(User.username == username))
    if not user or not verify_password(password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="账号或密码错误")

    token, _, _ = create_access_token(user)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {"id": user.id, "username": user.username, "role": user.role},
    }


@app.post("/api/auth/logout")
def logout(
    creds: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
):
    if creds and creds.credentials:
        try:
            payload = decode_token(creds.credentials)
            jti = payload.get("jti")
            exp_ts = payload.get("exp")
            if jti and exp_ts and db.get(RevokedToken, jti) is None:
                db.add(
                    RevokedToken(
                        jti=jti,
                        expires_at=datetime.fromtimestamp(int(exp_ts), tz=timezone.utc),
                    )
                )
                db.commit()
        except HTTPException:
            pass
    return {"message": "已安全退出登录"}


@app.get("/api/users/me")
def get_me(user: User = Depends(get_current_user)):
    return {"id": user.id, "username": user.username, "role": user.role}


@app.get("/api/users")
def list_users(
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    users = db.scalars(select(User).order_by(User.id)).all()
    return {"items": [{"id": u.id, "username": u.username, "role": u.role} for u in users]}


@app.post("/api/users", status_code=status.HTTP_201_CREATED)
def create_user(
    body: CreateUserBody,
    _admin: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    role = body.role.strip().lower()
    if role not in {"student", "teacher", "admin"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="角色必须为 student / teacher / admin")
    uname = body.username.strip()
    exists = db.scalar(select(User).where(User.username == uname))
    if exists:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=f"账号「{uname}」已存在")
    u = User(username=uname, password_hash=hash_password(body.password), role=role)
    db.add(u)
    db.commit()
    db.refresh(u)
    return {"id": u.id, "username": u.username, "role": u.role}


# ==================== 班级管理接口 ====================


@app.get("/api/classes/")
def list_classes(
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    stmt = (
        select(ClassGroup)
        .options(selectinload(ClassGroup.teacher), selectinload(ClassGroup.memberships))
        .order_by(ClassGroup.id.desc())
    )
    if user.role == "teacher":
        stmt = stmt.where(ClassGroup.teacher_id == user.id)
    items = db.scalars(stmt).all()
    return {"items": [_serialize_class(c) for c in items]}


@app.post("/api/classes/", status_code=status.HTTP_201_CREATED)
def create_class(
    body: ClassBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    teacher_id = body.teacher_id if user.role == "admin" else (body.teacher_id or user.id)
    if teacher_id is not None:
        t = db.get(User, teacher_id)
        if not t or t.role not in {"teacher", "admin"}:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="指定的授课教师不存在")

    cls = ClassGroup(name=body.name.strip(), term=body.term.strip(), teacher_id=teacher_id)
    db.add(cls)
    db.flush()

    valid_students = set(
        db.scalars(select(User.id).where(User.id.in_(set(body.student_ids)), User.role == "student")).all()
    ) if body.student_ids else set()
    for sid in sorted(valid_students):
        db.add(ClassStudent(class_id=cls.id, student_id=sid))

    db.commit()
    cls = db.scalar(
        select(ClassGroup)
        .options(selectinload(ClassGroup.teacher), selectinload(ClassGroup.memberships))
        .where(ClassGroup.id == cls.id)
    )
    return _serialize_class(cls)


@app.put("/api/classes/{class_id}")
def update_class(
    class_id: int,
    body: ClassBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    cls = db.scalar(
        select(ClassGroup)
        .options(selectinload(ClassGroup.teacher), selectinload(ClassGroup.memberships))
        .where(ClassGroup.id == class_id)
    )
    if not cls:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="班级不存在")
    if user.role == "teacher" and cls.teacher_id != user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="只能编辑本人负责的班级")

    cls.name = body.name.strip()
    cls.term = body.term.strip()
    if user.role == "admin" and body.teacher_id is not None:
        cls.teacher_id = body.teacher_id

    cls.memberships.clear()
    db.flush()
    valid_students = set(
        db.scalars(select(User.id).where(User.id.in_(set(body.student_ids)), User.role == "student")).all()
    ) if body.student_ids else set()
    for sid in sorted(valid_students):
        cls.memberships.append(ClassStudent(student_id=sid))

    db.commit()
    db.refresh(cls)
    return _serialize_class(cls)


@app.delete("/api/classes/{class_id}")
def delete_class(
    class_id: int,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    cls = db.get(ClassGroup, class_id)
    if not cls:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="班级不存在")
    if user.role == "teacher" and cls.teacher_id != user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="只能删除本人负责的班级")
    db.delete(cls)
    db.commit()
    return {"deleted": True, "id": class_id}


# ==================== 知识库与教学资料接口 ====================


@app.get("/api/knowledge/bases/")
@app.get("/api/knowledge-bases/", operation_id="list_knowledge_bases_legacy")
def list_knowledge_bases(
    _user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    kbs = db.scalars(select(KnowledgeBase).order_by(KnowledgeBase.id)).all()
    return {
        "items": [
            {
                "id": kb.id,
                "name": kb.name,
                "description": kb.description,
                "creator_id": kb.creator_id,
                "created_at": _iso(kb.created_at),
            }
            for kb in kbs
        ]
    }


@app.post("/api/knowledge/bases/", status_code=status.HTTP_201_CREATED)
def create_knowledge_base(
    body: CreateKBBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    kb = KnowledgeBase(
        name=body.name.strip(),
        description=(body.description or "").strip(),
        creator_id=user.id,
    )
    db.add(kb)
    db.commit()
    db.refresh(kb)
    return {
        "id": kb.id,
        "name": kb.name,
        "description": kb.description,
        "creator_id": kb.creator_id,
        "created_at": _iso(kb.created_at),
    }


_kb_upload_lock = threading.Lock()


@app.get("/api/documents/kb/{kb_id}")
def list_kb_documents(
    kb_id: int,
    _user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    docs = db.scalars(select(KBDocument).where(KBDocument.kb_id == kb_id).order_by(KBDocument.id.desc())).all()
    return {
        "items": [
            {
                "id": d.id,
                "kb_id": d.kb_id,
                "filename": d.filename,
                "filetype": d.filetype,
                "status": d.status,
                "version": int(getattr(d, "version", 1) or 1),
                "parent_document_id": getattr(d, "parent_document_id", None),
                "content_sha256": getattr(d, "content_sha256", "") or "",
                "uploader_id": d.uploader_id,
                "created_at": _iso(d.created_at),
            }
            for d in docs
        ]
    }


@app.post("/api/documents/upload", status_code=status.HTTP_201_CREATED)
async def upload_kb_document(
    kb_id: int = Form(...),
    file: UploadFile = File(...),
    duplicate_action: str = Form(default=""),
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    kb = db.get(KnowledgeBase, kb_id)
    if not kb:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标知识库不存在")
    raw_bytes = await file.read()
    filename = (file.filename or "document.txt").strip() or "document.txt"
    try:
        ftype, text = extract_document_text(filename, raw_bytes)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    action = (duplicate_action or "").strip().lower()
    if action not in {"", "keep_both", "new_version"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不支持的重复处理选项")
    content_hash = hashlib.sha256(text.strip().encode("utf-8")).hexdigest()

    with _kb_upload_lock:
        existing_docs = db.scalars(
            select(KBDocument).where(KBDocument.kb_id == kb.id).order_by(KBDocument.id.desc())
        ).all()
        backfilled = False
        for d in existing_docs:
            if not (getattr(d, "content_sha256", "") or ""):
                d.content_sha256 = hashlib.sha256((d.content_text or "").strip().encode("utf-8")).hexdigest()
                backfilled = True
        if backfilled:
            db.flush()

        same_content_docs = [d for d in existing_docs if d.content_sha256 == content_hash]
        same_name_docs = [d for d in existing_docs if d.filename.strip().lower() == filename.lower()]

        if same_content_docs and action != "keep_both":
            first = same_content_docs[0]
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "message": f"当前知识库已存在内容完全相同的文档「{first.filename}」（编号 #{first.id}），已拦截重复入库。",
                    "conflict_type": "same_content",
                    "existing_documents": [
                        {
                            "id": d.id,
                            "filename": d.filename,
                            "version": int(getattr(d, "version", 1) or 1),
                            "uploader_id": d.uploader_id,
                            "created_at": _iso(d.created_at),
                        }
                        for d in same_content_docs[:5]
                    ],
                },
            )

        version_no = 1
        parent_doc_id = None
        if same_name_docs:
            latest_same_name = same_name_docs[0]
            next_version = max(int(getattr(d, "version", 1) or 1) for d in same_name_docs) + 1
            if action != "new_version":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "message": f"当前知识库已存在同名文档「{latest_same_name.filename}」（当前 v{latest_same_name.version or 1}，编号 #{latest_same_name.id}），内容有更新。",
                        "conflict_type": "same_filename_new_content",
                        "next_version": next_version,
                        "existing_documents": [
                            {
                                "id": d.id,
                                "filename": d.filename,
                                "version": int(getattr(d, "version", 1) or 1),
                                "uploader_id": d.uploader_id,
                                "created_at": _iso(d.created_at),
                            }
                            for d in same_name_docs[:5]
                        ],
                    },
                )
            version_no = next_version
            parent_doc_id = latest_same_name.id

        doc = KBDocument(
            kb_id=kb.id,
            filename=filename,
            filetype=ftype,
            status="ready",
            content_text=text,
            content_sha256=content_hash,
            version=version_no,
            parent_document_id=parent_doc_id,
            uploader_id=user.id,
        )
        db.add(doc)
        db.commit()
        db.refresh(doc)

    return {
        "id": doc.id,
        "kb_id": doc.kb_id,
        "filename": doc.filename,
        "filetype": doc.filetype,
        "status": doc.status,
        "version": doc.version,
        "parent_document_id": doc.parent_document_id,
        "content_sha256": doc.content_sha256,
        "uploader_id": doc.uploader_id,
        "created_at": _iso(doc.created_at),
    }


@app.delete("/api/documents/{document_id}")
def delete_kb_document(
    document_id: int,
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    doc = db.get(KBDocument, document_id)
    if not doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="教学资料不存在")
    db.delete(doc)
    db.commit()
    return {"deleted": True, "id": document_id}


@app.post("/api/knowledge/chat")
async def knowledge_chat(
    body: KnowledgeChatBody,
    _user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    kb = db.get(KnowledgeBase, body.kb_id)
    if not kb:
        kb = db.scalar(select(KnowledgeBase).order_by(KnowledgeBase.id).limit(1))
    kb_name = kb.name if kb else "Python 课程默认讲义"
    docs = (
        [(d.filename, d.content_text) for d in db.scalars(select(KBDocument).where(KBDocument.kb_id == kb.id)).all()]
        if kb
        else []
    )
    return await knowledge_chat_ai(kb_name, docs, body.query)


# ==================== AI 学习情况评价（学生专属）与 AI 学情画像（教师/管理员专属） ====================


@app.get("/api/analytics/student-evaluation")
async def get_student_evaluation(
    refresh_ai: bool = Query(default=False),
    user: User = Depends(require_roles("student")),
    db: Session = Depends(get_db),
):
    return await build_student_evaluation(db=db, student=user, refresh_ai=refresh_ai)


@app.get("/api/analytics/class-portrait")
async def get_class_portrait(
    class_id: int | None = Query(default=None),
    refresh_ai: bool = Query(default=False),
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    return await build_class_portrait(db=db, viewer=user, class_id=class_id, refresh_ai=refresh_ai)


# ==================== 题目、提交与复核接口（固定路径置于 /{question_id} 之前） ====================


@app.get("/api/questions/")
def list_questions(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    stmt = (
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .order_by(Question.id)
    )
    if user.role == "student":
        stmt = stmt.where(Question.status == "published")
    questions = db.scalars(stmt).all()
    if user.role == "student":
        stu_cids = set(db.scalars(select(ClassStudent.class_id).where(ClassStudent.student_id == user.id)).all())
        questions = [
            q for q in questions
            if (not _parse_target_class_ids(q)) or bool(stu_cids & set(_parse_target_class_ids(q)))
        ]
    include_hidden = user.role in {"admin", "teacher"}
    return {"items": [_serialize_question(q, include_hidden=include_hidden) for q in questions]}


def _save_question_children(q: Question, cases: list[TestCaseIn], rubrics: list[RubricIn]) -> None:
    q.test_cases.clear()
    q.rubrics.clear()
    for idx, c in enumerate(cases):
        inp = c.input_data if isinstance(c.input_data, str) else json.dumps(c.input_data, ensure_ascii=False)
        exp = c.expected_output if isinstance(c.expected_output, str) else json.dumps(c.expected_output, ensure_ascii=False)
        q.test_cases.append(
            QuestionTestCase(
                description=(c.description or "").strip(),
                input_data=inp,
                expected_output=exp,
                is_hidden=bool(c.is_hidden),
                sort_order=idx,
            )
        )
    for idx, r in enumerate(rubrics):
        q.rubrics.append(
            QuestionRubric(
                criterion=r.criterion.strip(),
                score=float(r.score),
                type=(r.type or "logic").strip(),
                description=(r.description or "").strip(),
                sort_order=idx,
            )
        )


def _is_valid_expected_output(val: Any) -> bool:
    if val is None:
        return False
    if isinstance(val, str):
        return val.strip() != ""
    return True


def _validate_question_publishable(test_cases: list[Any]) -> None:
    """发布题目强校验：至少 1 条用例且每条用例都有有效期望输出（区分缺失与合法空串/0/False）。"""
    if not test_cases:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="发布题目失败：至少需要配置 1 条有效测试用例",
        )
    for idx, tc in enumerate(test_cases, 1):
        exp = tc.expected_output if hasattr(tc, "expected_output") else tc.get("expected_output")
        if not _is_valid_expected_output(exp):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"发布题目失败：第 {idx} 条测试用例缺少有效期望输出（若期望空字符串请填写 \"\"）",
            )


@app.post("/api/questions/", status_code=status.HTTP_201_CREATED)
def create_question(
    body: QuestionIn,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    st = (body.status or "draft").strip().lower()
    if st not in {"draft", "published", "closed"}:
        st = "draft"
    if st == "published":
        _validate_question_publishable(body.test_cases)
    ep = (body.entry_point or "").strip()
    starter = body.starter_code or (
        f"def {ep}(arg):\n    # 在此处编写你的 Python 代码\n    pass\n" if ep else "# 在此处编写你的 Python 代码\n"
    )
    target_cids = _normalize_target_class_ids(db, user, body.target_class_ids)
    q = Question(
        title=body.title.strip(),
        description=body.description.strip(),
        requirement=body.requirement.strip(),
        language=(body.language or "python").strip() or "python",
        entry_point=ep,
        starter_code=starter,
        max_score=float(body.max_score),
        task_level=_normalize_task_level(body.task_level),
        target_class_ids_json=json.dumps(target_cids),
        status=st,
        creator_id=user.id,
    )
    db.add(q)
    db.flush()
    _save_question_children(q, body.test_cases, body.rubrics)
    db.commit()
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .where(Question.id == q.id)
    )
    return _serialize_question(q, include_hidden=True)


@app.post("/api/questions/ai-generate", status_code=status.HTTP_201_CREATED)
async def ai_generate_question(
    body: AIGenerateBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    kb_docs: list[tuple[str, str]] = []
    if body.kb_id:
        kb_docs = [
            (d.filename, d.content_text)
            for d in db.scalars(select(KBDocument).where(KBDocument.kb_id == body.kb_id)).all()
        ]
    draft_dict, used_llm = await generate_question_draft_ai(
        topic=body.topic,
        entry_point=body.entry_point or "",
        kb_docs=kb_docs,
    )

    q = Question(
        title=draft_dict["title"],
        description=draft_dict["description"],
        requirement=draft_dict["requirement"],
        language="python",
        entry_point=draft_dict["entry_point"],
        starter_code=draft_dict["starter_code"],
        max_score=float(draft_dict["max_score"]),
        status="draft",
        creator_id=user.id,
    )
    db.add(q)
    db.flush()
    cases_in = [TestCaseIn(**c) for c in draft_dict["test_cases"]]
    rubrics_in = [RubricIn(**r) for r in draft_dict["rubrics"]]
    _save_question_children(q, cases_in, rubrics_in)
    db.commit()
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .where(Question.id == q.id)
    )
    msg = "DeepSeek 已生成题目草稿，请核对后发布" if used_llm else "已按模板生成题目草稿（填入 DEEPSEEK_API_KEY 后可启用智能自由出题），请核对后发布"
    return {
        "message": msg,
        "question_id": q.id,
        "generated_data": _serialize_question(q, include_hidden=True),
    }


_SUBMIT_RATE_BUCKETS: dict[int, list[float]] = {}


def _check_submit_rate_limit(user_id: int) -> None:
    limit = max(1, int(settings.submit_rate_limit_per_min))
    now = time.monotonic()
    window_start = now - 60.0
    bucket = [ts for ts in _SUBMIT_RATE_BUCKETS.get(user_id, []) if ts >= window_start]
    if len(bucket) >= limit:
        _SUBMIT_RATE_BUCKETS[user_id] = bucket
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"提交过于频繁（60 秒内最多 {limit} 次），请稍后再试（防脚本限流保护）",
        )
    bucket.append(now)
    _SUBMIT_RATE_BUCKETS[user_id] = bucket


def _issue_attempt_token(user_id: int, question_id: int) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "purpose": "attempt",
        "uid": int(user_id),
        "qid": int(question_id),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(hours=6)).timestamp()),
        "nonce": secrets.token_hex(8),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def _verify_attempt_token(token: str | None, user_id: int, question_id: int) -> float:
    """校验挑战任务作答令牌并返回已作答秒数。"""
    if not token or not token.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="挑战任务缺少合法的作答会话令牌，请通过课程页面正常作答后提交（禁止脚本直调）！",
        )
    try:
        payload = jwt.decode(token.strip(), settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="挑战任务作答令牌无效或已过期，请刷新题目页面后重新作答！",
        )
    if (
        payload.get("purpose") != "attempt"
        or int(payload.get("uid", -1)) != int(user_id)
        or int(payload.get("qid", -1)) != int(question_id)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="挑战任务作答令牌与当前账号或题目不匹配，禁止跨题或脚本伪造提交！",
        )
    issued_ts = float(payload.get("iat", 0))
    return max(0.0, time.time() - issued_ts)


def _evaluate_behavior_risk(code: str, metrics: BehaviorMetricsIn | None, task_level: str) -> str:
    """分析作答过程遥测，生成仅教师可见的防代写/防 Computer Use 过程性风险预警。"""
    if not metrics:
        return ""
    reasons: list[str] = []
    if metrics.webdriver_detected:
        reasons.append("检测到自动化浏览器驱动特征（WebDriver）")
    if metrics.paste_blocked_count > 0:
        reasons.append(f"触发粘贴拦截 {metrics.paste_blocked_count} 次")
    if metrics.burst_count > 0:
        reasons.append(f"触发答题框代码异常突增 {metrics.burst_count} 次")
    if metrics.tab_switch_count > 0:
        reasons.append(f"作答期间切屏 {metrics.tab_switch_count} 次")

    code_len = len((code or "").strip())
    if (
        metrics.key_count >= 50
        and metrics.backspace_count == 0
        and metrics.interval_std_ms is not None
        and metrics.interval_std_ms < 14.0
    ):
        reasons.append(
            f"疑似自动输入/Computer Use 辅助：有效击键 {metrics.key_count} 次且全程零退格，击键间隔标准差仅 {metrics.interval_std_ms:.1f}ms（高度机械均匀）"
        )
    elif code_len >= 80 and 0 < metrics.duration_sec < 12.0 and metrics.key_count < 25:
        reasons.append(
            f"疑似外部粘贴或脚本注入：仅用 {metrics.duration_sec:.1f} 秒即提交 {code_len} 字符代码，但有效击键仅 {metrics.key_count} 次"
        )

    extra = (metrics.anomaly_note or "").strip()
    if extra and extra not in "；".join(reasons):
        reasons.append(extra[:200])

    if not reasons:
        return ""
    prefix = "【过程性防代写预警】" if task_level == "challenge" else "【过程性行为提醒】"
    return prefix + "；".join(reasons)


@app.post("/api/questions/{question_id}/attempt-token")
def issue_question_attempt_token(
    question_id: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.get(Question, question_id)
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    if user.role == "student" and q.status != "published":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该题目当前未开放作答")
    if user.role == "student" and not _student_can_access_question(db, user, q):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="该题目未面向你所在班级发布")
    level = _normalize_task_level(getattr(q, "task_level", "basic"))
    return {
        "attempt_token": _issue_attempt_token(user.id, q.id),
        "question_id": q.id,
        "task_level": level,
        "min_duration_sec": settings.challenge_min_duration_sec if level == "challenge" else 0.0,
    }


@app.post("/api/questions/{question_id}/preview-run")
def preview_run_public_samples(
    question_id: int,
    body: PreviewRunBody,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """F5：独立公开样例预览通道，不落库、不计提交次数、绝不接触隐藏用例。"""
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases))
        .where(Question.id == question_id)
    )
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    if user.role == "student":
        if q.status != "published":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该题目当前未开放预览")
        if not _student_can_access_question(db, user, q):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="该题目未面向你所在班级发布")

    public_cases = [c for c in q.test_cases if not c.is_hidden]
    case_dicts = [
        {
            "description": c.description or f"样例 {idx + 1}",
            "input_data": c.input_data,
            "expected_output": c.expected_output,
            "is_hidden": False,
        }
        for idx, c in enumerate(public_cases)
    ]
    sbx = run_python_sandbox(
        code=body.code_content,
        test_cases=case_dicts,
        max_score=q.max_score,
        entry_point=q.entry_point,
    )
    if sbx.case_results:
        formatted = []
        for idx, r in enumerate(sbx.case_results):
            c = case_dicts[idx] if idx < len(case_dicts) else {}
            err_msg = str(r.get("error") or "")
            if not err_msg and r.get("returned_none_with_print"):
                err_msg = "函数返回了 None，请使用 return 返回结果而非仅 print"
            formatted.append(
                {
                    "label": c.get("description") or f"样例 {idx + 1}",
                    "input": c.get("input_data", ""),
                    "expected": c.get("expected_output", ""),
                    "actual": str(r.get("actual") if r.get("actual") is not None else ""),
                    "stdout": str(r.get("stdout") or ""),
                    "passed": bool(r.get("passed")),
                    "error": err_msg,
                }
            )
    else:
        formatted = [
            {
                "label": c.get("description") or f"样例 {idx + 1}",
                "input": c.get("input_data", ""),
                "expected": c.get("expected_output", ""),
                "actual": "",
                "stdout": "",
                "passed": False,
                "error": sbx.log,
            }
            for idx, c in enumerate(case_dicts)
        ] or [
            {
                "label": "公开样例",
                "input": "",
                "expected": "",
                "actual": "",
                "stdout": "",
                "passed": sbx.status == "passed",
                "error": "" if sbx.status == "passed" else sbx.log,
            }
        ]
    return {
        "mode": "server_preview",
        "counts_as_submission": False,
        "status": sbx.status,
        "results": formatted,
    }


@app.post("/api/questions/submit", status_code=status.HTTP_201_CREATED)
async def submit_code(
    body: SubmitCodeBody,
    x_idempotency_key: str | None = Header(default=None),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    idem_key = (x_idempotency_key or "").strip()[:120] or None
    if idem_key:
        existing = db.scalar(
            select(Submission)
            .options(selectinload(Submission.question), selectinload(Submission.student), selectinload(Submission.review))
            .where(Submission.idempotency_key == idem_key, Submission.student_id == user.id)
        )
        if existing:
            return _serialize_submission(existing, for_student=(user.role == "student"))

    _check_submit_rate_limit(user.id)

    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .where(Question.id == body.question_id)
    )
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    if q.status != "published":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该题目当前未开放提交")
    if user.role == "student" and not _student_can_access_question(db, user, q):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="该题目未面向你所在班级发布，无法提交")

    q_level = _normalize_task_level(getattr(q, "task_level", "basic"))
    if q_level == "challenge":
        if bool(body.used_ai):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="挑战任务要求脱机独立完成，请关闭AI学伴后重新提交！",
            )
        if body.behavior_metrics and body.behavior_metrics.webdriver_detected:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="检测到自动化浏览器驱动环境（WebDriver），挑战任务禁止脚本或自动化程序代做！",
            )
        elapsed_sec = _verify_attempt_token(body.attempt_token, user.id, q.id)
        min_dur = max(0.0, float(settings.challenge_min_duration_sec))
        if elapsed_sec < min_dur:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"挑战任务作答时长异常过短（{elapsed_sec:.1f}秒 < {min_dur:g}秒），疑似脚本自动提交，请独立思考编写后再提交！",
            )

    behavior_warning = _evaluate_behavior_risk(body.code_content, body.behavior_metrics, q_level)

    case_dicts = [
        {
            "description": c.description,
            "input_data": c.input_data,
            "expected_output": c.expected_output,
            "is_hidden": c.is_hidden,
        }
        for c in q.test_cases
    ]
    rubric_dicts = [
        {"criterion": r.criterion, "score": r.score, "type": r.type, "description": r.description}
        for r in q.rubrics
    ]

    sbx = run_python_sandbox(
        code=body.code_content,
        test_cases=case_dicts,
        max_score=q.max_score,
        entry_point=q.entry_point,
    )
    ai_eval = await evaluate_submission_ai(
        question_title=q.title,
        question_desc=q.description,
        question_req=q.requirement,
        rubrics=rubric_dicts,
        max_score=q.max_score,
        code=body.code_content,
        sandbox=sbx,
    )

    sub = Submission(
        question_id=q.id,
        student_id=user.id,
        code_content=body.code_content,
        idempotency_key=idem_key,
        used_ai=bool(body.used_ai),
        test_score=sbx.score,
        test_log=sbx.log,
    )
    db.add(sub)
    db.flush()

    merged_warning = "；".join(p for p in [ai_eval.get("warning_message", ""), behavior_warning] if p)
    rev = SubmissionReview(
        submission_id=sub.id,
        status="pending",
        ai_suggested_score=ai_eval["ai_suggested_score"],
        ai_feedback=ai_eval["ai_feedback"],
        ai_logic_analysis=ai_eval["ai_logic_analysis"],
        ai_issues=ai_eval["ai_issues"],
        warning_message=merged_warning,
        criterion_scores_json=json.dumps(ai_eval["criterion_scores"], ensure_ascii=False),
    )
    db.add(rev)
    db.commit()

    sub = db.scalar(
        select(Submission)
        .options(selectinload(Submission.question), selectinload(Submission.student), selectinload(Submission.review))
        .where(Submission.id == sub.id)
    )
    return _serialize_submission(sub, for_student=(user.role == "student"))


@app.get("/api/questions/my-submissions")
def list_my_submissions(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    subs = db.scalars(
        select(Submission)
        .options(selectinload(Submission.question), selectinload(Submission.student), selectinload(Submission.review))
        .where(Submission.student_id == user.id)
        .order_by(Submission.id.desc())
        .limit(200)
    ).all()
    return {"items": [_serialize_submission(s, for_student=True) for s in subs]}


def _build_submission_result(submission_id: int, user: User, db: Session) -> dict[str, Any]:
    sub = db.scalar(
        select(Submission)
        .options(selectinload(Submission.review), selectinload(Submission.question))
        .where(Submission.id == submission_id)
    )
    if not sub:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交记录不存在")
    if user.role == "student" and sub.student_id != user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看他人的提交结果")

    rev = sub.review
    published = bool(rev and rev.status == "published")
    return {
        "submission_id": sub.id,
        "status": "published" if published else "pending",
        "is_reviewed": published,
        "published": published,
        "final_score": rev.final_score if published else None,
        "teacher_feedback": rev.teacher_feedback if published else "",
        "test_log": sub.test_log,
        "message": "最终成绩已发布" if published else "教师正在复核中，请稍后刷新查看最终成绩",
    }


@app.get("/api/questions/submissions/submission_id/result")
def get_submission_result_query(
    submission_id: int = Query(...),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    return _build_submission_result(submission_id, user, db)


@app.get("/api/questions/submissions/{submission_id}/result")
def get_submission_result_path(
    submission_id: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    return _build_submission_result(submission_id, user, db)


def _submission_version_maps(
    db: Session,
    *,
    student_ids: set[int] | None = None,
    question_id: int | None = None,
) -> tuple[dict[tuple[int, int], int], dict[int, int], dict[tuple[int, int], int]]:
    """
    先按 (student_id, question_id) 全量统计提交版本（不先过滤 pending）：
    返回 (latest_sub_id_by_pair, version_no_by_sub_id, total_subs_by_pair)。
    """
    stmt = select(Submission.id, Submission.student_id, Submission.question_id).order_by(Submission.id.asc())
    if student_ids is not None:
        if not student_ids:
            return {}, {}, {}
        stmt = stmt.where(Submission.student_id.in_(student_ids))
    if question_id is not None:
        stmt = stmt.where(Submission.question_id == question_id)
    rows = db.execute(stmt).all()
    latest_sub_by_pair: dict[tuple[int, int], int] = {}
    version_no_by_sub_id: dict[int, int] = {}
    total_by_pair: dict[tuple[int, int], int] = {}
    for sub_id, sid, qid in rows:
        pair = (sid, qid)
        ver = total_by_pair.get(pair, 0) + 1
        total_by_pair[pair] = ver
        version_no_by_sub_id[sub_id] = ver
        latest_sub_by_pair[pair] = sub_id
    return latest_sub_by_pair, version_no_by_sub_id, total_by_pair


@app.get("/api/questions/reviews/pending")
def list_pending_reviews(
    latest_only: bool = False,
    class_id: int | None = None,
    question_id: int | None = None,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    revs = db.scalars(
        select(SubmissionReview)
        .options(
            selectinload(SubmissionReview.submission).selectinload(Submission.question),
            selectinload(SubmissionReview.submission).selectinload(Submission.student),
        )
        .where(SubmissionReview.status == "pending")
        .order_by(SubmissionReview.id.desc())
    ).all()
    allowed_sids = _teacher_allowed_student_ids(db, user)
    cmap = _student_class_map(db)
    all_cids_map = _student_all_classes_map(db)

    # 先按权限与筛选条件过滤
    scoped: list[SubmissionReview] = []
    for r in revs:
        sub = r.submission
        if not sub:
            continue
        if allowed_sids is not None and sub.student_id not in allowed_sids:
            continue
        if class_id is not None and class_id not in all_cids_map.get(sub.student_id, set()):
            continue
        if question_id is not None and sub.question_id != question_id:
            continue
        scoped.append(r)

    # F1 核心修复：先确定每生每题的全局最新提交版本（含已发布与待审），再判断是否待审，
    # 防止第 6 版发布后第 5 版旧稿重新回流为“最新待审”。
    scoped_sids = {r.submission.student_id for r in scoped if r.submission}
    latest_sub_by_pair, version_no_by_sub_id, total_by_pair = _submission_version_maps(
        db,
        student_ids=scoped_sids,
        question_id=question_id,
    )

    pair_pending_counts: dict[tuple[int, int], int] = {}
    for r in scoped:
        pair = (r.submission.student_id, r.submission.question_id)
        pair_pending_counts[pair] = pair_pending_counts.get(pair, 0) + 1

    items = []
    for r in scoped:
        sub = r.submission
        pair = (sub.student_id, sub.question_id)
        is_latest = latest_sub_by_pair.get(pair) == sub.id
        if latest_only and not is_latest:
            continue
        row = _serialize_review(r, class_map=cmap)
        row["class_ids"] = sorted(all_cids_map.get(sub.student_id, set()))
        row["is_latest_for_student_question"] = is_latest
        row["submission_version"] = version_no_by_sub_id.get(sub.id, 1)
        row["total_submissions_for_student_question"] = total_by_pair.get(pair, 1)
        row["student_question_pending_count"] = 1 if is_latest else 0
        row["student_question_historical_pending_count"] = pair_pending_counts[pair]
        items.append(row)
    return {"items": items}


@app.get("/api/questions/reviews/{review_id}")
def get_review_detail(
    review_id: int,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    rev = db.scalar(
        select(SubmissionReview)
        .options(
            selectinload(SubmissionReview.submission).selectinload(Submission.question),
            selectinload(SubmissionReview.submission).selectinload(Submission.student),
        )
        .where(SubmissionReview.id == review_id)
    )
    if not rev:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="复核记录不存在")
    allowed_sids = _teacher_allowed_student_ids(db, user)
    if allowed_sids is not None and (not rev.submission or rev.submission.student_id not in allowed_sids):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看非本人授课班级学生的复核记录")
    return _serialize_review(rev, class_map=_student_class_map(db))


def _apply_publish_review(
    db: Session,
    rev: SubmissionReview,
    final_score: float,
    teacher_feedback: str,
    reviewer_id: int,
    *,
    allow_overwrite: bool = False,
    expected_class_id: int | None = None,
    expected_question_id: int | None = None,
    expected_submission_id: int | None = None,
    student_class_ids: set[int] | None = None,
) -> None:
    sub = rev.submission
    if not sub:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="关联提交记录不存在")
    if rev.status == "published" and not allow_overwrite:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该提交已由教师确认发布，请刷新列表核对最新状态，避免重复覆盖",
        )
    if expected_submission_id is not None and sub.id != expected_submission_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="提交版本与预览快照不一致，请刷新待复核队列后重试",
        )
    if expected_question_id is not None and sub.question_id != expected_question_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="目标复核记录不属于当前筛选题目，已拦截发布",
        )
    if expected_class_id is not None and expected_class_id not in (student_class_ids or set()):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="目标复核记录不属于当前筛选班级，已拦截发布",
        )
    # F1 服务端强制校验：禁止发布历史旧版本（无论单条还是批量、旧页面或重放请求）
    latest_sub_id = db.scalar(
        select(Submission.id)
        .where(Submission.student_id == sub.student_id, Submission.question_id == sub.question_id)
        .order_by(Submission.id.desc())
        .limit(1)
    )
    if latest_sub_id is not None and sub.id != latest_sub_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"该提交(#{sub.id})为历史旧稿，该生该题最新提交为 #{latest_sub_id}，历史版本只读且禁止再次发布",
        )

    max_sc = sub.question.max_score if sub.question else 100.0
    if final_score < 0 or final_score > max_sc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"最终分数必须在 0 到 {max_sc:g} 之间",
        )
    rounded_score = round(float(final_score), 1)
    clean_feedback = teacher_feedback.strip()
    now_ts = utcnow()
    # 原子条件更新防并发双发：当 allow_overwrite=False 时仅允许从非 published 状态迁移一次
    upd = (
        update(SubmissionReview)
        .where(SubmissionReview.id == rev.id)
        .values(
            final_score=rounded_score,
            teacher_feedback=clean_feedback,
            status="published",
            reviewer_id=reviewer_id,
            reviewed_at=now_ts,
        )
    )
    if not allow_overwrite:
        upd = upd.where(SubmissionReview.status != "published")
    res = db.execute(upd)
    if res.rowcount != 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该提交已由其他教师或并发请求确认发布，请刷新列表核对最新状态",
        )
    rev.final_score = rounded_score
    rev.teacher_feedback = clean_feedback
    rev.status = "published"
    rev.reviewer_id = reviewer_id
    rev.reviewed_at = now_ts


@app.post("/api/questions/reviews/batch-publish")
def batch_publish_reviews(
    body: BatchPublishBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    allowed_sids = _teacher_allowed_student_ids(db, user)
    all_cids_map = _student_all_classes_map(db)
    seen_pairs: set[tuple[int, int]] = set()
    results = []
    for item in body.items:
        rev = db.scalar(
            select(SubmissionReview)
            .options(selectinload(SubmissionReview.submission).selectinload(Submission.question))
            .where(SubmissionReview.id == item.review_id)
        )
        if not rev:
            results.append({"review_id": item.review_id, "ok": False, "error": "复核记录不存在"})
            continue
        sub = rev.submission
        if not sub:
            results.append({"review_id": item.review_id, "ok": False, "error": "关联提交记录不存在"})
            continue
        if allowed_sids is not None and sub.student_id not in allowed_sids:
            results.append({"review_id": item.review_id, "ok": False, "error": "无权发布非本人授课班级学生的成绩"})
            continue
        pair = (sub.student_id, sub.question_id)
        if pair in seen_pairs:
            results.append({
                "review_id": item.review_id,
                "ok": False,
                "error": "同批发布中该生该题存在多份版本，已跳过重复项",
            })
            continue
        exp_cid = item.expected_class_id if item.expected_class_id is not None else body.expected_class_id
        exp_qid = item.expected_question_id if item.expected_question_id is not None else body.expected_question_id
        try:
            _apply_publish_review(
                db,
                rev,
                item.final_score,
                item.teacher_feedback,
                user.id,
                allow_overwrite=body.allow_overwrite,
                expected_class_id=exp_cid,
                expected_question_id=exp_qid,
                expected_submission_id=item.expected_submission_id,
                student_class_ids=all_cids_map.get(sub.student_id, set()),
            )
            seen_pairs.add(pair)
            results.append({"review_id": item.review_id, "submission_id": sub.id, "ok": True, "final_score": rev.final_score})
        except HTTPException as exc:
            results.append({"review_id": item.review_id, "submission_id": sub.id, "ok": False, "error": str(exc.detail)})
    db.commit()
    return {"results": results}


@app.post("/api/questions/reviews/{review_id}/publish")
def publish_review(
    review_id: int,
    body: PublishReviewBody,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    rev = db.scalar(
        select(SubmissionReview)
        .options(
            selectinload(SubmissionReview.submission).selectinload(Submission.question),
            selectinload(SubmissionReview.submission).selectinload(Submission.student),
        )
        .where(SubmissionReview.id == review_id)
    )
    if not rev:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="复核记录不存在")
    allowed_sids = _teacher_allowed_student_ids(db, user)
    if allowed_sids is not None and (not rev.submission or rev.submission.student_id not in allowed_sids):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权发布非本人授课班级学生的成绩")
    all_cids_map = _student_all_classes_map(db)
    _apply_publish_review(
        db,
        rev,
        body.final_score,
        body.teacher_feedback,
        user.id,
        allow_overwrite=body.allow_overwrite,
        expected_class_id=body.expected_class_id,
        expected_question_id=body.expected_question_id,
        expected_submission_id=body.expected_submission_id,
        student_class_ids=all_cids_map.get(rev.submission.student_id, set()) if rev.submission else set(),
    )
    db.commit()
    db.refresh(rev)
    return _serialize_review(rev, class_map=_student_class_map(db))


# ==================== 单题操作路由（含动态 {question_id}） ====================


@app.get("/api/questions/{question_id}")
def get_question_detail(
    question_id: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .where(Question.id == question_id)
    )
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    if user.role == "student" and q.status == "draft":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目尚未发布")
    if user.role == "student" and not _student_can_access_question(db, user, q):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="该题目未面向你所在班级发布")
    return _serialize_question(q, include_hidden=(user.role in {"admin", "teacher"}))


@app.put("/api/questions/{question_id}")
def update_question(
    question_id: int,
    body: QuestionIn,
    user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases), selectinload(Question.rubrics))
        .where(Question.id == question_id)
    )
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")

    q.title = body.title.strip()
    q.description = body.description.strip()
    q.requirement = body.requirement.strip()
    q.language = (body.language or "python").strip() or "python"
    ep = (body.entry_point or "").strip()
    q.entry_point = ep
    if body.starter_code is not None:
        q.starter_code = body.starter_code
    elif ep and not q.starter_code:
        q.starter_code = f"def {ep}(arg):\n    # 在此处编写你的 Python 代码\n    pass\n"
    q.max_score = float(body.max_score)
    q.task_level = _normalize_task_level(body.task_level)
    target_cids = _normalize_target_class_ids(db, user, body.target_class_ids)
    q.target_class_ids_json = json.dumps(target_cids)
    if body.status and body.status.strip().lower() in {"draft", "published", "closed"}:
        q.status = body.status.strip().lower()
    if q.status == "published":
        _validate_question_publishable(body.test_cases)

    _save_question_children(q, body.test_cases, body.rubrics)
    db.commit()
    db.refresh(q)
    return _serialize_question(q, include_hidden=True)


@app.delete("/api/questions/{question_id}")
def delete_question(
    question_id: int,
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    q = db.get(Question, question_id)
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    db.delete(q)
    db.commit()
    return {"deleted": True, "id": question_id}


@app.post("/api/questions/{question_id}/publish")
def publish_question(
    question_id: int,
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    q = db.scalar(
        select(Question)
        .options(selectinload(Question.test_cases))
        .where(Question.id == question_id)
    )
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    _validate_question_publishable(q.test_cases)
    q.status = "published"
    db.commit()
    return {"id": q.id, "status": q.status}


@app.post("/api/questions/{question_id}/close")
def close_question(
    question_id: int,
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    q = db.get(Question, question_id)
    if not q:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="题目不存在")
    q.status = "closed"
    db.commit()
    return {"id": q.id, "status": q.status}


@app.get("/api/questions/{question_id}/submissions")
def list_question_submissions(
    question_id: int,
    _user: User = Depends(require_roles("admin", "teacher")),
    db: Session = Depends(get_db),
):
    subs = db.scalars(
        select(Submission)
        .options(selectinload(Submission.question), selectinload(Submission.student), selectinload(Submission.review))
        .where(Submission.question_id == question_id)
        .order_by(Submission.id.desc())
    ).all()
    cmap = _student_class_map(db)
    return {"items": [_serialize_submission(s, for_student=False, class_map=cmap) for s in subs]}


# 本地无 Caddy 一键预览时，直接挂载静态前端目录
if settings.serve_frontend_dir:
    fe_dir = Path(settings.serve_frontend_dir).resolve()
    if fe_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(fe_dir), html=True), name="frontend")
