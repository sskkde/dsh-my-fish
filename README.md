# DSH My Fish

**DSH My Fish** 是面向 DeepSeek Harness（DSH）用户的插件组合：My Fish 核心提供身份、受控人格、日记与表达样例服务；Superagent 负责对话路由和任务执行；QQ OneBot v11 bridge 提供 QQ 渠道；记忆服务和低延迟 Jev 旁路均为可选组件。当前版本是 **V0.1.0 Public Alpha**，适合自行部署和体验，尚不是生产就绪承诺。

## 架构概览

```text
NapCat / QQ ──OneBot v11──► QQ Bridge ──► Router ──┬──► Brain ──► Worker ──► 回复 / 交付
                                                   ├──► Dialogue ──────────► 回复
                                                   └──► 可选 Jev ──────────► Dialogue（仅符合策略的闲聊）
可选 OpenViking ──► 记忆上下文 ───────────────────────► Brain
```

- **Router**：接收渠道消息并判定路由；任务、敏感请求及不满足策略的请求交由 Brain。
- **Brain**：负责主要理解、规划和任务处理，并协调 Worker。
- **Dialogue**：处理自然对话回复；Jev 可作为闲聊的低延迟可选旁路，不替代 Brain 的任务处理。
- **Worker**：在 DSH 运行时和已启用工具的边界内执行工作并返回结果。
- **可选 Jev**：支持 NeoHorse 或兼容 OpenAI `/v1/chat/completions` 的后端。旁路只针对符合条件的闲聊；关闭、超时或响应校验失败时回落到 Brain。
- **可选 OpenViking**：通过记忆插件提供采集和上下文召回。未配置记忆服务时，可以使用不依赖 OpenViking 的最小栈。

## V0.1.0 Public Alpha 能力边界

此版本公开 My Fish 核心、Superagent、QQ OneBot v11 接入，以及可选记忆和 Jev 组件。**严格 OpenViking v2 能力、动态心情、主动关切尚未包含**；更精细的表达排序也不属于本版本承诺范围。OpenViking 和 Jev 都是可选项，Jev 旁路不负责任务请求。请把此版本视为早期预览，先在自己的非关键 profile 中体验并审阅配置。

## 前置要求

- Node.js **22.19 或更高的 22.x 版本，或 24.x**。
- DeepSeek Harness（DSH）**`0.2.1-rc.2`**。
- 若使用 QQ 渠道：NapCat 与 **OneBot v11**，并准备好 bridge 可访问的 OneBot 服务地址及访问令牌。
- 能从 DSH 主机访问 GitHub Releases；安装脚本需要 `curl`、`sha256sum`、`mktemp` 和 `dsh`。

## 快速上手：最小栈

最小栈不启用 OpenViking，也不启用 Jev；安装脚本的 `--minimal` 会跳过记忆插件归档。先在目标 DSH profile 中合并 [cordis.patch.example.yml](install/cordis.patch.example.yml) 的相关条目，并按 [`.env.example`](install/.env.example) 的名称配置 profile 环境变量。不要把占位符原样作为凭据或路径使用，也不要将真实密钥提交到仓库。

```bash
curl -fL -o install.sh \
  https://github.com/sskkde/dsh-my-fish/releases/download/v0.1.0/install.sh
chmod +x install.sh
./install.sh --profile web --minimal
```

默认 profile 是 `web`、默认版本是 `v0.1.0`。也可从已检出的本仓运行 `bash install/install.sh --profile <profile> --minimal`。脚本根据 Release 的 `SHA256SUMS` 发现 **4 个**插件归档（`--minimal` 安装 `dsh-my-fish`、`dsh-superagent`、`dsh-qq-onebot-bridge` 3 个核心包；去掉 `--minimal` 安装含可选记忆插件在内的全部 4 个包），校验通过后持久化存放到 `${DSH_HOME:-~/.dsh}/packages/dsh-my-fish/<version>`，再一次性调用 `dsh plugin --profile <profile> add <persisted-archives...>`（避免临时目录清理导致悬空 `file:` 依赖）。完成后按你的 profile 管理方式重载或重启 DSH，再确认 NapCat 与 OneBot v11 bridge 连通。

