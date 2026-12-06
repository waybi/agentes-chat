#!/usr/bin/env python3
"""Build a curated Understand-Anything knowledge graph for agentes-chat.

Structural facts (files, imports, symbols) come from UA's tree-sitter scanners;
the semantic layer (summaries, layers, tours) is written per UA's file-analyzer
contract, at module/file granularity instead of one node per function.
"""
import json, os, subprocess, datetime, collections

ROOT = "/Users/waybi/Doubao/projects/agentes-chat"
UA = os.path.join(ROOT, ".ua")

nodes, edges = [], []
seen = set()

def node(nid, ntype, name, summary, tags, complexity="moderate", path=None, line_range=None):
    if nid in seen:
        return
    seen.add(nid)
    n = {"id": nid, "type": ntype, "name": name, "summary": summary,
         "tags": tags, "complexity": complexity}
    if path:
        n["filePath"] = path
    if line_range:
        n["lineRange"] = line_range
    nodes.append(n)

def edge(src, dst, etype, desc=None, weight=0.8, direction="forward"):
    if src not in seen or dst not in seen:
        return
    edges.append({"source": src, "target": dst, "type": etype,
                  "direction": direction, "description": desc or "", "weight": weight})

# ---------------------------------------------------------------- project
node("project", "module", "agentes.chat",
     "开源、可自托管的 Slack 替代品：人和 AI Agent 在同一个工作区里协作。Agent 是工作区成员，有角色、指令、模型、预算和负责人，能读频道、领任务、用工具、操作自己的电脑和浏览器。",
     ["product", "monorepo", "AGPL-3.0"], "complex", None)

# ---------------------------------------------------------------- apps
apps = [
    ("app-server", "apps/server", "@agenteschat/server",
     "Bun + Hono 服务端：HTTP/OpenAPI、WebSocket、Better Auth、outbox worker、计算机 socket hub、operator API，以及跑在用户机器上的 runner。",
     ["server", "hono", "bun"], 258944),
    ("app-web", "apps/web", "@agenteschat/web",
     "Vite + React + TanStack Router 的网页端：频道、线程、Agent 管理、Drive、任务、Wiki、仪表盘、设置与 onboarding。",
     ["web", "react", "tanstack"], 463048),
    ("app-mobile", "apps/mobile", "@agenteschat/mobile",
     "Expo 手机端（iOS/Android）：会话、Agent、审批、推送、Live Activity、双栏 iPad/折叠屏适配。",
     ["mobile", "expo", "react-native"], 297120),
    ("app-desktop", "apps/desktop", "@agenteschat/desktop",
     "Tauri 桌面端（macOS/Windows/Linux）：主窗口直接加载站点，另含 This Mac 本机控制、运行本地服务器、托盘与深链。",
     ["desktop", "tauri", "rust"], 56007),
]
for nid, path, pkg, summary, tags, loc in apps:
    node(nid, "module", pkg, summary + f" 约 {loc/1000:.0f}k 行（含样式与测试）。", tags, "complex", path)
    edge("project", nid, "contains", "工作区应用", 0.9)

