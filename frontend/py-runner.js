/* =========================================================
   Python 课练 · 浏览器端 Pyodide 试运行沙箱（Web Worker + 超时终止）
   仅用于学生提交前的本地预览运行，不计入正式提交与成绩
   ========================================================= */

(function (global) {
  const APP_CONFIG = global.__PYKE_CONFIG__ || {};
  const PYODIDE_BASE = (APP_CONFIG.pyodideBaseUrl || 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/').replace(/\/+$/, '') + '/';

  const PYTHON_HARNESS = `
import ast, io, json, sys, traceback, contextlib

def _parse_val(raw):
    if raw is None:
        return None
    if not isinstance(raw, str):
        return raw
    s = raw.strip()
    if s == '':
        return ''
    try:
        return json.loads(s)
    except Exception:
        pass
    try:
        return ast.literal_eval(s)
    except Exception:
        return s

def _invoke_entry(fn, raw_input):
    if raw_input is None or (isinstance(raw_input, str) and raw_input.strip() == ''):
        return fn()
    if isinstance(raw_input, str):
        s = raw_input.strip()
        try:
            arr = json.loads('[' + s + ']')
            if len(arr) > 1:
                return fn(*arr)
            if len(arr) == 1:
                return fn(arr[0])
        except Exception:
            pass
        try:
            tup = ast.literal_eval('(' + s + ',)')
            if isinstance(tup, tuple) and len(tup) > 1:
                return fn(*tup)
        except Exception:
            pass
    return fn(_parse_val(raw_input))

def _equal(actual, expected_raw):
    if expected_raw is None or (isinstance(expected_raw, str) and expected_raw.strip() == ''):
        return None
    exp = _parse_val(expected_raw)
    if isinstance(actual, bool) != isinstance(exp, bool):
        return False
    if actual == exp:
        return True
    if actual is not None and not isinstance(actual, bool) and str(actual).strip() == str(expected_raw).strip():
        return True
    return False

def run_preview(source, cases_json, entry_point=''):
    cases = json.loads(cases_json)
    results = []
    entry = (entry_point or '').strip()

    for idx, c in enumerate(cases):
        label = c.get('label') or f'样例 {idx + 1}'
        raw_in = c.get('input', '')
        raw_exp = c.get('expected', '')
        stdout_buf = io.StringIO()
        ns = {'__name__': '__main__'}
        try:
            if entry:
                with contextlib.redirect_stdout(stdout_buf):
                    exec(compile(source, 'solution.py', 'exec'), ns)
                fn = ns.get(entry)
                if not callable(fn):
                    results.append({
                        'label': label,
                        'input': str(raw_in),
                        'expected': str(raw_exp),
                        'actual': '',
                        'stdout': stdout_buf.getvalue(),
                        'passed': False,
                        'error': f'未找到入口函数 {entry}()',
                    })
                    continue
                with contextlib.redirect_stdout(stdout_buf):
                    ret = _invoke_entry(fn, raw_in)
                out_text = stdout_buf.getvalue().rstrip('\\r\\n')
                actual_val = ret
                actual_str = repr(ret) if isinstance(ret, str) else str(ret)
                passed = _equal(actual_val, raw_exp)
                err_hint = ''
                if not passed and ret is None and out_text != '':
                    err_hint = f'函数返回了 None（检测到 print 输出 {out_text!r}，函数题请使用 return 返回结果）'
                results.append({
                    'label': label,
                    'input': str(raw_in),
                    'expected': str(raw_exp),
                    'actual': actual_str,
                    'stdout': out_text,
                    'passed': passed,
                    'error': err_hint,
                })
            else:
                old_stdin = sys.stdin
                sys.stdin = io.StringIO(str(raw_in))
                try:
                    with contextlib.redirect_stdout(stdout_buf):
                        exec(compile(source, 'solution.py', 'exec'), ns)
                finally:
                    sys.stdin = old_stdin
                out = stdout_buf.getvalue().rstrip('\\r\\n')
                passed = _equal(out, raw_exp)
                results.append({
                    'label': label,
                    'input': str(raw_in),
                    'expected': str(raw_exp),
                    'actual': out,
                    'stdout': out,
                    'passed': passed,
                    'error': '',
                })
        except Exception as e:
            tb = traceback.format_exc().splitlines()
            short_tb = '\\n'.join(tb[-4:]) if len(tb) > 4 else '\\n'.join(tb)
            results.append({
                'label': label,
                'input': str(raw_in),
                'expected': str(raw_exp),
                'actual': '',
                'stdout': stdout_buf.getvalue(),
                'passed': False,
                'error': short_tb or str(e),
            })

    return json.dumps({'results': results}, ensure_ascii=False)
`;

  function buildWorkerCode() {
    return `
      let pyodide = null;
      let runPreview = null;
      const PY_HARNESS = ${JSON.stringify(PYTHON_HARNESS)};
      const PY_BASE = ${JSON.stringify(PYODIDE_BASE)};

      async function ensurePyodide() {
        if (pyodide) return;
        importScripts(PY_BASE + 'pyodide.js');
        pyodide = await loadPyodide({ indexURL: PY_BASE });
        pyodide.runPython(PY_HARNESS);
        runPreview = pyodide.globals.get('run_preview');
      }

      self.onmessage = async (ev) => {
        const { id, type, source, cases, entryPoint } = ev.data || {};
        try {
          if (type === 'warmup') {
            await ensurePyodide();
            self.postMessage({ id, ok: true, version: pyodide.version });
            return;
          }
          if (type === 'run') {
            await ensurePyodide();
            const raw = runPreview(source || '', JSON.stringify(cases || []), entryPoint || '');
            const parsed = JSON.parse(raw);
            self.postMessage({ id, ok: true, results: parsed.results || [] });
          }
        } catch (err) {
          self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
        }
      };
    `;
  }

  let worker = null;
  let workerUrl = null;
  let workerReady = false;
  let cdnUnavailableUntil = 0;
  let reqSeq = 0;

  function destroyWorker() {
    if (worker) {
      try { worker.terminate(); } catch { /* ignore */ }
      worker = null;
    }
    workerReady = false;
  }

  function ensureWorker() {
    if (worker) return worker;
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') {
      throw new Error('当前浏览器不支持 Web Worker，无法启动本地 Python 沙箱');
    }
    if (!workerUrl) {
      const blob = new Blob([buildWorkerCode()], { type: 'application/javascript' });
      workerUrl = URL.createObjectURL(blob);
    }
    worker = new Worker(workerUrl);
    return worker;
  }

  const PyRunner = {
    isReady() { return workerReady; },

    async run({ source, cases, entryPoint = '', timeoutMs = 4500 }) {
      if (!workerReady && Date.now() < cdnUnavailableUntil) {
        throw new Error('浏览器本地 Pyodide 运行环境暂不可用（已快速切换同源独立预览）');
      }
      const w = ensureWorker();
      const id = ++reqSeq;
      const effectiveTimeout = workerReady ? timeoutMs : Math.max(timeoutMs, 6000);

      return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const wasReady = workerReady;
          destroyWorker();
          if (!wasReady) cdnUnavailableUntil = Date.now() + 60000;
          reject(new Error(wasReady
            ? `运行超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已自动终止以防止死循环卡死页面`
            : '浏览器本地 Pyodide 运行环境加载超时（当前网络可能无法访问外部 CDN）'));
        }, effectiveTimeout);

        const onMsg = (ev) => {
          const data = ev.data || {};
          if (data.id !== id) return;
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          if (data.ok) {
            workerReady = true;
            cdnUnavailableUntil = 0;
            resolve(data.results || []);
          } else {
            if (!workerReady) cdnUnavailableUntil = Date.now() + 60000;
            reject(new Error(data.error || 'Python 沙箱执行失败'));
          }
        };

        const onErr = (ev) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const wasReady = workerReady;
          destroyWorker();
          if (!wasReady) cdnUnavailableUntil = Date.now() + 60000;
          reject(new Error(ev?.message || 'Python 运行环境初始化异常'));
        };

        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);
        w.postMessage({ id, type: 'run', source, cases, entryPoint });
      });
    },
  };

  global.PyRunner = PyRunner;
})(typeof window !== 'undefined' ? window : globalThis);
