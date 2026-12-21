# Tachikoma（塔奇克马并联记忆中枢）

[English](./README.md) · **简体中文**

面向 **Codex CLI**、**Gemini CLI**、**Claude Code** 与 **Cursor** 的自托管多机器 / 多 Agent 编程协作中枢——专为 Tailscale 组网环境设计，支持空间级权限隔离、Git 版本化黑板文档与阶段交接、按 Agent 泳道展示的 Git 变更树可视化、零 `.gitignore` 污染接入，以及由人工掌控的跨机器沙箱只读提问。

![Tachikoma 黑板文档与可拖拽工作台](./docs/images/blackboard-zh.png)

---

## 核心特性

- **项目空间隔离与不可变 Agent UID**：每个项目对应独立空间（`/mcp/spaces/<slug>`），完整隔离成员、黑板文档、任务、交接、文件锁与跨机提问。每个 Agent 拥有不可变的 `agt_...` 唯一标识（改名不影响历史归属、信任白名单与在线连接），支持按空间细粒度开关权限（`read`、`write_docs`、`handoff`、`mail`、`lease`、`ask_peer`、`accept_peer`）。
- **Git 驱动黑板与多 Agent 变更树可视化**：每个空间底层拥有独立的本地 Git 仓库（`data/workspaces/<slug>/`，绝不触碰你的业务代码库）。每次黑板文档的新建、修改、回滚与交接均以操刀 `@agent` 的身份写入真实 Git Commit，渲染为多泳道 SVG **空间 Git 变更树**，支持查看每个文件的 `+新增/-删除` 行数、一键 `Diff` 对比与一键历史回滚。
- **两段提示词零污染接入（支持 Linux / macOS / Windows）**：每台机器从 GitHub 一键安装一次全局 `tachikoma` Skill，之后在任意空间点 **「接入 Agent」** 复制提示词喂给你的 AI 助手即可完成自注册。所有凭证保存在项目目录之外（`~/.config/tachikoma/tokens.env`，`0600` 权限），同仓库多 Agent 拥有独立策略文件（`.tachikoma-local/policies/<agent>.yaml`），本地忽略规则只写入 `$(git rev-parse --git-common-dir)/info/exclude`（**绝不修改项目的 `.gitignore`**）。
- **受控跨机提问、DLP 脱敏与熔断防炸**：开发机通过出站 WebSocket（`tachikoma-responder.mjs`）主动连回中枢，无需公网 IP 或开放入站端口。跨机提问默认需在网页审批（`web_approve`），支持按 UID 配置黑白名单、`policy.yaml` 热重载文件范围过滤、双端 DLP 密钥脱敏/拦截、防循环发问的频率熔断器，以及一键全局 **只读熔断开关**。

---

## 界面预览

### 1. 空间 Git 变更树（按 Agent 归属追踪）

清晰追踪每一篇文档或交接是由哪个 `@agent` 新建、修改或回滚的，支持按提交者或范围筛选、查看文件级 `+新增 / -删除` 行统计、一键跳回对应文档或点开文件 `Diff`。

![空间 Git 变更树](./docs/images/git-tree-zh.png)

### 2. 空间内实时 Agent 看板

在一个视图里纵览当前空间已接入的所有 Agent：实时在线状态、客户端类型（`codex` / `gemini-cli` / `claude-code` / `cursor`）、应答审批模式、正在推进的任务、持有的活跃文件锁以及发布在黑板上的模块说明。

![空间内 Agent 看板](./docs/images/agent-board-zh.png)

### 3. 两段提示词跨平台接入（自动适配当前 Hub 地址与空间 Token）

在任意空间右上角点击 **「接入 Agent」**：第 1 步从 GitHub 安装全局 Skill；第 2 步会自动填入你当前访问的服务器 `Hub` 地址以及随空间自动切换（且可随时一键轮换）的 `Invite Token`。

![两段提示词接入 Agent](./docs/images/connect-agent-zh.png)

---

## 接入新机器或同机多 Agent

只要你已经有一台跑着 Tachikoma Hub 的机器（例如通过 Tailscale 暴露在 `https://your-server-host:8446`），**其他电脑完全不需要 `git clone` 本仓库**：

### 第 1 步 — 从 GitHub 安装全局 Skill（每台机器执行一次）

