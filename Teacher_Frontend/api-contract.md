# Teacher Frontend API Contract

Base URL: `http://localhost:3002/api/v1/teacher`

所有成功响应使用 `{ "code": 0, "message": "ok", "data": ... }`。M11B 起，下面的读接口仅表示旧版历史数据，响应有 `X-Learning-Source: legacy-readonly`，不作为 M9 观察。

## 读取长期学习洞察

- `GET /insights/students`
- `GET /insights/students/:studentId`
- `GET /insights/tags?studentId=`
- `GET /insights/reports?studentId=&period=`

学生画像返回正确率、答题量、压力指数、活跃天数、近期叙事、下节课重点和人工介入建议。标签必须携带证据、置信度和审核状态。

## 旧教师观察写入已退役

`POST /students/:studentId/feedback` 返回 HTTP 410，code 为 `TEACHER_FEEDBACK_RETIRED`。
页面不再提供旧提交表单；服务端不再调用旧事实写入客户端。没有将教师反馈偷偷转换成 M8 学生作答事实。

## 尚未实现

课程、作业、提交与批改、标签审核、教学建议采纳均不属于当前 API。实现前不应返回模拟成功结果。
