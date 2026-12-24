<div align="center">
  <img src="./public/scriptforge-badge.svg" height="58" alt="ScriptForge" />

  <h3>从小说到剧本 —— 面向长篇文本的流式 AI 剧本改编工作台</h3>

  <p>
    <img src="https://img.shields.io/badge/Next.js-16-000000?style=flat-square&logo=next.js" alt="Next.js 16" />
    <img src="https://img.shields.io/badge/React-19-149ECA?style=flat-square&logo=react&logoColor=white" alt="React 19" />
    <img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
  </p>

  <p>
    <a href="#核心特性">核心特性</a> ·
    <a href="#动态视觉与多层壁纸">动态视觉</a> ·
    <a href="#架构与数据流">架构设计</a> ·
    <a href="#本地开发">本地开发</a> ·
    <a href="#部署到-cloudflare-workers">Cloudflare 部署</a>
  </p>
</div>

<p align="center">
  <img src="./docs/assets/home-preview.webp" width="100%" alt="ScriptForge 首页动态壁纸与工作区入口" />
</p>

**ScriptForge** 是一个将长篇小说转化为**可编辑、可溯源、结构化剧本初稿**的全栈工作台。打开 TXT / Markdown 原稿、粘贴文本，或将文件直接拖入画面任意位置，即可在同一工作区内完成原著阅读、智能问答、分章/全书流式改编、人物关系图谱核对以及 TOML 无损导入导出。

---

## 核心特性