# ---------------------------------------------------------------- packages
pkgs = [
    ("pkg-engine", "packages/engine", "@agenteschat/engine",
     "系统的大脑：Agent 运行执行器、消息与派发、上下文/记忆、工具网关与审批、路由、例程、连接器、机器与浏览器编排、组织与权限。约 1,296 个文件、59 万行。",
     ["engine", "core", "domain"], "complex"),
    ("pkg-client", "packages/client", "@agenteschat/client",
     "三端共享的 API 客户端与查询层：类型化 api、TanStack Query hooks、实时连接、业务规则 helper（权限、审批、通知、计划用量）。",
     ["client", "shared", "api"], "complex"),
    ("pkg-ui", "packages/ui", "@agenteschat/ui",
     "自研设计系统与组件库：按钮、输入、Dialog、Avatar、消息渲染、图表、widgets、音效、图标；web 与桌面共用，手机端对应自己的 kit。",
     ["design-system", "react", "components"], "complex"),
    ("pkg-db", "packages/db", "@agenteschat/db",
     "Drizzle schema 与迁移：204 张表、397 个迁移，messages 手工分区（0000），PGlite 测试基座。",
     ["database", "drizzle", "postgres"], "complex"),
    ("pkg-adapters", "packages/adapters", "@agenteschat/adapters",
     "可替换适配器：搜索、pub/sub、presence、限流、对象存储、邮件、推送、语音、MCP、Composio、机器协议（v106）、命令策略。",
     ["adapters", "infrastructure"], "complex"),
    ("pkg-providers", "packages/providers", "@agenteschat/providers",
     "模型提供商目录与适配：Anthropic、OpenAI、Gemini、DeepSeek、Kimi、Z.ai、MiniMax、OpenRouter、Command Code、自定义端点；价格、上下文窗口、编码计划与 CLI pins。",
     ["llm", "providers", "pricing"], "complex"),
    ("pkg-modules", "packages/modules", "@agenteschat/modules",
     "版本/模块边界：AgentesModule 接口与 resolveAdapters，让 Cloud 能力以 env 开关的公开代码或独立服务接入。",
     ["edition", "modules", "boundary"], "simple"),
    ("pkg-live", "packages/live", "@agenteschat/live",
     "实时文档与画布的数据模型：block schema、Yjs 编码、ops、Markdown 互转、画布布局，服务端与三端共享。",
     ["live", "document", "canvas"], "complex"),
    ("pkg-tokens", "packages/tokens", "@agenteschat/tokens",
     "设计 token 的跨平台数值：主题色、间距、accent 调色板、名字与路由常量；与 CSS 源保持一致的测试。",
     ["tokens", "design"], "simple"),
    ("pkg-i18n", "packages/i18n", "@agenteschat/i18n",
     "界面与文案国际化：英/葡/西/法/德/意/荷/波/俄/土/日/韩/简中/印尼 14 种语言，含复数、日期与法务文案。",
     ["i18n", "locale"], "complex"),
    ("pkg-analytics", "packages/analytics", "@agenteschat/analytics",
     "产品分析 SDK：事件、调用与限额协议，状态机、浏览器与原生实现，与用量上报（telemetry）分离。",
     ["analytics", "events"], "moderate"),
    ("pkg-config", "packages/config", "@agenteschat/config",
     "唯一的 env 入口：schema.ts 定义所有环境变量，docs:env 生成 .env.example，配置错误统一报错。",
     ["config", "env"], "simple"),
    ("pkg-setup", "packages/setup", "@agenteschat/setup",
     "自托管安装 CLI（MIT）：Docker、Postgres、Tailscale/Caddy、升级与备份的一键安装器。",
     ["setup", "self-host", "cli"], "moderate"),
]
for nid, path, pkg, summary, tags, cx in pkgs:
    node(nid, "module", pkg, summary, tags, cx, path)

dep_matrix = {
    "pkg-adapters": ["pkg-db"],
    "pkg-analytics": [],
    "pkg-client": ["pkg-analytics", "pkg-i18n", "pkg-live", "pkg-providers", "pkg-tokens", "pkg-ui"],
    "pkg-config": [],
    "pkg-db": ["pkg-config"],
    "pkg-engine": ["pkg-adapters", "pkg-db", "pkg-i18n", "pkg-live", "pkg-providers", "pkg-tokens", "pkg-ui"],
    "pkg-i18n": [],
    "pkg-live": [],
    "pkg-modules": ["pkg-adapters", "pkg-config", "pkg-db", "pkg-providers"],
    "pkg-providers": [],
    "pkg-setup": [],
    "pkg-tokens": [],
    "pkg-ui": ["pkg-i18n", "pkg-tokens"],
    "app-server": ["pkg-adapters", "pkg-analytics", "pkg-client", "pkg-config", "pkg-db", "pkg-engine", "pkg-i18n", "pkg-live", "pkg-modules", "pkg-providers", "pkg-setup", "pkg-tokens", "pkg-ui"],
    "app-web": ["pkg-adapters", "pkg-analytics", "pkg-client", "pkg-i18n", "pkg-live", "pkg-ui"],
    "app-mobile": ["pkg-adapters", "pkg-analytics", "pkg-client", "pkg-i18n", "pkg-live", "pkg-tokens", "pkg-ui"],
    "app-desktop": ["pkg-adapters", "pkg-client", "pkg-i18n", "pkg-ui"],
}
for src, dsts in dep_matrix.items():
    for d in dsts:
        edge(src, d, "depends_on", "package.json 依赖", 0.5)

