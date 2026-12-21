# Tachikoma 工程协作与 Git 提交规范 (AGENTS.md)

本文件为所有参与 Tachikoma 仓库开发的工程师与 AI 编程助手（Codex / Gemini CLI / Claude Code / Cursor / Antigravity）必须严格遵守的项目准则。

## 1. 强制 Git 版本管理与原子化提交

1. **每次代码改动必须提交 Commit**：
   - 任何功能新增、Bug 修复、交互调整、重构或配置变更，在完成构建与测试验证后**必须立即创建 Git Commit**，严禁将已生效的改动长期停留在未提交的工作区状态。
   - 一个逻辑目标对应一个原子化 Commit；不相关的改动应拆分为独立 Commit。
2. **严禁污染源码仓库**：
   - 运行时数据目录（`data/`）、编译中间目录（`dist/`）、依赖目录（`node_modules/`）以及真实密钥（`.env`、Token）严禁进入 Git 版本库（`skills/tachikoma/bin/tachikoma-responder.mjs` 作为 GitHub 全局 Skill 独立分发产物保留在版本库中，构建后须保持同步）。
   - 在线演示与本地常驻服务统一使用隔离目录 `~/.local/share/tachikoma-demo/`（通过 `scripts/deploy-demo.sh` 同步），提交前必须确认 `git status --short` 干净无残留。

## 2. 严格的 Commit Message 说明规范

所有 Commit Message 必须包含**结构化标题 + 详细正文说明**，禁止出现 `fix bug`、`update ui`、`wip` 等敷衍或无上下文的提交信息。

### 格式模板

```text
<type>(<scope>): <一句话简明扼要说明本次变更做了什么>

Why:
- 说明本次改动解决的痛点、用户需求背景或根因分析。

What:
- 按模块或文件列出具体技术改动点（关键接口、状态逻辑、UI 交互或安全边界）。

Verification:
- 列出实际执行并通过的构建、自动化测试及环境校验结果（例如 `npm run build` 零警告、`npm test` X/X 通过）。
```

### 允许的 `<type>` 与 `<scope>`
- **`type`**：`feat`（新功能）、`fix`（缺陷修复）、`refactor`（重构）、`security`（安全加固）、`perf`（性能优化）、`test`（测试补充）、`docs`（文档/规范）、`chore`（构建/工程配置）。
- **`scope`**：`web`（前端控制台）、`server`（Hub 服务端/API/MCP）、`responder`（本地沙箱节点/CLI）、`shared`（公共 Schema/协议）、`skill`（全局 Skill 脚本）、`repo`（仓库与工程化）。

## 3. 前端与安全红线

- **UI 组件规范**：除 `apps/web/src/components/dawn/primitives.tsx` 外，业务页面禁止直接使用原生 `<input>`、`<select>`、`<textarea>`；禁止嵌套 `DawnCard`；禁止用 Emoji 替代图标；所有随数据增长的列表与长文档区域必须具备受控高度的独立滚动或分页机制。
- **安全与零污染红线**：目标项目接入脚本只允许写入 `$(git rev-parse --git-common-dir)/info/exclude`，绝不允许修改目标业务仓库的 `.gitignore`，绝不允许将明文 Bearer Token 写入项目内配置文件。
