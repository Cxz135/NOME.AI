# NOME.AI / KnowMe Tutor

> **基于自研 Agent 运行时内核 × 追加式长期记忆 × 全科知识图谱耦合召回的个性化 AI 物理学习系统**

NOME.AI 是一个围绕 **Cambridge AS Physics (9702)** 打造的端到端个性化教学系统。它不是套壳问答机器人，而是一套把 **自研 Python Agent 内核**、**基于不可变证据流的可重放长期记忆（PostgreSQL）** 与 **全科知识图谱多策略召回（Neo4j 5.26 + DashScope `text-embedding-v3`）** 深度耦合的工程系统——让学习证据驱动显式学习地图诊断与隐式 AI 讲解策略（包括**跨章节物理大观念正迁移类比**）。

| 核心指标 | 当前实盘规模（全部端到端验证） |
| --- | --- |
| **全科知识图谱** | `as-physics@2.0.0`：**268** 个双语节点（11 章节 + 6 大物理观念） / **751** 条审校边，**100%** 覆盖 301 道题库考点 |
| **题库与练习闭环** | **294** 道开放选择题（含 **123** 张真题配图）、**23** 套动态练习（专题小练 + 40 题整套真题卷）、结算后解析与错题回炉 |
| **图谱 × 记忆召回** | **4** 套 Neo4j 5.26 耦合召回策略（原生 Fulltext BM25 + 1024 维 Vector HNSW + Cypher 多跳 + M9 长期记忆） |
| **工程质量验证** | **1,170+** 自动化测试全绿（React 948 + Python 187 + Neo4j 36 + 跨服务 TS 35）+ 真机 `deepseek-flash` 6 场景 21/21 HTTP 200 |

---

## 核心界面展示（真机实拍）

### 1. 二级交互式学习地图 × 跨章正迁移详情抽屉
支持按节点类型（核心概念 / 公式定律 / 解题技能 / 跨章桥接）和关系连线（先修 / 需要技能 / 易混淆对照 / 等价解法 / 高频同考）一键点击屏蔽；右侧抽屉实时耦合学生 M9 长期记忆，展示公式适用条件、下游瓶颈影响数以及**跨章节正迁移锚点**（例如学生在 Ch05 独立做对「能量守恒定律」后，浏览 Ch10「基尔霍夫第二定律」时系统自动通过 `BigIdea: 守恒律` 发现并提示可用已掌握概念类比）。

![二级交互知识图谱与跨章正迁移锚点](docs/screenshots/02-learning-map-subgraph-transfer.png)

### 2. 全科一级总览 × Neo4j 混合检索（BM25 + Vector HNSW + RRF）
支持在「按 11 个章节看」与「按 6 大物理观念看」之间切换；顶部搜索框直接接入 Neo4j 5.26 原生混合检索——搜索变形公式 `F = qE` 时，纯 BM25 会把 `E = F/q` 排在第 4、纯向量排在第 2，而 **RRF 融合直接将其召回至第 1**，并靠语义余弦下限（0.50）拦截无关中文提问的 Lucene 单字误召回。

![一级学习地图与混合检索 F=qE](docs/screenshots/01-learning-map-hybrid-search.png)

### 3. 长期记忆 × 知识图谱驱动的 Tutor Chat（真机 `deepseek-flash` 实录）
点击「用这个类比问 Tutor」进入对话后，Agent 自动调用 `search_curriculum_hybrid`、`read_pedagogical_context` 与 `read_learner_state`，结合学生在 Ch05 的真实做题证据自然类比讲解 Ch10 基尔霍夫第二定律（“把力学总能量账本换成每库仑电荷的能量账本”），同时给出易混淆区分轴与严格受审课程依据引用。

![Tutor Chat 跨章正迁移类比讲解](docs/screenshots/03-tutor-chat-cross-chapter-analogy.png)

### 4. 带图真题练习、题内答疑与结算后解析
支持全站 `<QuestionFigure>` 高清题图点击放大、未结算零答案泄露、结算后揭示标准答案与解析、重做原题防虚增掌握度，以及基于策略 4 的图谱引导「换一道新题」。

![带图物理真题工作台与结算解析](docs/screenshots/04-diagram-question-workspace.png)

---

## 系统架构

前后端按职责严格分层：浏览器只与 TypeScript 业务网关交互，学习事实通过 PostgreSQL 事务性 Outbox 异步投递至 Python 内核；知识图谱以冻结版本包为权威源，Neo4j 5.26 提供原生索引与多跳遍历并在断连时自动同版本回退。