# ---------------------------------------------------------------- subsystems
subs = [
    ("sub-boot", "concept", "启动序列 startServer",
     "config → 日志/错误上报 → 数据库与迁移 → 适配器与模块覆盖 → Better Auth → Hono app → WebSocket → 计算机 socket hub → workers → 优雅停机（运行中的 run 20s 排空）。",
     ["boot", "lifecycle"], "complex", "apps/server/src/start.ts"),
    ("sub-http", "service", "HTTP / OpenAPI 层",
     "createApp 用 @hono/zod-openapi 注册 832 个路由，统一 body 上限、CSRF、cookie session、OpenAPI 快照与 operator 独立监听端口。",
     ["http", "openapi", "hono"], "complex", "apps/server/src/app.ts"),
    ("sub-realtime", "service", "WebSocket 实时层",
     "/api/ws?orgId= 按频道订阅；消息、typing、agent.thinking/phase、审批、通知、桌面/浏览器画面都走这里，跨副本用 Postgres pub/sub 扇出。",
     ["realtime", "websocket", "pubsub"], "complex", "apps/server/src/realtime/ws.ts"),
    ("sub-workers", "pipeline", "outbox 与 workers",
     "Postgres 是唯一队列：outbox 表 + 进程内 worker，支持去重、重试、优先级、延迟；这替代了 Redis/BullMQ（ADR 0005）。",
     ["outbox", "jobs", "postgres"], "complex", "apps/server/src/workers.ts"),
    ("sub-auth", "service", "认证与多租户",
     "Better Auth 处理邮箱/密码、Google/Apple、手机与桌面 handoff、多账号多会话；每个租户数据带 org_id，getMembership 统一算权限。",
     ["auth", "tenancy", "better-auth"], "complex", "apps/server/src/auth.ts"),
    ("sub-executor", "pipeline", "Agent 运行执行器",
     "一次 run 的完整生命周期：claim → 装配上下文 → 选 brain → 多轮模型/工具循环 → 持久化 transcript 与 steps → 结束/等待/审批/暂停；含心跳、恢复、卡死检测、预算与计划限额。",
     ["agent", "runtime", "executor"], "complex", "packages/engine/src/executor.ts"),
    ("sub-dispatch", "pipeline", "消息派发",
     "消息落库的同一个事务里决定谁被唤醒：@mention、DM、频道 lead、例程、consultation；再 enqueue agent_run.execute。",
     ["messages", "dispatch"], "complex", "packages/engine/src/dispatch.ts"),
    ("sub-brains", "concept", "Brain 选择：API 还是本机 CLI",
     "一个 Agent 可以按工作区/计划用模型 API，也可以让 Claude Code、Codex、Cursor、OpenCode、Grok、Antigravity、Devin、Pi 在它自己的电脑上思考。",
     ["brain", "claude-code", "codex"], "complex", "packages/engine/src/brains/select.ts"),
    ("sub-gateway", "service", "Model Gateway",
     "所有模型调用的唯一入口：调用前检查预算/计划/standing，调用后把 token、成本、延迟按 org_id + agent_id 记账；凭据按组织信封加密。",
     ["llm", "budget", "gateway"], "complex", "packages/engine/src/gateway.ts"),
    ("sub-tools", "service", "Tool Gateway 与工具目录",
     "每个 brain 的工具都由这里生成和裁决：scope、审批级别、run policy、SQL 只读、团队动作检查、审计、脱敏、并发与超时。",
     ["tools", "policy", "audit"], "complex", "packages/engine/src/tools/gateway.ts"),
    ("sub-approvals", "flow", "审批与敏感动作",
     "merge、deploy、rollback、连接器标记的敏感操作变成聊天里的审批卡，等负责人/管理员点；批准后只执行一次，参数即审批内容。",
     ["approval", "safety"], "complex", "packages/engine/src/approvals.ts"),
    ("sub-context", "pipeline", "上下文与记忆",
     "每轮从频道、线程、组织、Agent 指令、技能、记忆、handoff、文件、任务拼 prompt；记忆会学习、反思、整合，并经人审提案修改 Agent 指令。",
     ["context", "memory", "prompt"], "complex", "packages/engine/src/context.ts"),
    ("sub-router", "concept", "Router / Jev",
     "没人 @ 的消息先给路由器：代码选候选 Agent，再由小模型 Jev（或工作区 key、作者自己的计划、规则）决定 0–4 个回答者，并注明是谁选的。",
     ["router", "jev"], "moderate", "packages/engine/src/router.ts"),
    ("sub-routines", "pipeline", "例程与无人值守工作",
     "按 cron/事件触发的后台 run：独立房间、brief、权限表、预算/计划等待、hand_off 汇报；连上应用还会自动建议一条例程。",
     ["routines", "cron", "background"], "complex", "packages/engine/src/routines.ts"),
    ("sub-machines", "service", "连接计算机与 runner",
     "服务器与 runner 之间一条 JSON-over-WebSocket 协议（v106）：配对、心跳、任务、终端、桌面、浏览器、秘密、账户、计划用量。",
     ["machine", "runner", "protocol"], "complex", "packages/engine/src/machines.ts"),
    ("sub-browser", "concept", "Agent 浏览器",
     "browser_do 规划动作、逐条执行并回报变化；人可以在聊天里实时看、接管登录/验证码；截图、帧、指针位置通过流代理分发。",
     ["browser", "computer-use"], "complex", "packages/engine/src/browser/tools.ts"),
    ("sub-desktop", "concept", "Agent 桌面与终端",
     "每个 Agent 一个 XFCE 桌面（Xtigervnc + Unix socket）和 PTY 终端；桌面动作走无障碍树 + xdotool，画面走 RFB 流。",
     ["desktop", "vnc", "terminal"], "complex", "packages/engine/src/desktop/tools.ts"),
    ("sub-connectors", "service", "连接器：MCP 与 Composio",
     "组织接一次 MCP server，Agent 只拿被授予的 scope；Composio 覆盖 Google/Microsoft/Slack/Salesforce 等 SaaS，调用计量与回放。",
     ["mcp", "composio", "integrations"], "complex", "packages/engine/src/connectors/mcp.ts"),
    ("sub-git", "service", "Git 托管与 GitHub App",
     "GitHub/GitLab/Bitbucket/自建 git 一个引擎：仓库绑定、只读代理、PR、签名与 Co-Authored-By；人自己的账号决定提交身份。",
     ["git", "github", "pull-request"], "complex", "packages/engine/src/git/github-app.ts"),
    ("sub-live", "concept", "Live 文件：文档 / 画布 / 表格",
     "Drive 里的文档、画布、演示、表格是可协作的 live 对象：block 级编辑、Yjs 编码、版本、Export Word/PDF、Agent 用 read_/edit_ 工具操作。",
     ["drive", "document", "canvas"], "complex", "packages/engine/src/live/tools.ts"),
    ("sub-wiki", "concept", "Wiki",
     "带版本、[[链接]]、反向链接和图谱的页面；Agent 可读，只有人要求时才写；支持 Obsidian 导入。",
     ["wiki", "knowledge"], "moderate", "packages/engine/src/wiki.ts"),
    ("sub-artifacts", "service", "Drive 与 artifacts",
     "文件与文档的版本、存储（磁盘 / Postgres / S3）、上传下载、缩略图、导出；每个 live 文件有自己的会话频道。",
     ["storage", "files"], "complex", "packages/engine/src/artifacts.ts"),
    ("sub-tasks", "concept", "任务板与任务管理器",
     "自定义列的任务板；任务交给 Agent 后随 run 自动移动，显示当前步骤；管理员可看谁在做什么、停在哪。",
     ["tasks", "board"], "moderate", "packages/engine/src/task-manager.ts"),
    ("sub-notify", "service", "通知与推送",
     "一个收件箱汇总 mention、回复、审批、Agent 提问；Web Push（VAPID）、APNs、FCM、转发中继与 Live Activity。",
     ["notifications", "push"], "complex", "packages/engine/src/notifications.ts"),
    ("sub-search", "pipeline", "搜索",
     "Postgres 混合检索（tsvector + pgvector），embedding 可选；消息、Wiki、文件、任务统一 search_documents。",
     ["search", "embeddings"], "moderate", "packages/engine/src/search.ts"),
    ("sub-standing", "concept", "Standing、限额与安全边界",
     "workspace hold/suspended、Agent hold、账号封禁、计费 hold、成员/存储/平台 AI 限额，一处 predicate 统一执行。",
     ["safety", "limits", "standing"], "complex", "packages/engine/src/standing.ts"),
    ("sub-confidential", "concept", "机密线程",
     "连接器返回 _meta 标记后，线程被密封：只有该 run 和它选择的 provider 能读；人和其它 Agent 只看到 stub，60 天后清理。",
     ["confidential", "privacy"], "complex", "packages/engine/src/confidential.ts"),
    ("sub-operator", "service", "Operator API",
     "独立端口 + 三个 bearer token 的运维面：只看事实不看内容；只有 reveal 门能读内容且全程审计、限额。",
     ["operator", "admin"], "complex", "apps/server/src/operator/app.ts"),
    ("sub-missions", "pipeline", "Missions（代码任务）",
     "把 issue 变成隔离 worktree 里的编码任务：分支前缀、权限 profile、PR、进度与 MCP 桥接。",
     ["code", "worktree", "mission"], "complex", "packages/engine/src/missions.ts"),
    ("sub-right-hand", "concept", "Right Hand",
     "每个人自己的 AI 助手：看团队状态、代收代办、提设置建议；与普通 Agent 区分权限与提示词。",
     ["right-hand", "assistant"], "moderate", "packages/engine/src/right-hand.ts"),
]
for nid, ntype, name, summary, tags, cx, path in subs:
    node(nid, ntype, name, summary, tags, cx, path)
    edge("project", nid, "contains", "核心子系统", 0.7)

