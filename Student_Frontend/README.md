# NOME.AI Student Frontend

2026-11-17：正常入口为 `App → LearningApp`，教学工作台为 `TutorWorkspace`。首页、学习观察和作答回顾读取同一 M9 投影；判分与帮助发布由 TS 服务保存。当前只有两道准入电场题可以练习，其他题目只读。

详细调用链、配置和验收：[M11B 导读](../docs/agent-kernel/11b-legacy-cutover-walkthrough.md)。

## 启动

建议先从仓库 `backend/` 运行 `.venv/bin/python -m scripts.serve_tutor_demo`，使用脚本输出的地址。它运行完整应用和隔离数据库，默认离线模型，无在线调用。

常规开发需要 Node 24 和已配置的新 TS/Python 服务：

```bash
npm install
VITE_API_BASE_URL=http://localhost:5173 npm run dev
npm run build
```

访问 `http://localhost:5173/student/`。Vite 将 `/api/*` 代理至 TS；新页面不直接请求 Python。未设置 `VITE_API_BASE_URL` 时正常页面提示连接服务，不用 mock 数据填充学习记录。`LegacyApp.jsx` 及原 mock adapter 只保留给历史测试，不作为运行模式。

## 当前路由

| 路径（均在 /student 下） | 行为 |
| --- | --- |
| `/`、`/profile` | 学习观察、来源记录、下一步动作 |
| `/errors` | 已记录错误作答的回顾列表，不提供掌握开关 |
| `/tasks`、`/bank` | 查阅题目；仅准入内容有教学链接 |
| `/tutor` | 提交答案、提示/答疑、等待回复、对账恢复、结算与假设纠正 |
| `/summary/:episodeId` | 新协议摘要；历史查询是显式独立链接 |
| `/exercise/:id`、`/bank/exercise/:id` | 旧入口迁移说明和只读题目 |
| `/history`、`/history/sessions/:id` | 旧协议记录，只读 |
| `/notes`、`/notes/:id` | 专用 notes-workspace 启动读取，保留原笔记服务 |
| `/settings` | 独立设置读取与保存 |

`AppStore` 仅在当前笔记页复用其 notes 工作区。正常学习页面不再加载旧 bootstrap、Session、百分比画像或本地判分流程。

## 验证

```bash
npm test -- --run
npm run build
```

M11B 最终 31 个文件、920 项测试通过，其中 `LearningApp.test.jsx` 的 8 项读取真实隔离 HTTP 捕获样本。其他大量测试用于历史组件/业务回归；它们显式导入 LegacyApp，不能称作新产品端到端测试。真实服务和浏览器验收见上述导读。

[API_INTERFACE.md](API_INTERFACE.md) 保留旧协议以便理解历史代码；当前契约以 M11B 导读、TS Tutor routes 和实际 Schema 为准。材料任务数据仍保留，但完整在线材料处理未在本轮验收。