```mermaid
flowchart LR
    UI["React 学生端<br/>两级地图 / 练习工作台 / Tutor Chat / 笔记"] --> TS["Fastify + Prisma 业务层<br/>命令幂等 / 快照冻结 / 练习交卷 / 读取模型"]
    TS --> PG[("PostgreSQL 17<br/>不可变学习事实 M8 + Outbox + 记忆投影 M9")]
    TS --> PY["Python Agent 服务<br/>自研 AgentLoop / ToolRuntime / Interrupts"]
    PG --> PY
    PY --> LOG[("JSONL 执行日志<br/>崩溃恢复 / 阶段进度投影")]
    PY --> NEO[("Neo4j 5.26<br/>Fulltext BM25 + 1024d Vector HNSW + Cypher")]
    PY --> LLM["DeepSeek (deepseek-flash)<br/>+ DashScope (text-embedding-v3)"]
```

---

## 三大核心技术亮点

### 1. 自研 Python Agent 运行时内核（`backend/agent_runtime/`）
不依赖黑盒 Agent 框架，围绕教学场景的可控性与可恢复性从零构建执行引擎：
- **显式状态机与持久化日志**：每轮对话、模型请求、工具调用与终结产出均按序写入追加式 JSONL 会话日志，支持 `ask_student` 追问挂起、客户端断连或进程重启后的幂等恢复。
- **确定性服务端守卫**：不靠 Prompt 祈祷防幻觉——`ToolRuntime` 在工具边界强制校验权限范围与参数结构，终结工具提交时由宿主代码校验每条 `sourceIds`、`practiceRefs`、`memoryRefs`、`learningPathRef` 是否来自本轮真实成功的工具返回。
- **运行态阶段进度投影**：在不破坏多轮工具调用架构的前提下，实时从活动会话日志投影中文阶段状态（如“正在融合关键词与向量语义检索全科知识图谱…”、“正在结合知识图谱关联与你的长期记忆整理讲解策略…”）。

### 2. 追加式长期记忆系统 M8/M9（`backend/learning_evidence/`, `backend/learner_state/`）
- **事实与推断严格解耦**：原始作答、提示释放与结算事件（M8）不可变追加写入 PostgreSQL，经 Outbox 同步至 M9，由纯函数 `LearnerStateProjector` 按需重放投影，保证任何时刻状态可审计、可重建。
- **反“假掌握”机制**：明确区分 `unassisted_success_observed`（独立答对）、`assisted_success`（看提示后答对）、`retry_success`（试错后答对）与 `repeated_success`（重复刷原题）——**重做原题只巩固思路，不会立即拉高掌握度或置信度**，必须通过未见过的新变式题验证。
- **用户显式确认的长期记忆**：对话中识别到的教学偏好（如“先画图再给公式”）、概念疑点或错因假设更正，只生成引用本轮学生原话的 `memoryDraft`，经学生在 UI 点击确认后以 CAS 乐观锁落库。

### 3. 长期记忆 × 知识图谱 4 大耦合召回策略（`backend/curriculum/graph_rag.py`）

全科发布包 `as-physics@2.0.0` 覆盖 11 章与 6 大物理观念（`守恒律`、`场与相互作用`、`波与叠加` 等），精选 `PREREQUISITE_OF`、`REQUIRES_SKILL`、`CONTRASTED_WITH`（29 条中文区分轴）、`EQUIVALENT_ROUTE`（8 条解法权衡）、`EXEMPLIFIES`、`TESTED_TOGETHER` 等关系，驱动 4 套耦合召回策略：

| 策略 | 底层实现 | 记忆耦合方式与业务效果 | 实盘验证案例 |
| --- | --- | --- | --- |
| **1. Hybrid 混合锚定 + 语义拒答** | Neo4j 原生 `fulltext.queryNodes` (BM25) + `vector.queryNodes` (DashScope 1024d HNSW) + RRF (`k=60`) | 兼顾精确物理符号公式与口语中文问法；数学余弦下限（0.50）拦截 Lucene CJK 单字噪声 | 搜 `F = qE` 把 `e-f-q` 拉至 #1；搜「今天北京天气」精准返回 `insufficient_evidence (0)` |
| **2. 意图感知子图扩展 + 跨章正迁移** | Cypher 多关系 1-hop 子图 + `EXEMPLIFIES` 2-hop 跨章同观念节点 ∩ M9 `observed_node_ids` | 仅当学生在其他章节**确实独立做对**同观念概念时生成 `positive_transfer_anchors`（无证据绝不幻觉）；薄弱节点自动将易混对照标为 `risk_level=high` | 做对 Ch05 能量守恒后，问 Ch10 基尔霍夫第二定律触发跨章能量账本类比 |
| **3. 掌握度感知先修前沿 + 瓶颈排序** | Cypher 1..2-hop 先修路径 + 1..3-hop `downstream_impact` 下游可达度 + M9 状态剪枝 | 已验证先修自动剪枝；多条未验证先修优先探查下游影响最大的根因瓶颈（如 `charge: 11`、`electric-field: 10`） | 电场力方向出现疑点时，优先推荐诊断根因前置 `electric-field`（影响 10 节点） |
| **4. 图谱引导下一题召回** | Neo4j 邻域关系 + M9 独立答对计数 + 未见题族（`questionFamilyId`）过滤 | 做错补瓶颈前置 → 同考点新变式验证 → `CONTRASTED_WITH` 易混辨析 → `TESTED_TOGETHER` 综合 → 同章推进 | 首题答对能量守恒后自动推同考点新变式并附中文推荐理由 |

