"""在项目根目录运行 python scripts/check.py。需要 Python 3.12 环境及 Node.js。"""
from pathlib import Path
import os
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def run(args, cwd=ROOT):
    print(f"\n>>> {' '.join(str(a) for a in args)}", flush=True)
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1", "DEEPSEEK_API_KEY": ""}
    subprocess.run(args, cwd=cwd, check=True, env=env)


def main():
    node = shutil.which("node")
    if not node:
        sys.exit("请先安装 Node.js 并确保 node 命令可用。")
    if sys.flags.optimize or os.environ.get("PYTHONOPTIMIZE") not in (None, "", "0"):
        sys.exit("测试依赖 assert，请关闭 Python 优化模式。")
    for f in sorted((ROOT / "frontend").glob("*.js")):
        run([node, "--check", f])
    run([node, "verify_security.mjs"], ROOT / "frontend")
    for f in ("e2e_verify.py", "verify_assets_and_redteam.py", "verify_assessment_guardrails.py", "verify_acceptance_fixes.py"):
        run([sys.executable, str(ROOT / "tests" / f)])
    print("\n前端、端到端和题库回归检查全部通过。")


if __name__ == "__main__":
    main()