## 可选：官方 OpenViking 记忆

要启用记忆插件，请去掉 `--minimal` 安装完整归档，然后按照你所使用的**官方 OpenViking 服务端**配置 endpoint、访问凭据及 profile 中的记忆插件设置。示例环境变量见 [`.env.example`](install/.env.example)。数据采集和上下文召回应遵循你的服务端访问控制策略。未接入服务时，不需要安装或配置 OpenViking，也不应把缺少记忆上下文当作最小栈故障。

## 可选：Jev 闲聊旁路

在 `dsh-superagent` 配置中选择 `jev.provider`：`neohorse` 或 `openai-chat`。后者使用兼容 OpenAI 的 `/v1/chat/completions` 服务；模型、endpoint 和 API key 环境变量按部署服务填写。`jev.mode` 可选 `off`、`shadow` 或 `bypass`：

- `off`：关闭 Jev。
- `shadow`：观测 Jev 结果，不改变正常回复路径。
- `bypass`：只有 Router 确认是符合策略且达到 `bypassMinConfidence` 的闲聊时才允许旁路；任务或任何失败都回到 Brain。

建议先保持 `off` 或使用 `shadow`，确认服务与策略配置后再自行决定是否启用 `bypass`。API key 通过 profile 环境变量提供，不要写入 YAML 或公开 issue。

## HTTPS 反向代理

如果 DSH 管理界面经 HTTPS 反向代理访问，应在 **DSH 服务进程的启动命令**中加入 `--trusted-host <公开主机名>`，使受信任主机与代理转发的 Host 一致。代理应负责 TLS，并仅将流量转发到受控的 DSH 服务；不要把任意客户端输入或通配主机名加入信任列表。具体代理头和 profile 启动方式按你的 DSH 部署配置处理。

## 公开仓库

| 仓库 | 职责 |
| --- | --- |
| [dsh-my-fish](https://github.com/sskkde/dsh-my-fish) | My Fish 核心身份、人格、日记与表达样例服务；项目主页和统一 Release。 |
| [dsh-superagent-myfish](https://github.com/sskkde/dsh-superagent-myfish) | Router、Brain、Dialogue、Worker 的 Agent 运行与任务协调。 |
| [dsh-qq-onebot-bridge-myfish](https://github.com/sskkde/dsh-qq-onebot-bridge-myfish) | NapCat / OneBot v11 与 DSH 的 QQ 渠道接入。 |
| [dsh-memory-plugin-myfish](https://github.com/sskkde/dsh-memory-plugin-myfish) | 可选 OpenViking 记忆接入；不启用记忆时可跳过。 |

## FAQ 与排错

- **安装时提示缺少命令**：在 DSH 主机安装 `curl`、`sha256sum`、`mktemp`，并确认 `dsh` 已安装且在 `PATH` 中。
- **校验失败或下载失败**：不要绕过校验或手动继续安装；检查网络和 Release 版本后重新下载。脚本在 SHA256 校验通过前不会添加插件。
- **QQ bridge 无法连接**：检查 NapCat 的 OneBot v11 服务是否运行、endpoint 是否可从 DSH 主机访问，以及 profile 环境变量中的 token 是否匹配。不要在公开 issue 中贴出 token。
- **Jev 没有回复或请求回到 Brain**：确认 `mode`、provider、模型、endpoint、key 环境变量和 `bypassMinConfidence`；回落到 Brain 是关闭旁路的预期安全行为。
- **没有 OpenViking 上下文**：确认已安装非 minimal 归档、服务端可用且 profile 配置正确；最小栈默认不含记忆服务。
- **HTTPS 代理报主机不受信任**：将 DSH 的 `--trusted-host` 配置为代理实际转发的公开主机名，并核对代理的 Host 转发配置。
- **想报告缺陷或提出建议**：使用仓库的 GitHub Issues；安全问题请优先使用 [SECURITY.md](SECURITY.md) 中的私下报告方式。