# ---------------------------------------------------------------- schemas
schemas = [
    ("schema-tenancy", "tenancy", "租户与身份：organizations, organization_members, org_roles, invitations, join requests, users, sessions"),
    ("schema-chat", "chat", "聊天：channels, channel_members, messages（分区）, message_parts, threads, reactions, dms, receipts"),
    ("schema-agents", "agents", "Agent：agents, agent_brains, agent_runs, agent_run_steps, approvals, consultations, agent_skills"),
    ("schema-work", "work", "工作：issues, issue_columns, tasks, routines, routine_runs, missions, artifacts, artifact_versions"),
    ("schema-context", "context", "上下文与记忆：context_items, context_usage, context_proposals, outcomes, thread_reflections, agent_quality_weeks"),
    ("schema-machines", "machines", "计算机：machines, machine_accounts, machine_provisioning, executors, runner 心跳与用量"),
    ("schema-live", "live", "Live：live_docs, live_doc_updates, live_assets, polls, block_states, dashboards, dashboard_widgets"),
    ("schema-connectors", "connectors", "连接器：connector_connections, connector_usage_days, composio_usage_days, mcp servers, git installs"),
    ("schema-ops", "operator", "运维：outbox, audit_log, instance_secrets, server_tasks, rate_limits, product_events, operator_events"),
    ("schema-storage", "storage", "存储：blobs, storage_configs, artifact_uploads, drive_folders, vault_items, secrets"),
]
for nid, tag, summary in schemas:
    node(nid, "schema", f"{tag} 表组", summary, ["database", tag], "moderate",
         "packages/db/src/schema/")
    edge("pkg-db", nid, "contains", "schema 模块", 0.6)
    edge(nid, "sub-executor", "read_from" if False else "related", "运行期读写", 0.3)

