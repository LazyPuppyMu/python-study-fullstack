# Python 课练

供 Python 课程团队协作开发的教、学、评平台。学生在浏览器里运行公开样例、提交代码，教师查看判题结果和初评建议并确认成绩，管理员维护账号、班级和课程知识库。

**使用范围**　当前版本适合本机开发、课程演示和非计分练习。仓库含示例题的隐藏用例与参考实现，请仅向授权开发者开放。正式计分前请阅读[考核试点与验收清单](docs/assessment.md)。

## 第一次运行

需要 Git 和 **Python 3.12**。前端为原生 JavaScript，无需安装 npm 依赖。开发测试额外使用 Node.js，已在 Node.js 24 上检查。

```sh
git clone https://github.com/LazyPuppyMu/python-study-fullstack.git
cd python-study-fullstack
```

**Windows** 可直接双击 `start-local.cmd`，首次运行创建虚拟环境、安装依赖并初始化演示班级。默认地址为 [http://127.0.0.1:8010/](http://127.0.0.1:8010/)。如需沿用 8012，运行 `.\start-local.cmd --port 8012`。

**macOS / Linux** 可在仓库根目录执行以下命令。

```sh
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r backend/requirements.txt
python scripts/dev.py --demo
```

在已激活的环境中运行 `python scripts/dev.py --port 8012` 可使用指定端口，省略 `--demo` 会跳过额外的模拟提交。空库仍会自动建立基础演示账号、班级、17 道题与 5 份讲义。用 Ctrl+C 停止服务，重启后请重新登录。

| 本地角色 | 初始账号 | 初始口令 |
|---|---|---|
| 学生 | `student01`、`student02` | `123456` |
| 教师 | `teacher01` | `123456` |
| 管理员 | `admin` | `admin123` |

这些账号只供独立开发环境使用。已有库沿用原账号。首次以 `--demo` 启动空库时，脚本会构造 8 名演示学生和 23 份模拟提交。已有提交时跳过批量写入。**`reset-demo-data.cmd` 会重建本机数据**，仅在可丢弃的演示库使用。

## 验证与协作

- 在默认端口打开 [健康检查](http://127.0.0.1:8010/api/health) 和 [接口文档](http://127.0.0.1:8010/docs)。使用其他端口时同步替换。
- Windows 运行 `.\.venv\Scripts\python.exe scripts\check.py`。其他平台激活虚拟环境后运行 `python scripts/check.py`。测试使用临时数据库及本地规则，不消耗模型额度。
- 开发分支和提交检查见 [CONTRIBUTING.md](CONTRIBUTING.md)。遇到版本、数据或环境问题先看[开发与运维说明](docs/development.md)。

| 目录 | 从哪里开始 |
|---|---|
| [frontend](frontend/) | [工作台与事件](frontend/app.js)、[接口客户端](frontend/api.js)、[学情界面](frontend/analytics-ui.js)、[浏览器运行器](frontend/py-runner.js) |
| [backend/app](backend/app/) | [路由与提交](backend/app/main.py)、[模型](backend/app/models.py)、[判题](backend/app/sandbox.py)、[初评](backend/app/ai_service.py)、[学情](backend/app/analytics_service.py) |
| [backend/app/seed_assets](backend/app/seed_assets/) | 演示讲义及扩展题，另有 9 道基础题在 [seed.py](backend/app/seed.py) |
| [scripts](scripts/) 和 [tests](tests/) | 开发启动、生成演示数据、回归测试 |
| [docker-compose.yml](docker-compose.yml)、[caddy](caddy/) 和 [ops](ops/) | PostgreSQL、FastAPI、静态站点、备份和恢复工具 |

本机默认使用项目内 `pyke_local.db`。模型密钥为空时，初评、辅导与出题使用本地兜底逻辑。浏览器首次“运行样例”需要从 jsDelivr 加载 Pyodide。真实学生数据、模型密钥、SSH 文件、个人环境和历史部署资料均不属于协作源码。
