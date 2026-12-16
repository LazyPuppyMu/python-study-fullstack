# 开发与运维说明

## 环境和演示数据

- 推荐 Python 3.12。Windows 手工建环境可运行 `python -m venv .venv`，再用 `.\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt`。依赖变化时重新执行安装命令。
- `scripts/dev.py` 固定绑定回环地址并使用项目根目录的 SQLite，启动时临时生成登录签名密钥。默认端口 8010，另可指定 `--port 8012`。请勿同时启动多个指向同一演示库的实例。
- `--demo` 补充模拟数据，`--open` 在健康检查通过后打开浏览器。内置初始化仅在空库导入题库。修改种子后优先在新的开发副本检查，不要重置他人的数据。
- 若需试用模型，将 `.env.example` 复制为本机 `.env`，仅填自己的 `DEEPSEEK_API_KEY`，按需调整 `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`。本机入口只读取这三项，已设置的同名环境变量优先。启用后相关题目、提交代码、提问或知识库片段可能发送到配置的模型服务。仅使用获准的合成数据。
- 发布用题库应独立维护。演示库内的隐藏用例与脚本中的参考答案均可被仓库成员看到。

## 测试范围

`scripts/check.py` 检查浏览器脚本语法和前端行为，依次运行 [端到端流程](../tests/e2e_verify.py) 和 [题库检查](../tests/verify_assets_and_redteam.py)。每组 Python 测试使用独立临时目录和本地规则评分。端到端组验证默认提交频率上限。题库组为连续验证 17 份测试输入，在该进程内单独提高频率上限。挑战题通过接口取得作答会话并等待最短时长。

这组测试不覆盖真实外部模型、浏览器兼容性、正式部署、并发容量或生产隔离。当前环境的 Starlette 测试客户端可能提示 httpx 兼容层弃用，升级时应重复核验。

## 容器与运维

[Compose](../docker-compose.yml) 配置 PostgreSQL 16、后端和 Caddy。首次在隔离机器运行前复制 `.env.example` 并更换数据库口令、JWT 签名密钥与全部种子账号密码。数据库口令建议使用随机十六进制字符串，避免 URL 插值中的保留字符。不要将配置值贴入协作记录。

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

当前 [Caddyfile](../caddy/Caddyfile) 仅声明 HTTP 80。公开环境还需独立配置 HTTPS、账号与访问范围、判题隔离和资源限制。部署前检查主机端口与持久卷，已有数据库修改初始化变量不会自动重置用户。容器配置不属于本地回归测试的覆盖范围。

- [服务巡检](../ops/healthcheck.sh) 默认检查 Compose 的三个容器。
- [数据库备份](../ops/backup_pg.sh) 支持 `PYKE_ENV_FILE`、`PYKE_PG_CONTAINER` 与 `PYKE_BACKUP_DIR`。默认会清理符合脚本命名的旧归档，请先检查保留策略。
- [数据库恢复](../ops/restore_pg.sh) 可能替换已有对象。先在独立空库演练、核对目标和备份，再决定正式恢复。备份文件应与源码分开保管。

机器专用的发布脚本、历史截图和迁移笔记保留在原工作机。克隆仓库不需要访问这些文件。
