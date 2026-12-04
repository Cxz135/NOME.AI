# NOME.AI 教师端前端

2026-11-17 M11B：教师端保留旧版历史读取，不参与新版 M9 学习观察。页面标注历史来源，后端返回 `X-Learning-Source: legacy-readonly`；没有运行时 mock。

## 历史读取

- AI 洞察：读取 Agent 聚合的学生画像、动态标签和周期报告。
- 学生列表：只展示已产生长期学习画像的学生。
- 学生详情：展示确定性指标、Agent 叙事、标签和报告。
- 教师观察：旧提交界面已移除，反馈接口返回 410 `TEACHER_FEEDBACK_RETIRED`。新版教师事实契约尚未接入。

课程日历、作业布置、批改、标签审核和教学建议采纳尚未实现，因此不出现在当前导航中。

## 启动

```bash
cd Teacher_Frontend
node serve.js
```

访问 `http://localhost:8765/#insights`。前端只请求 `http://localhost:3002/api/v1/teacher`；数据源未连接时显示明确空态，不回退到演示数据。
