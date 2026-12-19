# 更新日志

## [0.1.0] - 2026-12-19

首个面向外部 DSH 用户的 Public Alpha。

### 新增

- 提供 My Fish 身份、受控人格、日记与表达样例服务，并可由 Superagent 接入 Brain / Dialogue。
- 提供通过 NapCat / OneBot v11 接入 QQ 的插件组合和 Release 一键安装脚本。
- 将 OpenViking 记忆能力与 Jev 闲聊旁路作为可选组件；Jev 支持 NeoHorse 与 OpenAI 兼容后端。

### 改进与修复

- Jev 仅对符合策略的闲聊请求旁路；超时、错误响应或结构校验失败时关闭旁路并回落到 Brain。
- OpenViking 未配置时仍可使用不依赖记忆服务的最小栈。

### 升级

- 确保 DSH 满足 README 中的版本要求，然后使用 `install.sh --version v0.1.0 --profile <profile>` 安装或更新 Release 插件包。
- 更新前备份并检查目标 profile 配置；按需合并 `install/cordis.patch.example.yml`，不要将示例占位符当作实际凭据或路径。