# ---------------------------------------------------------------- key files
files = [
    ("f-start", "apps/server/src/start.ts", "生产启动序列", "配置、迁移、适配器、模块、HTTP/WS、workers 与优雅停机的装配点。", "sub-boot", "complex"),
    ("f-app", "apps/server/src/app.ts", "Hono 应用与 832 个路由的挂载", "OpenAPI 注册、鉴权中间件、路由分组、静态站点与 SPA 回退。", "sub-http", "complex"),
    ("f-server-engine", "apps/server/src/engine.ts", "Engine 依赖装配", "把数据库、适配器、provider、工具源、brain 工厂、审批、机器 hub 装成一个 EngineDeps。", "sub-executor", "complex"),
    ("f-workers", "apps/server/src/workers.ts", "Job worker 注册", "outbox 的每种 job、并发与租约、sweep、deletion、telemetry。", "sub-workers", "complex"),
    ("f-ws", "apps/server/src/realtime/ws.ts", "WebSocket 订阅与事件分发", "按 org/channel/thread/user topic 订阅，处理 typing、presence、浏览器帧。", "sub-realtime", "complex"),
    ("f-auth", "apps/server/src/auth.ts", "Better Auth 集成", "会话、OAuth、多账号、桌面/手机 handoff、删除证明。", "sub-auth", "complex"),
    ("f-runner-daemon", "apps/server/runner/daemon.ts", "Runner 守护进程", "在用户机器上连接服务器，报告能力，执行任务/终端/桌面/浏览器/账户操作。", "sub-machines", "complex"),
    ("f-machine-protocol", "packages/adapters/src/machine-protocol.ts", "机器协议 v106", "服务器与 runner 的 JSON 帧契约；每个协议版本对应一个能力。", "sub-machines", "complex"),
    ("f-executor", "packages/engine/src/executor.ts", "executeRun：8,674 行运行状态机", "claim、上下文、brain 回合、工具循环、暂停/等待/审批、收尾与 profile。", "sub-executor", "complex"),
    ("f-dispatch", "packages/engine/src/dispatch.ts", "createAgentRuns 与派发规则", "mention/DM/lead/例程/hop 限制；决定谁进 run、谁排队、谁被丢弃。", "sub-dispatch", "complex"),
    ("f-messages", "packages/engine/src/messages.ts", "insertMessageWithRuns", "一条 SQL 同时写消息、parts、mention 与 run，保证消息不丢。", "sub-dispatch", "complex"),
    ("f-context", "packages/engine/src/context.ts", "上下文装配", "频道/线程/组织/Agent/记忆/技能/handoff/文件/任务 → system blocks 与 messages。", "sub-context", "complex"),
    ("f-gateway", "packages/engine/src/gateway.ts", "createModelGateway", "预算预检、凭据解密、provider 调用、usage 记账、阈值通知。", "sub-gateway", "complex"),
    ("f-tool-gateway", "packages/engine/src/tools/gateway.ts", "createToolGateway", "工具可见性、scope、审批、run policy、审计、脱敏与输出裁剪。", "sub-tools", "complex"),
    ("f-approvals", "packages/engine/src/approvals.ts", "审批生命周期", "建卡、通知、决定、一次性执行、超时与替代。", "sub-approvals", "complex"),
    ("f-brains", "packages/engine/src/brains/select.ts", "Brain 选择与可用性", "按 Agent 设置、计划、机器能力、CLI 版本、账号状态选 brain。", "sub-brains", "complex"),
    ("f-runs", "packages/engine/src/runs.ts", "Run 状态机", "状态、转移、stuck/预算/计划等停止原因、receipt 与可见状态。", "sub-executor", "complex"),
    ("f-orgs", "packages/engine/src/organizations.ts", "组织、成员、邀请", "创建、加入、角色、邀请链接、删除与恢复。", "sub-auth", "complex"),
    ("f-permissions", "packages/engine/src/permissions.ts", "权限 key 与区域", "PERMISSION_AREAS、maySql、角色到 key 的映射。", "sub-auth", "moderate"),
    ("f-audience", "packages/engine/src/audience.ts", "Agent 可达性", "谁能和哪个 Agent 说话、谁能管理/编辑它；SQL 与内存两套实现。", "sub-auth", "complex"),
    ("f-machines", "packages/engine/src/machines.ts", "计算机注册与授权", "配对、所有权、system mode、drivesComputer、状态。", "sub-machines", "complex"),
    ("f-outbox", "packages/engine/src/outbox.ts", "Outbox 队列", "enqueue、去重、重试、延迟、优先级、失败记录。", "sub-workers", "complex"),
    ("f-jobs", "packages/engine/src/jobs.ts", "Job handlers", "agent_run、push、email、routine、deletion、telemetry 等所有后台工作的处理表。", "sub-workers", "complex"),
    ("f-routines", "packages/engine/src/routines.ts", "例程", "cron/事件触发、brief、房间、预算等待、结束台账。", "sub-routines", "complex"),
    ("f-consultations", "packages/engine/src/consultations.ts", "Agent 互相咨询", "ask_agent/tell_agent、note、handoff、过期与回传。", "sub-context", "complex"),
    ("f-standing", "packages/engine/src/standing.ts", "Standing 拒绝", "hold/suspended/计费/账号封禁的统一判定。", "sub-standing", "complex"),
    ("f-confidential", "packages/engine/src/confidential.ts", "机密线程", "标记、密封、stub、谁能读、60 天清理。", "sub-confidential", "complex"),
    ("f-schema-index", "packages/db/src/schema/index.ts", "Schema 总入口", "40 个 schema 模块导出，204 张表。", "pkg-db", "moderate"),
    ("f-schema-chat", "packages/db/src/schema/chat.ts", "聊天表", "channels/messages/parts/threads/reactions/receipts。", "schema-chat", "complex"),
    ("f-schema-agents", "packages/db/src/schema/agents.ts", "Agent 表", "agents/brains/runs/steps/approvals/consultations。", "schema-agents", "complex"),
    ("f-schema-work", "packages/db/src/schema/work.ts", "工作表", "issues/tasks/routines/missions/artifacts。", "schema-work", "complex"),
    ("f-adapter-index", "packages/adapters/src/index.ts", "适配器出口", "所有可选外部能力的工厂与接口。", "pkg-adapters", "complex"),
    ("f-catalog", "packages/providers/src/catalog.ts", "模型目录", "10 个 provider、模型价格、上下文窗口、能力标记。", "pkg-providers", "moderate"),
    ("f-client-api", "packages/client/src/api/client.ts", "类型化 API client", "三端共享的请求、错误、重试、实时连接与 query key。", "pkg-client", "complex"),
    ("f-web-main", "apps/web/src/main.tsx", "Web 启动", "Router、i18n、Query、错误边界、桌面/手机桥接、版本检查。", "app-web", "complex"),
    ("f-desktop-main", "apps/desktop/src-tauri/src/main.rs", "Tauri 主进程", "窗口、托盘、深链、服务器发现、本机 runner、更新。", "app-desktop", "moderate"),
    ("f-mobile-layout", "apps/mobile/app/_layout.tsx", "Expo 根布局", "导航、Provider、推送、Live Activity、双栏。", "app-mobile", "moderate"),
]
for nid, path, name, summary, parent, cx in files:
    exists = os.path.exists(os.path.join(ROOT, path))
    node(nid, "file", name, summary + ("" if exists else "（路径未找到，需核对）"),
         ["source"], cx, path)
    edge(parent, nid, "contains", "实现文件", 0.6)