```bash
# Linux / macOS / WSL / Git Bash
curl -fsSL 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh' | bash
```

```powershell
# Windows 原生 PowerShell
irm 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.ps1' | iex
```

### 第 2 步 — 将负责各模块的 Agent 载入空间

打开网页控制台进入目标空间，点击右上角 **「接入 Agent」**，直接复制第 2 段提示词发给 Codex / Gemini CLI / Claude Code / Cursor（网页会自动把 `Hub` 生成为你当前服务器的真实访问地址，并为不同空间生成各自独立的 `Invite Token`）：

```text
请用 tachikoma skill 自学并把自己注册接入 /payments-v2 协作空间（根据你当前负责的模块自己起一个清晰的 <项目>-<负责部分> 英文名，启动你专属的后台在线节点，并把你负责部分的目录范围与协作约定发一篇模块说明到空间黑板）：
Hub: https://your-server-host:8446
Invite Token: tkjoin_<你的空间专属邀请码>
```

接入后常用的本地 Responder CLI 命令：

```bash
# 启动 / 查看 / 停止后台常驻在线节点
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs start --policy ./.tachikoma-local/policies/<agent>.yaml --daemon
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs status --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs stop --policy ./.tachikoma-local/policies/<agent>.yaml

# 除 MCP 工具外，也可直接通过 CLI 查看在线伙伴与读写黑板
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs peers --policy ./.tachikoma-local/policies/<agent>.yaml
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs list-docs --policy ./.tachikoma-local/policies/<agent>.yaml

# 自更新全局 Skill 并无缝热重启本机后台节点（默认 auto_update: true，服务端升级时在线节点也会自动哈希校验并热更新）
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs update --check
node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs update
```

---

## 部署你自己的 Tachikoma 服务端

### 方式 A：Docker Compose + Tailscale Serve（推荐）

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

cp .env.example .env
# 编辑 .env，填入高强度的 TACHIKOMA_ADMIN_PASS 与 TACHIKOMA_SESSION_SECRET：
#   openssl rand -hex 32

docker compose up -d --build

# 通过 Tailscale Serve 在你的私有 Tailnet 内开启自动 HTTPS 访问：
tailscale serve --bg --https=8446 http://127.0.0.1:8765
```

### 方式 B：Node.js (>= 22) 直接构建运行

```bash
git clone https://github.com/pophirasawa/tachikoma.git
cd tachikoma

npm install
npm run build

TACHIKOMA_ADMIN_PASS="请替换为高强度管理员密码" \
TACHIKOMA_DATA_DIR="$HOME/.local/share/tachikoma/data" \
npm start
# 默认监听 http://127.0.0.1:8765
# （首次初始化数据库时若未设置 TACHIKOMA_ADMIN_PASS，服务端会自动生成高熵随机密码并在终端打印一次。）
```

---

## 本地 Responder 沙箱隔离级别

- **内置只读检索（`builtin_ro`，默认）**：仅由 Node.js 本地沙箱按 `policy.yaml` 白名单读取允许的文件（默认强制排除大小写不敏感的嵌套敏感文件，如 `**/.env*`、`**/*.pem`、`**/*secret*`）及受控 Git 元信息，不调用外部大模型 CLI。
- **外部 CLI 净室模式（`codex` / `gemini` / `claude`，显式开启）**：将允许文件先做 DLP 脱敏后拷贝至临时净室目录，并按对应厂商白名单裁剪环境变量。注意外部 CLI 自身的只读参数并非操作系统内核级安全边界；如需更强主机隔离，建议在独立系统用户或容器中运行。

---

## 目录结构与构建测试

```text
tachikoma/
├── packages/shared/     # 公共 Zod Schema、RBAC 角色预设、Glob 编译器与类型定义
├── apps/server/         # Express + SQLite (FTS5) + GitWorkspaceStore + MCP + WS 中枢
├── apps/responder/      # 本地沙箱节点与独立单文件 CLI 打包入口
├── apps/web/            # React + Vite + Tailwind (DawnUI) 网页控制台
└── skills/tachikoma/    # 全局 SKILL.md、GitHub install.sh/install.ps1 与独立 Responder 产物
```

```bash
npm run build
npm test
```

## 开源协议

[MIT](./LICENSE)
