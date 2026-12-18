# MyPiExtension

面向 [Pi Coding Agent](https://github.com/badlogic/pi-mono) 的 TypeScript 扩展集合。项目采用 monorepo 结构，把计划模式、结构化提问、网页搜索、图片生成、模型重试、后台 Bash 作业、Telegram 桥接和 PiDesk UI 等能力组合到同一套 Pi 工作流中。

## 功能概览

- **计划模式**：以只读工具门禁探索代码、生成计划，再切换到编辑和执行。
- **结构化提问**：通过 `ask_user_question` 让模型使用单选、多选和补充输入向用户澄清需求。
- **网页工具**：提供 `web_search` 和 `web_fetch`，支持 Brave、Tavily、Serper、Exa、You.com、Jina、Firecrawl、Perplexity、SearXNG 和 Ollama。
- **图片生成**：通过 OpenAI 兼容 Images API 或 OpenRouter 图片模型生成图片。
- **模型忙碌重试**：针对 Qoder 队列、HTTP 429/5xx、网关过载和临时网络错误执行带预算的退避重试。
- **后台 Bash 作业**：让长时间命令进入后台，支持查看输出、停止作业和完成后唤醒模型。
- **Subagents 与工作流**：支持并行子 Agent、工作流编排、实时任务视图和阶段验证。
- **PiDesk 与终端集成**：提供 PiDesk 面板、Warp 通知、Telegram 运行时桥接和统一 UI 主题。
- **New API / One API provider**：把兼容 OpenAI API 的代理接入 Pi，并自动发现模型能力。
- **可管理 Skills**：安装、更新、修复和卸载经过 Pi 适配的 Codex 风格 skills。

## 目录结构

```text
packages/
├── pi-bash-jobs/          后台 Bash 作业
├── pi-subagents/          子 Agent 与工作流（上游包）
├── pi-telegram-main/      Telegram 运行时桥接
├── yoki-ask-user-question 结构化提问
├── yoki-image-gen/        图片生成
├── yoki-model-busy-retry/ 模型忙碌与临时错误重试
├── yoki-newapi/           New API / One API provider
├── yoki-plan/             计划 / 编辑模式
├── yoki-skills/           Codex 风格 skills 管理
├── yoki-ui/               Pi TUI、主题和状态栏
├── yoki-warp-notify/      Warp 终端通知
└── yoki-web-tools/        网页搜索与抓取
docs/                      设计文档与交互原型
scripts/                   发布、版本同步和仓库检查脚本
test/                      测试辅助代码
```

## 环境要求

- Node.js `>= 22.19.0`
- npm `>= 11.0.0` 或兼容的 pnpm
- Pi Coding Agent `>= 1.4.0`

部分扩展还需要对应的外部服务或凭据，例如网页搜索 provider、New API 服务、Telegram Bot Token 或 Warp。具体要求请查看对应 package 的 README。

## 安装

### 作为 Pi 扩展使用

从 Git 仓库安装：

```bash
pi install git:github.com/yokii89/MyPiExtension
```

安装后重启 Pi。根目录的 `package.json` 已注册默认扩展、skills 和主题。

### 本地开发

```bash
git clone https://github.com/yokii89/MyPiExtension.git
cd MyPiExtension
npm ci --ignore-scripts
pi -e .
```

也可以使用 pnpm：

```bash
pnpm install
pi -e .
```

## 常用命令

```bash
# 格式检查与 TypeScript 类型检查
npm run check

# 运行全部测试
npm test

# 生成覆盖率报告
npm run coverage

# 检查仓库中是否存在嵌套 node_modules
npm run check:hygiene

# 针对单个 workspace 执行测试
npm test -- packages/yoki-plan

# 发布前升级所有 workspace 版本
npm run version:patch
npm run version:minor
npm run version:major
```

针对单个包的命令通常可以通过 workspace 执行，例如：

```bash
npm test --workspace=@yoki/yoki-web-tools
npm run typecheck --workspace=pi-provider-newapi
npm run test:yoki-skills
```

## 常用 Pi 命令

不同扩展提供的命令包括：

| 命令 | 用途 |
| --- | --- |
| `/plan` | 切换计划 / 编辑模式 |
| `/skills` | 浏览、安装、更新和修复 managed skills |
| `/web-tools` | 配置网页搜索 provider |
| `/newapi` | 配置 provider、刷新模型和测试连接 |
| `/busy-retry` | 查看模型重试状态 |
| `/warp-notify` | 查看或切换 Warp 通知 |
| `/telegram` | 管理 Telegram 桥接（若该扩展已启用） |

工具型扩展会向模型注册额外工具，例如 `ask_user_question`、`web_search`、`web_fetch` 和图片生成工具。

## 配置与数据

配置文件默认位于用户目录下的 Pi 配置目录或 `~/.config/` 中，具体路径由扩展决定。常见配置包括：

- `~/.config/yoki-web-tools/config.json`
- `~/.config/yoki-warp-notify/config.json`
- `~/.pi/agent/codex-skills-manifest.json`
- `~/.pi/agent/models.json`

优先查看对应扩展 README 中的配置章节，再通过扩展提供的命令修改配置，避免手动写错字段。

## 开发说明

每个 `packages/*` 都是一个独立 workspace，通常包含自己的 `package.json`、源码、测试和 README。根目录的 `package.json` 通过 `pi.extensions`、`pi.skills` 和 `pi.themes` 汇总本地开发时加载的入口。

新增扩展时建议：

1. 在 `packages/<name>` 创建独立 workspace。
2. 在 `package.json` 声明 `pi.extensions`，必要时声明 `pi.skills` 或 `pidesk` 贡献点。
3. 为核心行为添加测试，并在根目录运行 `npm run check` 和 `npm test`。
4. 为用户可见的安装、配置和故障排查流程维护 package README。

设计决策和交互原型位于 [`docs/design`](./docs/design)，项目计划位于 [`roadmap.md`](./roadmap.md)。

## 相关文档

- [`yoki-plan`](./packages/yoki-plan/README.md)
- [`yoki-ask-user-question`](./packages/yoki-ask-user-question/README.md)
- [`yoki-web-tools`](./packages/yoki-web-tools/README.md)
- [`yoki-model-busy-retry`](./packages/yoki-model-busy-retry/README.md)
- [`pi-bash-jobs`](./packages/pi-bash-jobs/README.md)
- [`yoki-skills`](./packages/yoki-skills/README.md)
- [`yoki-warp-notify`](./packages/yoki-warp-notify/README.md)
- [`yoki-newapi`](./packages/yoki-newapi/README.md)

## 许可证

本项目采用 MIT License，详见 [`LICENSE`](./LICENSE)。
