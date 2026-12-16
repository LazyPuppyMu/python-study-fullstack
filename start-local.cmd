@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
set "PYTHONUTF8=1"

if not exist ".venv\Scripts\python.exe" (
    echo 正在创建 Python 虚拟环境...
    python -m venv .venv || exit /b 1
)
".venv\Scripts\python.exe" -c "import fastapi, dotenv, uvicorn, sqlalchemy, bcrypt, jwt, httpx, docx, pypdf, python_multipart" >nul 2>&1
if errorlevel 1 (
    echo 正在安装后端依赖...
    ".venv\Scripts\python.exe" -m pip install -r backend\requirements.txt || exit /b 1
)
".venv\Scripts\python.exe" scripts\dev.py --demo --open %*
exit /b %errorlevel%
