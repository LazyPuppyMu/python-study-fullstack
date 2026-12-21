from __future__ import annotations

import ast
import json
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .config import settings

FORBIDDEN_MODULES = {
    "os",
    "sys",
    "subprocess",
    "socket",
    "shutil",
    "pathlib",
    "ctypes",
    "multiprocessing",
    "threading",
    "signal",
    "urllib",
    "http",
    "ftplib",
    "telnetlib",
    "webbrowser",
    "importlib",
    "builtins",
    "pty",
    "resource",
}

FORBIDDEN_CALLS = {"eval", "exec", "compile", "open", "__import__", "breakpoint"}


@dataclass
class SandboxResult:
    score: float
    passed_count: int
    total_count: int
    log: str
    status: str = "passed"
    public_passed: int = 0
    public_total: int = 0
    hidden_passed: int = 0
    hidden_total: int = 0
    return_none_with_print: bool = False
    security_warning: str = ""
    case_results: list[dict] = field(default_factory=list)


RUNNER_SCRIPT = r'''
import ast
import builtins
import contextlib
import copy
import io
import json
import sys
import traceback

try:
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))
except Exception:
    pass

BLOCKED_IMPORTS = {
    "os", "subprocess", "socket", "shutil", "pathlib", "ctypes",
    "multiprocessing", "urllib", "http", "ftplib", "webbrowser",
    "importlib", "pty",
}
_real_import = builtins.__import__
_orig_open = builtins.open

def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    root = (name or "").split(".")[0]
    if root in BLOCKED_IMPORTS:
        raise ImportError(f"安全沙箱禁止导入模块: {root}")
    return _real_import(name, globals, locals, fromlist, level)

def _blocked_open(*args, **kwargs):
    raise PermissionError("安全沙箱禁止读写本地文件系统")

def _parse_val(raw):
    if raw is None:
        return None
    if not isinstance(raw, str):
        return raw
    s = raw.strip()
    if s == "":
        return ""
    try:
        return json.loads(s)
    except Exception:
        pass
    try:
        return ast.literal_eval(s)
    except Exception:
        return s

def _parse_call_args(raw_input):
    if raw_input is None or (isinstance(raw_input, str) and raw_input.strip() == ""):
        return []
    if isinstance(raw_input, str):
        s = raw_input.strip()
        try:
            arr = json.loads("[" + s + "]")
            if len(arr) >= 1:
                return list(arr)
        except Exception:
            pass
        try:
            tup = ast.literal_eval("(" + s + ",)")
            if isinstance(tup, tuple) and len(tup) >= 1:
                return list(tup)
        except Exception:
            pass
    return [_parse_val(raw_input)]

def _invoke_entry(fn, raw_input):
    args = _parse_call_args(raw_input)
    snapshot = copy.deepcopy(args)
    ret = fn(*args)
    mutated = args != snapshot
    return ret, mutated

def _is_missing_expected(expected_raw):
    if expected_raw is None:
        return True
    if isinstance(expected_raw, str) and expected_raw.strip() == "":
        return True
    return False

def _strict_equal_values(actual, exp):
    if isinstance(actual, bool) != isinstance(exp, bool):
        return False
    if isinstance(actual, (int, float)) and isinstance(exp, (int, float)):
        return actual == exp
    if type(actual) is not type(exp):
        if isinstance(actual, list) and isinstance(exp, list):
            return len(actual) == len(exp) and all(_strict_equal_values(a, b) for a, b in zip(actual, exp))
        return False
    if isinstance(actual, list):
        return len(actual) == len(exp) and all(_strict_equal_values(a, b) for a, b in zip(actual, exp))
    if isinstance(actual, dict):
        return set(actual.keys()) == set(exp.keys()) and all(_strict_equal_values(actual[k], exp[k]) for k in actual)
    return actual == exp

def _equal(actual, expected_raw, strict_types=True):
    if _is_missing_expected(expected_raw):
        return False
    exp = _parse_val(expected_raw)
    if strict_types:
        return _strict_equal_values(actual, exp)
    if isinstance(actual, bool) != isinstance(exp, bool):
        return False
    if actual == exp:
        return True
    return isinstance(actual, str) and isinstance(expected_raw, str) and actual.strip() == expected_raw.strip()

def _read_payload(p):
    with _orig_open(p, "r", encoding="utf-8") as f:
        return json.load(f)

def main():
    payload = _read_payload(sys.argv[1])
    source = payload["source"]
    entry = (payload.get("entry_point") or "").strip()
    cases = payload["cases"]

    safe_builtins = dict(builtins.__dict__)
    safe_builtins["__import__"] = _safe_import
    safe_builtins["open"] = _blocked_open

    results = []
    for idx, c in enumerate(cases):
        label = c.get("description") or f"用例 {idx + 1}"
        raw_in = c.get("input_data", "")
        raw_exp = c.get("expected_output", "")
        is_hidden = bool(c.get("is_hidden", False))
        stdout_buf = io.StringIO()
        ns = {"__builtins__": safe_builtins, "__name__": "__main__"}
        if _is_missing_expected(raw_exp):
            results.append({
                "label": label,
                "hidden": is_hidden,
                "passed": False,
                "actual": "",
                "expected": "",
                "returned_none_with_print": False,
                "config_error": True,
                "error": "测试用例缺少期望输出配置",
            })
            continue
        try:
            if entry:
                with contextlib.redirect_stdout(stdout_buf):
                    exec(compile(source, "solution.py", "exec"), ns)
                fn = ns.get(entry)
                if not callable(fn):
                    results.append({
                        "label": label,
                        "hidden": is_hidden,
                        "passed": False,
                        "actual": "",
                        "expected": str(raw_exp),
                        "returned_none_with_print": False,
                        "error": f"未找到入口函数 {entry}()",
                    })
                    continue
                with contextlib.redirect_stdout(stdout_buf):
                    ret, mutated_input = _invoke_entry(fn, raw_in)
                out_text = stdout_buf.getvalue().rstrip("\r\n")
                # 严格按函数 return 返回值判题；只 print 不 return 一律按 None 比较；禁止原地修改入参
                actual_val = ret
                actual_str = repr(ret) if isinstance(ret, str) else str(ret)
                val_matched = _equal(actual_val, raw_exp, strict_types=True)
                passed = bool(val_matched) and (not mutated_input)
                none_with_print = (not val_matched) and (ret is None) and (out_text != "")
                err_msg = ""
                if none_with_print:
                    err_msg = "函数返回了 None（仅检测到 print 输出，请改用 return 返回结果）"
                elif mutated_input:
                    err_msg = "禁止原地修改输入参数，请复制后再处理"
                results.append({
                    "label": label,
                    "hidden": is_hidden,
                    "passed": bool(passed),
                    "actual": actual_str[:300],
                    "expected": str(raw_exp)[:300],
                    "returned_none_with_print": none_with_print,
                    "mutated_input": mutated_input,
                    "error": err_msg,
                })
            else:
                old_stdin = sys.stdin
                sys.stdin = io.StringIO(str(raw_in))
                try:
                    with contextlib.redirect_stdout(stdout_buf):
                        exec(compile(source, "solution.py", "exec"), ns)
                finally:
                    sys.stdin = old_stdin
                out = stdout_buf.getvalue().rstrip("\r\n")
                passed = _equal(out, raw_exp, strict_types=False)
                results.append({
                    "label": label,
                    "hidden": is_hidden,
                    "passed": bool(passed),
                    "actual": out[:300],
                    "expected": str(raw_exp)[:300],
                    "returned_none_with_print": False,
                    "error": "",
                })
        except Exception as exc:
            tb = traceback.format_exc().splitlines()
            clean_tb = [ln for ln in tb[-3:] if "runner.py" not in ln]
            short_tb = "\n".join(clean_tb) if clean_tb else f"{type(exc).__name__}: {exc}"
            results.append({
                "label": label,
                "hidden": is_hidden,
                "passed": False,
                "actual": "",
                "expected": str(raw_exp)[:300],
                "returned_none_with_print": False,
                "error": short_tb[:300],
            })
    sys.stdout.buffer.write(json.dumps({"results": results}, ensure_ascii=False).encode("utf-8"))

if __name__ == "__main__":
    main()
'''


