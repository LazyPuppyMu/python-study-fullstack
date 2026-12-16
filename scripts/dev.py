"""跨平台本机入口，仅绑定回环地址，默认使用项目内 SQLite。"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import secrets
import subprocess
import sys
import threading
from urllib.request import urlopen
import webbrowser

from dotenv import dotenv_values
import uvicorn


ROOT = Path(__file__).resolve().parents[1]


def open_when_ready(url: str) -> None:
    for _ in range(60):
        try:
            with urlopen(url + "api/health", timeout=1) as response:
                if response.status == 200:
                    webbrowser.open(url)
                    return
        except OSError:
            pass
        threading.Event().wait(0.5)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8010, help="本地端口，默认 8010")
    parser.add_argument("--demo", action="store_true", help="在本地库中补充演示学生和样例提交")
    parser.add_argument("--open", action="store_true", help="就绪后打开默认浏览器")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口应在 1 到 65535 之间")

    os.chdir(ROOT)
    os.environ["DATABASE_URL"] = f"sqlite:///{(ROOT / 'pyke_local.db').as_posix()}"
    os.environ["SERVE_FRONTEND_DIR"] = str(ROOT / "frontend")
    os.environ["JWT_SECRET"] = secrets.token_hex(32)
    # 避免本机演示连接外部数据库，仅导入显式的模型配置。
    config = dotenv_values(ROOT / ".env", encoding="utf-8-sig")
    for key in ("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DEEPSEEK_MODEL"):
        if config.get(key):
            os.environ.setdefault(key, config[key])
    if args.demo:
        subprocess.run([sys.executable, str(ROOT / "scripts" / "seed_report_demo.py")], check=True)
    url = f"http://127.0.0.1:{args.port}/"
    if args.open:
        threading.Thread(target=open_when_ready, args=(url,), daemon=True).start()
    print(f"Python 课练 · {url}", flush=True)
    uvicorn.run("app.main:app", app_dir=str(ROOT / "backend"), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