# real import edges among key files
import_map = json.load(open(os.path.join(UA, "intermediate/import-map.json")))["importMap"]
path_to_id = {n["filePath"]: n["id"] for n in nodes if n.get("filePath")}
for f in [n["filePath"] for n in nodes if n["type"] == "file"]:
    for t in import_map.get(f, []):
        if t in path_to_id:
            edge(path_to_id[f], path_to_id[t], "imports", "tree-sitter 解析", 0.7)

# ---------------------------------------------------------------- endpoints
endpoints = [
    ("ep-app", "/api/app/*", "私有 Web App API：cookie session + CSRF，80+ 路由分组（chat、agents、approvals、drive、wiki、routines…）", "sub-http"),
    ("ep-ws", "/api/ws", "实时 WebSocket，按 org/channel/thread/user 订阅", "sub-realtime"),
    ("ep-auth", "/api/auth/*", "Better Auth：登录、OAuth、设备 handoff", "sub-auth"),
    ("ep-machines", "/api/machines/connect", "Runner 的机器 socket（协议 v106）", "sub-machines"),
    ("ep-operator", "/api/operator/v1", "独立端口的运维 API，bearer token，事实只读 + 受控 reveal", "sub-operator"),
    ("ep-integration", "/api/v1/*", "给集成应用的公开 API（agi_ bearer）", "sub-connectors"),
    ("ep-hooks", "/api/hooks/{token}", "例程 webhook 入口", "sub-routines"),
    ("ep-openapi", "/api/openapi.json", "OpenAPI 快照，测试比对", "sub-http"),
]
for nid, path, summary, parent in endpoints:
    node(nid, "endpoint", path, summary, ["api"], "moderate")
    edge(parent, nid, "routes", "暴露接口", 0.6)
    edge("app-server", nid, "serves", "服务端提供", 0.4)

