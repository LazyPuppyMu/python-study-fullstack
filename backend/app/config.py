from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    database_url: str = os.getenv(
        "DATABASE_URL",
        "postgresql+psycopg://pyke:pyke_secret_change_me@db:5432/pyke_db",
    )
    jwt_secret: str = os.getenv("JWT_SECRET", "pyke-prod-jwt-secret-please-change-in-env")
    jwt_algorithm: str = "HS256"
    jwt_expire_hours: int = int(os.getenv("JWT_EXPIRE_HOURS", "24"))

    deepseek_api_key: str = os.getenv("DEEPSEEK_API_KEY", "").strip()
    deepseek_base_url: str = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
    deepseek_model: str = os.getenv("DEEPSEEK_MODEL", "deepseek-chat").strip() or "deepseek-chat"

    sandbox_timeout_sec: float = float(os.getenv("SANDBOX_TIMEOUT_SEC", "3.0"))
    challenge_min_duration_sec: float = float(os.getenv("CHALLENGE_MIN_DURATION_SEC", "8.0"))
    submit_rate_limit_per_min: int = int(os.getenv("SUBMIT_RATE_LIMIT_PER_MIN", "8"))
    serve_frontend_dir: str = os.getenv("SERVE_FRONTEND_DIR", "").strip()
    cors_origins: str = os.getenv("CORS_ORIGINS", "*").strip()

    seed_admin_password: str = os.getenv("SEED_ADMIN_PASSWORD", "admin123")
    seed_teacher_password: str = os.getenv("SEED_TEACHER_PASSWORD", "123456")
    seed_student_password: str = os.getenv("SEED_STUDENT_PASSWORD", "123456")


settings = Settings()
