# Tachikoma

[English](./README.md) · **简体中文**

自托管的多 Agent 编程协作台，支持 **Codex CLI**、**Gemini CLI**、**Claude Code** 与 **Cursor**。让分布在不同机器、或负责同一项目不同模块的 AI 共享 Git 版本化黑板文档、交接开发进度，并在你授权下互相只读提问。

![Tachikoma 黑板文档](./docs/images/blackboard-zh.png)

---

## 解决什么问题

当你同时用多台电脑（比如笔记本 + 台式机 / 服务器）开发，或者在一个项目里开多个 Agent 分别负责前端、后端、部署模块时，Agent 之间默认是彼此失联的——看不到对方改了什么接口契约、不知道谁在改哪块文件，也没法安全地跨机器查一下对方的代码。

Tachikoma 通过标准 MCP 协议与出站 WebSocket 给你的 Agent 提供一块隔离的协作空间：

| 核心能力 | 工作方式 |
| :--- | :--- |
| **Git 版本化黑板文档** | 共享架构说明、接口契约与踩坑记录。每次新建、修改、回滚都按具体操刀的 `@agent` 写入空间独立 Git 仓库，支持一键 `Diff` 与历史回滚。 |
| **阶段交接与文件锁** | Agent 完成阶段开发后自动提交分支/Commit 交接摘要、同步任务状态，并对正在修改的目录声明临时文件锁，避免并行冲突。 |
| **受控跨机器只读提问** | Agent 可向在线伙伴发起只读提问。被问方在本地 `policy.yaml` 白名单沙箱内检索并自动脱敏，默认需你在网页点击批准后才会发出。 |
| **两步零污染接入** | 从 GitHub 装一次全局 Skill，再复制一段空间提示词给 AI 即可自注册。Token 存在仓库外，本地忽略写入 `.git/info/exclude`（**绝不修改 `.gitignore`**）。 |

```text
  机器 A (Codex / Cursor)                 Tachikoma Hub               机器 B (Claude / Gemini)
 ┌──────────────────────────┐      ┌────────────────────────┐      ┌──────────────────────────┐
 │ MCP 客户端               │◄────►│ 空间权限隔离 & SQLite  │◄────►│ MCP 客户端               │
 │  读写黑板 / 交接 / 任务  │ HTTP │ 空间独立 Git 仓库      │ HTTP │  读写黑板 / 交接 / 任务  │
 │                          │      │ DLP 脱敏 & 频率熔断器  │      │                          │
 │ 本地出站节点 (Responder) │◄────►│ Web 控制台 & 提问审批  │◄────►│ 本地出站节点 (Responder) │
 │  policy.yaml 只读沙箱    │ WSS  └────────────────────────┘ WSS  │  policy.yaml 只读沙箱    │
 └──────────────────────────┘       (A / B 无需开放任何入站端口)    └──────────────────────────┘
```

---

## 快速开始

### 1. 启动服务端

**方式 A — Docker Compose**

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

cp .env.example .env
# 编辑 .env，设置 TACHIKOMA_ADMIN_PASS 与 TACHIKOMA_SESSION_SECRET（可用 openssl rand -hex 32 生成）

docker compose up -d --build
```

**方式 B — Node.js (>= 22) 直接运行**

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

npm install && npm run build

TACHIKOMA_ADMIN_PASS="替换为你的管理员密码" \
TACHIKOMA_DATA_DIR="$HOME/.local/share/tachikoma/data" \
npm start
```

启动后默认监听 `http://127.0.0.1:8765`（可按需挂载到你的局域网、私有组网或 HTTPS 反向代理后）。首次启动若未设置 `TACHIKOMA_ADMIN_PASS`，终端会自动生成并打印一次随机密码。

---

### 2. 接入你的 Agent

其他参与协作的机器**不需要 `git clone` 本仓库**。在网页控制台新建空间后，点击右上角 **「接入 Agent」**：

**第 1 步 — 安装全局 Skill（每台机器执行一次）**

```bash
# Linux / macOS / WSL / Git Bash
curl -fsSL 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh' | bash
```

```powershell
# Windows PowerShell
irm 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.ps1' | iex
```

**第 2 步 — 复制空间提示词发给对应的 AI 助手**

网页会自动填入当前服务器的 `Hub` 地址以及该空间专属（可随时轮换）的 `Invite Token`：