# ---------------------------------------------------------------- cross edges
cross = [
    ("sub-realtime", "sub-dispatch", "publishes", "message.created 触发派发", 0.6),
    ("sub-dispatch", "sub-executor", "triggers", "enqueue agent_run.execute", 0.8),
    ("sub-executor", "sub-context", "depends_on", "每轮装配上下文", 0.8),
    ("sub-executor", "sub-brains", "depends_on", "选谁思考", 0.8),
    ("sub-executor", "sub-gateway", "depends_on", "模型调用与记账", 0.9),
    ("sub-executor", "sub-tools", "depends_on", "工具循环", 0.9),
    ("sub-tools", "sub-approvals", "triggers", "敏感动作转审批", 0.8),
    ("sub-tools", "sub-connectors", "depends_on", "MCP / Composio 工具", 0.6),
    ("sub-tools", "sub-machines", "depends_on", "计算机上的命令与文件", 0.6),
    ("sub-brains", "sub-machines", "depends_on", "CLI brain 跑在 runner 上", 0.7),
    ("sub-machines", "sub-browser", "serves", "浏览器能力", 0.6),
    ("sub-machines", "sub-desktop", "serves", "桌面与终端", 0.6),
    ("sub-routines", "sub-executor", "triggers", "后台 run", 0.7),
    ("sub-router", "sub-dispatch", "validates", "决定回答者", 0.6),
    ("sub-context", "schema-context", "reads_from", "上下文与记忆表", 0.5),
    ("sub-executor", "schema-agents", "writes_to", "run 与 step", 0.7),
    ("sub-dispatch", "schema-chat", "writes_to", "消息与 run 同事务", 0.7),
    ("sub-gateway", "pkg-providers", "depends_on", "provider 适配", 0.8),
    ("sub-search", "pkg-adapters", "depends_on", "Postgres 混合检索", 0.5),
    ("sub-notify", "pkg-adapters", "depends_on", "推送/邮件适配器", 0.5),
    ("sub-live", "pkg-live", "depends_on", "文档/画布模型", 0.7),
    ("sub-standing", "sub-gateway", "validates", "调用前拒绝", 0.6),
    ("sub-standing", "sub-executor", "validates", "run 前拒绝", 0.6),
    ("sub-confidential", "sub-tools", "validates", "工具锁", 0.5),
    ("sub-operator", "schema-ops", "reads_from", "事实表", 0.5),
    ("app-web", "ep-app", "depends_on", "调用 App API", 0.7),
    ("app-mobile", "ep-app", "depends_on", "调用 App API", 0.7),
    ("app-desktop", "app-web", "serves", "主窗口加载站点", 0.8),
    ("app-server", "app-web", "serves", "托管构建后的 SPA", 0.7),
    ("pkg-ui", "app-web", "serves", "组件库", 0.6),
    ("pkg-ui", "app-desktop", "serves", "组件库", 0.5),
    ("pkg-i18n", "app-web", "serves", "14 种语言文案", 0.4),
    ("pkg-client", "app-web", "serves", "API/query 层", 0.7),
    ("pkg-client", "app-mobile", "serves", "API/query 层", 0.7),
    ("sub-missions", "sub-git", "depends_on", "分支与 PR", 0.6),
    ("sub-right-hand", "sub-context", "depends_on", "团队状态注入", 0.4),
]
for s, t, ty, d, w in cross:
    edge(s, t, ty, d, w)

# ---------------------------------------------------------------- layers
layers = [
    {"id": "layer-client", "name": "客户端", "description": "人看到的四个面：Web、桌面、手机、以及它们共享的组件与 API 层。",
     "nodeIds": ["app-web", "app-desktop", "app-mobile", "pkg-ui", "pkg-client", "pkg-tokens", "pkg-i18n"]},
    {"id": "layer-edge", "name": "接入层", "description": "HTTP/OpenAPI、WebSocket、认证、机器 socket 与 webhook。",
     "nodeIds": ["sub-http", "sub-realtime", "sub-auth", "sub-boot", "ep-app", "ep-ws", "ep-auth", "ep-machines", "ep-hooks", "ep-integration", "ep-openapi"]},
    {"id": "layer-engine", "name": "Agent 引擎", "description": "一条消息如何变成一次 run：派发、上下文、brain、工具、审批、收尾。",
     "nodeIds": ["sub-dispatch", "sub-executor", "sub-context", "sub-brains", "sub-tools", "sub-approvals", "sub-router", "sub-routines", "sub-right-hand", "sub-consultations" if "sub-consultations" in seen else "sub-context"]},
    {"id": "layer-capability", "name": "能力层", "description": "Agent 能触及的外部世界：模型、连接器、计算机、浏览器、桌面、Git。",
     "nodeIds": ["sub-gateway", "sub-connectors", "sub-machines", "sub-browser", "sub-desktop", "sub-git", "sub-missions", "pkg-providers", "pkg-adapters"]},
    {"id": "layer-content", "name": "内容与协作", "description": "聊天之外的工作对象：Live 文档/画布、Drive、Wiki、任务、通知、搜索。",
     "nodeIds": ["sub-live", "sub-wiki", "sub-artifacts", "sub-tasks", "sub-notify", "sub-search", "pkg-live"]},
    {"id": "layer-data", "name": "数据层", "description": "Postgres 是唯一必需依赖：204 张表、outbox 队列、分区消息、pgvector 检索。",
     "nodeIds": ["pkg-db"] + [n for n in seen if n.startswith("schema-")]},
    {"id": "layer-ops", "name": "安全与运维", "description": "多租户边界、standing、审批、机密线程、operator API、部署与 CI。",
     "nodeIds": ["sub-standing", "sub-confidential", "sub-operator", "sub-workers", "pkg-modules", "pkg-config", "pkg-setup", "ep-operator", "pkg-analytics"]},
]
for l in layers:
    l["nodeIds"] = [n for n in l["nodeIds"] if n in seen]
    for n in l["nodeIds"]:
        pass

