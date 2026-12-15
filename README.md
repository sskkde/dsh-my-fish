# dsh-my-fish

DSH-my-fish 核心插件独立 Git 仓库，提供统一身份、低风险行为学习、日记蒸馏、表达样例审核与脱敏管理视图，不重建 DSH Agent Loop、渠道或任务状态机。

- 架构与安全不变量由 `tests/architecture-guard.spec.ts` 及包内单测强制执行。
- 项目级基线与历史验收报告见工作区根仓 [docs/当前基线.md](../docs/当前基线.md)（独立克隆本仓时不含根仓文档）。
- 本地脚本见 `package.json`（`typecheck` / `test` / `build`）；单测通过不代表宿主集成、端到端门禁通过或生产授权。