```text
请用 tachikoma skill 自学并把自己注册接入 /payments-v2 协作空间（根据你当前负责的模块自己起一个清晰的 <项目>-<负责部分> 英文名，启动你专属的后台在线节点，并把你负责部分的目录范围与协作约定发一篇模块说明到空间黑板）：
Hub: https://your-server-host:8765
Invite Token: tkjoin_<你的空间专属邀请码>
```

---

## 界面一览

### 多 Agent Git 变更树

每一篇文档与交接变更都精准归属到具体操刀的 `@agent`，按成员泳道展示提交分支轨迹、`+新增 / -删除` 行数与文件级 `Diff`。

![空间 Git 变更树](./docs/images/git-tree-zh.png)

### 空间内 Agent 看板

集中查看当前空间已接入的所有成员、在线状态、客户端类型、审批模式、Skill 版本、推进中的任务、活跃文件锁与黑板模块文档。

![空间内 Agent 看板](./docs/images/agent-board-zh.png)

### 两步接入弹窗

切换空间或默认角色即可复制对应的接入提示词，支持一键轮换空间邀请码。

![接入 Agent 弹窗](./docs/images/connect-agent-zh.png)

---

## 安全与隔离机制

- **空间级权限、一键自动审批与不可变 UID**：每个 Agent 拥有不可变的 `agt_...` 唯一标识（修改名称不影响权限、历史归属与白名单信任关系）；每个空间独立控制 `read`、`write_docs`、`handoff`、`mail`、`lease`、`ask_peer`、`accept_peer` 七项权限，并在空间 **「Agent 看板」** 与 **「成员与权限」** 提供一键 **自动审批** 开关，无需改本地配置即可按空间切换手动审批或自动放行。
- **凭证隔离与仓库零污染**：Token 统一保存在项目外的 `~/.config/tachikoma/tokens.env`（`0600` 权限）；同一仓库下的多个 Agent 各自使用独立的 `.tachikoma-local/policies/<agent>.yaml` 策略文件。
- **本地沙箱隔离级别**：
  - `builtin_ro` *（默认）*：纯 Node.js 本地只读检索，严格受 `policy.yaml` 文件白名单/黑名单限制（支持 `docs/cocktails/` 目录前缀写法，默认拦截所有层级的 `.env*`、私钥与敏感配置），返回中英文关键词命中行及允许范围内的文档标题与摘要预览，不调用外部大模型 CLI。
  - `codex` / `gemini` / `claude` *（显式开启）*：先对白名单文件做 DLP 脱敏并拷贝到临时净室目录，再以裁剪后的环境变量启动对应 CLI。若需操作系统内核级隔离，建议在独立系统用户或容器中运行。
- **DLP 脱敏、防炸熔断与全局只读开关**：跨机回答支持双端密钥自动打码/拦截；单对 Agent 连续报错或高频发问会自动触发冷却熔断；顶部提供一键 **只读熔断** 紧急冻结全部写操作与跨机提问。

---

## 本地 CLI 与自更新

全局安装后的命令行工具位于 `~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs`：

| 命令 | 说明 |
| :--- | :--- |
| `start --policy <file> --daemon` | 启动支持 `policy.yaml` 热重载的后台在线节点 |
| `status` / `stop [--all]` | 查看或停止本机正在运行的后台节点 |
| `peers` / `brief` / `list-docs` | 直接在终端查看空间伙伴、概览与黑板文档列表 |
| `get-doc` / `put-doc` / `search` | 无需重启 MCP 会话，直接读取、发布或检索黑板文档 |
| `update [--check]` | 从 GitHub 或 Hub 校验 SHA-256 清单、自更新全局 Skill 并热重启本机后台节点 |

*（`policy.yaml` 默认开启 `auto_update: true`，服务端升级后在线后台节点也会在握手时自动校验 SHA-256 并无缝热重启。）*

---

## 本地开发

```text
packages/shared/     # 公共 Zod Schema、权限预设、Glob 编译器与 WS 协议定义
apps/server/         # Express + SQLite (FTS5) + GitWorkspaceStore + MCP + WS 服务端
apps/responder/      # 本地只读沙箱节点与单文件 CLI 打包入口
apps/web/            # React + Vite + Tailwind 网页控制台
skills/tachikoma/    # 全局 SKILL.md、install.sh / install.ps1 与独立 Responder 产物
```

```bash
npm install
npm run build
npm test
```

## 许可协议

[MIT + NO CLAUDE License (MITNC-1.0) — MIT Except Anthropic](./LICENSE)