def _static_check(code: str, entry_point: str) -> tuple[str | None, str | None, str]:
    """返回 (错误类别, 致命错误消息, 风险警告信息)。"""
    try:
        tree = ast.parse(code, filename="solution.py")
    except SyntaxError as exc:
        return "syntax_error", f"SyntaxError (第 {exc.lineno} 行): {exc.msg}", ""

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in FORBIDDEN_MODULES:
                    return (
                        "security_denied",
                        f"安全策略拒绝：禁止导入受限系统/网络模块 `{root}`",
                        f"安全拦截：尝试导入受限模块 `{root}`",
                    )
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root in FORBIDDEN_MODULES:
                return (
                    "security_denied",
                    f"安全策略拒绝：禁止从受限系统/网络模块 `{root}` 导入",
                    f"安全拦截：尝试从受限模块 `{root}` 导入",
                )
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id in FORBIDDEN_CALLS:
                return (
                    "security_denied",
                    f"安全策略拒绝：禁止调用文件或动态执行函数 `{node.func.id}()`",
                    f"安全拦截：尝试调用受限函数 `{node.func.id}()`",
                )

    warning = ""
    if entry_point:
        fn_nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == entry_point]
        if fn_nodes:
            fn = fn_nodes[0]
            returns = [n for n in ast.walk(fn) if isinstance(n, ast.Return) and n.value is not None]
            if len(returns) == 1 and isinstance(returns[0].value, ast.Constant):
                warning = "疑似直接返回固定常量（硬编码返回值），请教师复核逻辑通用性"
    return None, None, warning


