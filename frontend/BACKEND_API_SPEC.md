# 接口与数据约定

本机启动后可查看 [FastAPI 文档](http://127.0.0.1:8010/docs) 和 [OpenAPI](http://127.0.0.1:8010/openapi.json)。端口由启动参数决定。以 [main.py](../backend/app/main.py) 和 [api.js](api.js) 为当前实现。

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/auth/login`、`/api/users/me`、`/api/auth/logout` | POST、GET、POST | 表单登录、本人角色、退出 |
| `/api/classes/`、`/api/classes/{class_id}` | GET / POST、PUT / DELETE | 班级列表与维护 |
| `/api/questions/`、`/api/questions/{question_id}` | GET / POST、GET / PUT / DELETE | 题目列表、详情与维护 |
| `/api/questions/{question_id}/attempt-token` | POST | 挑战题作答会话，含最短作答时间 |
| `/api/questions/submit` | POST | 正式提交，重试复用同一次的 `X-Idempotency-Key` |
| `/api/questions/my-submissions`、`/api/questions/submissions/{submission_id}/result` | GET | 本人提交历史与复核结果 |
| `/api/questions/reviews/pending`、`/api/questions/reviews/{review_id}` | GET | 待复核列表与详情 |
| `/api/questions/reviews/{review_id}/publish`、`/api/questions/reviews/batch-publish` | POST | 单份确认与批量确认，当前页面批量流程逐份发请求 |
| `/api/knowledge/bases/`、`/api/knowledge/chat` | GET、POST | 课程知识库与问答 |
| `/api/analytics/student-evaluation`、`/api/analytics/class-portrait` | GET | 个人和班级视图 |

列表通常以 `items` 包装。区分 `submission_id` 与 `review_id`。成绩发布依据复核状态，零分也是有效成绩。`test_score` 是机测结果，`ai_suggested_score` 可能来自本地规则，`final_score` 为教师发布结果。`used_ai` 只反映当前记录的标记，不能证明本人独立作答。

学生端只接收公开样例。教师所见的测试集、学生个人信息和预警内容不得出现在公开截图、调试工单或前端静态文件中。
