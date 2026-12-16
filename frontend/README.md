# 前端开发

先按[仓库首页](../README.md)启动 FastAPI，再通过同源 HTTP 页面登录。直接打开 HTML 文件无法代表完整的提交和复核流程。

| 文件 | 职责 |
|---|---|
| [index.html](index.html) 与 [styles.css](styles.css) | 页面结构、内容安全策略与响应布局 |
| [config.js](config.js) 与 [api.js](api.js) | 服务地址、会话、请求、数据规范化、分档 |
| [app.js](app.js) | 路由、学生编辑器、教师复核与管理员操作 |
| [analytics-ui.js](analytics-ui.js) | 学生报告、班级画像 |
| [py-runner.js](py-runner.js) | 在浏览器 Worker 中运行公开样例 |

从仓库根目录运行 `python scripts/check.py` 执行完整回归。在当前目录单独执行 `node verify_security.mjs` 可检查前端行为。

默认取页面来源作为服务地址。开发代理请优先使用同源转发。跨域联调需一起检查页面的内容安全策略、后端允许来源和会话隔离，勿把个人网络地址写入源码。

[接口与数据约定](BACKEND_API_SPEC.md) · [考核试点清单](../docs/assessment.md)