---

## 快速启动与验证

环境要求：Python 3.12（`backend/.venv`）、Node.js 24+、运行中的 Docker Desktop（用于启动隔离的 PostgreSQL 17 与 Neo4j 5.26 容器）。

### 1. 一键启动完整隔离真机环境（前端 + TS + Python + PG 17 + Neo4j 5.26）

```bash
cd backend
# 默认连接 backend/.env 中配置的 DeepSeek 与 DashScope 真实接口
.venv/bin/python -m scripts.serve_tutor_demo --live

# 或离线脚本模式（零模型 API 调用，适合离线回归）
.venv/bin/python -m scripts.serve_tutor_demo --offline
```

启动完成后访问终端输出的 `browser_url`（如 `http://127.0.0.1:<port>/student/`）；终端输入 `quit` 自动清理全部进程与隔离 Docker 容器。

### 2. 一键全栈回归与真机验收脚本

```bash
# Python 单元测试（Agent 内核 + 长期记忆 + 4 大图谱召回策略，187 用例）
cd backend
.venv/bin/python -m unittest discover -s tests/tutor
.venv/bin/python -m unittest discover -s tests/runtime
.venv/bin/python -m unittest discover -s tests/semantic

# 真实 Neo4j 5.26 索引与全科图谱一致性验收（7 项全科校验 + 36 项历史契约回归）
.venv/bin/python -m scripts.verify_neo4j_as_physics
.venv/bin/python -m scripts.test_curriculum

# 真机全栈 6 大场景 E2E（含 DeepSeek + DashScope + Neo4j + PG 跨章正迁移实测）
.venv/bin/python -m scripts.verify_live_deepseek

# 前端 37 文件 948 项测试 + Vite 生产构建
cd ../Student_Frontend
npx vitest run && npm run build
```

---

## 项目目录结构

```text
NOME.AI/
├── backend/
│   ├── agent_runtime/        # 自研 AgentLoop、ToolRuntime、ModelGateway、Interrupts、JSONL Session
│   ├── curriculum/           # 图谱契约、发布目录、Neo4j 5.26 原生混合/向量仓储、4 大召回引擎 (graph_rag.py)
│   ├── curriculum_packages/  # 冻结版本包：as-physics@2.0.0（含 DashScope 1024d 冻结向量）& electric-fields-demo
│   ├── learning_evidence/    # M8 不可变学习事实接收箱
│   ├── learner_state/        # M9 纯函数状态重放投影、掌握度状态机与长期记忆存储
│   ├── tutor_app/            # FastAPI 内部服务、ChatService、LearningPathService、三档语气与实时进度
│   └── scripts/              # 一键演示环境、全科图谱打包/向量化、Neo4j 与真机 E2E 验收脚本
├── Student-Backend/          # Fastify + Prisma + PostgreSQL 业务网关、题库准入、动态练习与 Outbox 分发
├── Student_Frontend/         # React + Vite + Tailwind + KaTeX 学生端（两级学习地图、工作台、Chat、笔记）
└── docs/
    └── screenshots/          # 真机实拍核心功能截图
```

---

## 演进规划与边界说明

当前已完成全科核心产品闭环（真模型多模态接入、294 题与 23 套动态练习开放、Markdown/KaTeX 与阶段进度体验、三档语气与错题/笔记闭环、全科 268 节点知识图谱 + 4 大记忆耦合召回策略 + 两级交互地图）。面向公开发布的下一阶段演进已明确契约边界：
- **多模态主观大题批改**：扩展计算题/简答题手写草稿上传与按 Mark Scheme 分步批改闭环；
- **多用户与生产部署**：引入账号登录与动态 `studentId` 鉴权、将 Python 运行态文件迁往共享存储并补齐容器编排与版权题源替换。