| 模块 | 能力说明 |
| :--- | :--- |
| **原著阅读与智能分章** | 自动识别清晰章节标题并规范化 Gutenberg / Markdown 文本，支持简繁体中文检索；对于无结构文本，Agent 可通过工具自主检索并切分章节。 |
| **问答与编辑双模式 Agent** | 基于 [`agent-loop-dsl`](https://github.com/mizorewww/agent-loop-dsl) 与 **OpenAI Responses API** 驱动。**问答模式**只读检索原著；**编辑模式**支持场景、节拍、人物/地点实体、关系与自由属性修订，并在 `finish` 阶段自动校验引用与原文引证。 |
| **分章流式起草与断点续编** | 服务端通过 SSE 实时推送场次标题、动作与对白；生成期间可随时切回原著浏览或中止（已落盘改动自动保留），续编会自动跳过已完成及显式延后章节，并支持定向重试 **待核对** 章节。 |
| **原文溯源与关系图谱** | 场景与确认引文可直接回跳定位原文段落；未知的说话人、地点、时间与动机支持保留显式 `null`（未知态），避免模型强行编造；内置交互式人物关系图谱与直接编辑面板。 |
| **历史追踪与离线持久化** | 顶部 **历史** 面板记录用户与助手的全部对话与字段级 Diff，支持一键撤销最近一次助手改动；浏览器端通过 **IndexedDB** 增量保存工作区快照，避免重复存储小说全文。 |
| **JSON / TOML 无损交换** | 内部状态与工具调用采用 JSON，剧本导出与重新打开统一使用 **TOML**（支持 `null_encoding` / `@null` 往返无损序列化）；手动编辑非法文本时自动保留上一份有效文档并拦截导出。 |

---

## 动态视觉与多层壁纸

<img width="1918" height="919" alt="image" src="https://github.com/user-attachments/assets/aaee41fa-30d6-4ae0-a7de-43e24000b70c" />

<img width="1920" height="917" alt="image" src="https://github.com/user-attachments/assets/f7b9dc16-b9d5-44e4-a0e0-567c73f823db" />

<img width="1913" height="913" alt="image" src="https://github.com/user-attachments/assets/692fe4c6-16d8-435a-840d-927597447ba3" />

---

## 架构与数据流

```mermaid
flowchart LR
  subgraph Client["浏览器工作台 (Next.js App Router + React 19 + Appica UI)"]
    Intake["首页动态壁纸 / 全屏拖入 TXT & MD"]
    Reader["原著阅读器 & 简繁检索"]
    Studio["分场剧本编辑器 & 关系图谱"]
    Panel["底部 Agent 面板 & 历史 Diff"]
    IDB[("IndexedDB 增量快照")]
  end

  subgraph Server["服务端路由 (POST /api/generate · SSE)"]
    Loop["agent-loop-dsl 会话循环"]
    Tools["阅读 / 检索 / 分章 / 场景 / 图谱工具"]
    Check["引文核验 & 引用校验"]
  end

  LLM["Responses API 兼容端点<br/>POST {OPENAI_BASE_URL}/responses"]

  Intake --> Reader --> Panel
  Panel -->|"SSE 请求 / 中断信号"| Loop
  Loop <--> Tools
  Loop --> Check
  Loop <-->|"Responses API"| LLM
  Loop -->|"增量场景与流式预览事件"| Studio
  Studio <--> IDB
```

更多格式规范与开发约定请查阅：
- 剧本交换格式规范：[docs/screenplay-schema.md](docs/screenplay-schema.md)
- 仓库架构与代码约定：[AGENTS.md](AGENTS.md)

---

## 本地开发

环境要求：**Node.js ≥ 20.9**、**npm**、**Git**。

1. 安装依赖并配置环境变量：
   ```bash
   cp .env.local.example .env.local
   npm install
   ```

2. 在 `.env.local` 中填入支持 **OpenAI Responses API** 的服务商参数（服务端请求地址为 `${OPENAI_BASE_URL}/responses`）：

   | 环境变量 | 必填 | 默认值 | 说明 |
   | :--- | :---: | :--- | :--- |
   | `OPENAI_BASE_URL` | 是 | — | Responses API 基础地址（无需末尾 `/responses`） |
   | `OPENAI_MODEL` | 是 | — | 模型名称 |
   | `OPENAI_API_KEY` | 是 | — | API 密钥 |
   | `SCRIPTFORGE_AUTH_SECRET` | 是 | — | 服务端访问口令与签名密钥，用于签发 HTTP-only 会话 Cookie 与签名 Bearer Token |
   | `SCRIPTFORGE_ALLOWED_ORIGINS` | 否 | 同源 | 允许访问的站点来源列表（逗号分隔，如 `https://app.example.com`）；未设置时仅允许同源请求 |
   | `SCRIPTFORGE_TRUST_PROXY` | 否 | `false` | 设为 `true` 时信任反向代理追加的最右侧 `X-Forwarded-Host` 与 `X-Forwarded-Proto` 请求头（用于同源推导与 TLS `Secure` Cookie 判断）；未启用时默认忽略转发头。若部署在受信任反向代理（如 Nginx、Cloudflare）之后且未显式配置 `SCRIPTFORGE_ALLOWED_ORIGINS`，请开启此项 |
   | `SCRIPTFORGE_SESSION_TTL_SEC` | 否 | `86400` | 会话凭证有效期（秒） |
   | `SCRIPTFORGE_RATE_LIMIT_MAX` | 否 | `20` | 单个会话在时间窗口内允许的最大 `/api/generate` 请求次数 |
   | `SCRIPTFORGE_RATE_LIMIT_WINDOW_MS` | 否 | `60000` | 限流滑动时间窗口长度（毫秒） |
   | `SCRIPTFORGE_MAX_CONCURRENT_STREAMS` | 否 | `2` | 单个会话允许的最大并发生成流数量 |
   | `SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX` | 否 | `40`（`2 × 单会话上限`） | 全服务端所有会话在时间窗口内共享的最大 `/api/generate` 请求总次数 |
   | `SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS` | 否 | `4`（`2 × 单会话上限`） | 全服务端所有会话共享的最大并发生成流总数 |
   | `SCRIPTFORGE_TRUSTED_PROXY` | 否 | `none` | 可信代理 IP 提取模式（`none` / `cloudflare` / `xff`）；默认 `none` 忽略所有代理头防止伪造，Cloudflare 部署设为 `cloudflare`，标准反向代理设为 `xff` |
   | `SCRIPTFORGE_TRUSTED_PROXY_HOPS` | 否 | `1` | `SCRIPTFORGE_TRUSTED_PROXY=xff` 时可信代理跳数（从 `X-Forwarded-For` 右侧按跳数提取真实客户端 IP） |
   | `AGENT_FUEL` | 否 | `200` | 单轮 Agent 最大工具/推理预算 |
   | `AGENT_CONTEXT_WINDOW` | 否 | `120000` | 上下文窗口大小（用于自动截断压缩） |

   > **安全提示**：首次在浏览器中使用 AI 改编或问答功能时，点击顶部 **验证口令** 输入 `SCRIPTFORGE_AUTH_SECRET`，服务端校验通过后会下发 `HttpOnly`、`SameSite=Lax`（HTTPS 下启用 `Secure`）的签名会话 Cookie。`/api/generate` 同时强制校验 `Content-Type: application/json`、`Origin` / `Sec-Fetch-Site` 与单客户端限流，防止未授权调用与跨站请求伪造。

3. 启动开发服务器并访问 [http://localhost:3000](http://localhost:3000)：
   ```bash
   npm run dev
   ```

---

## 部署到 Cloudflare Workers

本项目已内置 [`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare) 适配配置（[open-next.config.ts](open-next.config.ts) 与 [wrangler.jsonc](wrangler.jsonc)），支持直接在 Cloudflare Dashboard 连接 GitHub 仓库自动构建部署：

1. 进入 **Cloudflare Dashboard → Workers & Pages → Create → Workers → Connect to Git**，选择本仓库。
2. 按下表填写构建参数：

   | 配置项 | 填写值 |
   | :--- | :--- |
   | **Build command** | `npm run cf:build` |
   | **Deploy command** | `npx wrangler deploy` |
   | **Root directory** | `/`（留空即可） |

3. 在 **Build Variables** 与 **Runtime Variables / Secrets** 中配置环境变量：
   - **Build variable**：`NODE_VERSION` = `22`
   - **Runtime variables / secrets**：`OPENAI_BASE_URL`、`OPENAI_MODEL`、`OPENAI_API_KEY`、`SCRIPTFORGE_AUTH_SECRET`（强烈建议设为 Secret）、`SCRIPTFORGE_TRUSTED_PROXY=cloudflare`（启用 `CF-Connecting-IP` 登录与按 IP 限流）；按需配置 `SCRIPTFORGE_ALLOWED_ORIGINS`、`SCRIPTFORGE_RATE_LIMIT_MAX`、`SCRIPTFORGE_RATE_LIMIT_WINDOW_MS`、`SCRIPTFORGE_MAX_CONCURRENT_STREAMS`、`SCRIPTFORGE_GLOBAL_RATE_LIMIT_MAX`、`SCRIPTFORGE_GLOBAL_MAX_CONCURRENT_STREAMS`、`AGENT_FUEL`、`AGENT_CONTEXT_WINDOW`。

> **提示**：Workers 免费版对单个 Worker 压缩体积（3 MB）与单次请求 `fetch` 子请求数（50 次）有限制。若需要频繁执行长篇全书多轮改编，建议使用 **Workers Paid** 套餐或以 Node.js 容器/VPS 部署（前面挂载 Cloudflare 代理即可原生透传 SSE）。

### 常用命令

```bash
npm run dev          # 本地开发（http://localhost:3000）
npm test             # 运行安全守卫、鉴权、限流与 HTTP 客户端自动化测试
npm run build        # Next.js 生产构建 + TypeScript 严格检查
npm run cf:build     # 使用 OpenNext 构建 Cloudflare Workers 产物（.open-next/）
npm run cf:deploy    # 构建并部署到 Cloudflare Workers
```