# ---------------------------------------------------------------- tour
tour = [
    {"order": 1, "title": "先看产品：人和 Agent 同处一个工作区", "description": "从 README 与四端开始：频道、DM、Agent 成员、审批卡、Agent 电脑。理解这不是“聊天 + 机器人”，而是把 Agent 当同事的工作台。", "nodeIds": ["project", "app-web", "app-mobile", "app-desktop"]},
    {"order": 2, "title": "一条消息的落地：一个事务里写消息并决定谁被唤醒", "description": "insertMessageWithRuns 是热路径：消息、parts、mention、run 一次写入；随后 dispatch 按 mention/DM/lead/hop 规则创建 run，outbox 异步执行。", "nodeIds": ["f-messages", "sub-dispatch", "f-dispatch", "sub-workers", "f-outbox"]},
    {"order": 3, "title": "一次 run 的心跳：8,674 行状态机", "description": "executeRun 先 claim，再装配 context，选 brain，进入模型/工具循环；每步写 step 与 transcript，遇到预算、计划、审批、机器忙就停在可恢复的等待态。", "nodeIds": ["f-executor", "f-context", "f-brains", "f-runs"]},
    {"order": 4, "title": "模型与工具的两道闸门", "description": "Model Gateway 在调用前检查预算与 standing，调用后记账；Tool Gateway 决定工具可见性、scope、审批与审计。任何敏感动作都必须经过人。", "nodeIds": ["f-gateway", "f-tool-gateway", "f-approvals", "sub-standing"]},
    {"order": 5, "title": "Agent 的手脚：计算机、浏览器、桌面与 Git", "description": "runner 在用户机器上执行命令、开浏览器、给每个 Agent 一个桌面和终端；服务器只发协议帧，不直接碰用户系统。", "nodeIds": ["sub-machines", "f-machine-protocol", "f-runner-daemon", "sub-browser", "sub-desktop", "sub-git"]},
    {"order": 6, "title": "数据与边界：204 张表、org_id 与 246 篇 ADR", "description": "最后看约束：每个租户表都有 org_id，迁移不可变，模型调用只走 gateway，公开仓库不得引用私有模块；这些不是文档口号，而是 CI 检查。", "nodeIds": ["pkg-db", "f-schema-index", "sub-auth", "pkg-modules", "pkg-config"]},
]

commit = subprocess.run(["git", "-C", ROOT, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
graph = {
    "version": "1.0.0",
    "kind": "codebase",
    "project": {
        "name": "agentes-chat",
        "languages": ["TypeScript", "Rust", "SQL", "CSS"],
        "frameworks": ["Bun", "Hono", "Drizzle", "React", "Vite", "TanStack", "Expo", "Tauri", "Better Auth"],
        "description": "开源、可自托管的 Slack 替代品：人和 AI Agent 在同一个工作区里协作。",
        "analyzedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "gitCommitHash": commit,
    },
    "nodes": nodes,
    "edges": edges,
    "layers": layers,
    "tour": tour,
}
out = os.path.join(UA, "knowledge-graph.json")
json.dump(graph, open(out, "w"), ensure_ascii=False, indent=1)
meta = {"lastAnalyzedAt": graph["project"]["analyzedAt"], "gitCommitHash": commit,
        "version": "2.9.8", "analyzedFiles": 4185}
json.dump(meta, open(os.path.join(UA, "meta.json"), "w"), ensure_ascii=False, indent=1)
json.dump({"autoUpdate": False, "outputLanguage": "zh"}, open(os.path.join(UA, "config.json"), "w"), ensure_ascii=False, indent=1)
print(f"nodes={len(nodes)} edges={len(edges)} layers={len(layers)} tour={len(tour)}")
print("wrote", out, os.path.getsize(out), "bytes")