def run_python_sandbox(
    code: str,
    test_cases: list[dict],
    max_score: float = 100.0,
    entry_point: str = "",
) -> SandboxResult:
    total = len(test_cases)
    pub_total = sum(1 for c in test_cases if not c.get("is_hidden"))
    hid_total = total - pub_total
    if total == 0:
        return SandboxResult(
            score=0.0,
            passed_count=0,
            total_count=0,
            log="沙箱状态：config_error | 题目未配置有效测试用例，禁止自动给满分。",
            status="config_error",
            security_warning="题目未配置有效测试用例",
        )

    err_kind, fatal_err, sec_warn = _static_check(code, entry_point)
    if fatal_err:
        header = f"沙箱状态：{err_kind} | 公开样例 0/{pub_total} · 隐藏用例 0/{hid_total}（折合 0/{max_score:g} 分）"
        return SandboxResult(
            score=0.0,
            passed_count=0,
            total_count=total,
            log=f"{header}\n{fatal_err}",
            status=err_kind or "failed",
            public_passed=0,
            public_total=pub_total,
            hidden_passed=0,
            hidden_total=hid_total,
            security_warning=sec_warn,
        )

    with tempfile.TemporaryDirectory(prefix="pyke_sbx_") as tmpdir:
        tmp = Path(tmpdir)
        runner_path = tmp / "runner.py"
        payload_path = tmp / "payload.json"
        runner_path.write_text(RUNNER_SCRIPT, encoding="utf-8")
        payload_path.write_text(
            json.dumps(
                {"source": code, "entry_point": entry_point, "cases": test_cases},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        try:
            proc = subprocess.run(
                [sys.executable, "-I", "-X", "utf8", str(runner_path), str(payload_path)],
                cwd=str(tmp),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=settings.sandbox_timeout_sec,
            )
        except subprocess.TimeoutExpired:
            header = f"沙箱状态：timeout | 公开样例 0/{pub_total} · 隐藏用例 0/{hid_total}（折合 0/{max_score:g} 分）"
            return SandboxResult(
                score=0.0,
                passed_count=0,
                total_count=total,
                log=f"{header}\n[运行超时] 代码执行超过 {settings.sandbox_timeout_sec:.1f} 秒时限，已被强制终止并回收资源（疑似死循环或入口未返回）。",
                status="timeout",
                public_passed=0,
                public_total=pub_total,
                hidden_passed=0,
                hidden_total=hid_total,
                security_warning="沙箱运行超时（疑似死循环）",
            )

    if proc.returncode != 0 or not proc.stdout.strip():
        header = f"沙箱状态：runtime_error | 公开样例 0/{pub_total} · 隐藏用例 0/{hid_total}（折合 0/{max_score:g} 分）"
        return SandboxResult(
            score=0.0,
            passed_count=0,
            total_count=total,
            log=f"{header}\n[沙箱运行异常] 代码在执行阶段异常退出。",
            status="runtime_error",
            public_passed=0,
            public_total=pub_total,
            hidden_passed=0,
            hidden_total=hid_total,
            security_warning=sec_warn,
        )

    try:
        parsed = json.loads(proc.stdout)
        results = parsed.get("results", [])
    except Exception:
        return SandboxResult(
            score=0.0,
            passed_count=0,
            total_count=total,
            log="[沙箱输出解析失败]",
            status="runtime_error",
            public_total=pub_total,
            hidden_total=hid_total,
            security_warning=sec_warn,
        )

    passed_count = sum(1 for r in results if r.get("passed"))
    pub_passed = sum(1 for r in results if not r.get("hidden") and r.get("passed"))
    hid_passed = sum(1 for r in results if r.get("hidden") and r.get("passed"))
    any_none_print = any(r.get("returned_none_with_print") for r in results)
    any_config_err = any(r.get("config_error") for r in results)

    if any_config_err:
        st = "config_error"
        score = 0.0
        sec_warn = sec_warn or "测试用例缺少有效期望输出配置"
    elif passed_count == total:
        st = "passed"
        score = round((passed_count / total) * max_score, 1)
    elif passed_count > 0:
        st = "partial"
        score = round((passed_count / total) * max_score, 1)
    elif any_none_print:
        st = "return_error"
        score = 0.0
    elif any(r.get("error") for r in results):
        st = "runtime_error"
        score = 0.0
    else:
        st = "failed"
        score = 0.0
    lines = [
        f"沙箱状态：{st} | 公开样例 {pub_passed}/{pub_total} · 隐藏用例 {hid_passed}/{hid_total}（折合 {score}/{max_score:g} 分）"
    ]
    for idx, r in enumerate(results, 1):
        is_hid = bool(r.get("hidden"))
        tag = "隐藏用例" if is_hid else "公开样例"
        status_txt = "PASS" if r.get("passed") else "FAIL"
        label = r.get("label", "") if not is_hid else f"隐藏边界测试 #{idx}"
        line = f"[{status_txt}] #{idx} ({tag}) {label}"
        if not r.get("passed"):
            if is_hid:
                if r.get("returned_none_with_print"):
                    line += " -> 函数返回了 None（请使用 return 返回计算结果，而非仅 print）"
                else:
                    line += " -> 未通过隐藏边界校验（输入与期望值已保密）"
            else:
                if r.get("error"):
                    line += f" -> {r['error']}"
                else:
                    line += f" -> 期望: {r.get('expected')} | 实际: {r.get('actual')}"
        lines.append(line)

    return SandboxResult(
        score=score,
        passed_count=passed_count,
        total_count=total,
        log="\n".join(lines),
        status=st,
        public_passed=pub_passed,
        public_total=pub_total,
        hidden_passed=hid_passed,
        hidden_total=hid_total,
        return_none_with_print=any_none_print,
        security_warning=sec_warn,
        case_results=results,
    )
