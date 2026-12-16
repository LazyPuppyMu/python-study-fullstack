@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
set "PYTHONUTF8=1"
if not exist ".venv\Scripts\python.exe" (
    echo 请先运行 start-local.cmd 创建开发环境。
    exit /b 1
)
echo 此操作会清空本项目 pyke_local.db 中的账号、题目和提交并重建演示数据。
echo 请先停止本地服务，并自行备份需要保留的数据。
choice /C YN /N /M "确认重建本机演示库？[Y/N] "
if errorlevel 2 exit /b 0
if not errorlevel 1 exit /b 1
".venv\Scripts\python.exe" scripts\seed_report_demo.py --reset || exit /b 1
echo 本机演示库已重建。
pause
