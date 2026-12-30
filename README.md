# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源。注册为 provider `qwenwork`，登录后在 `/model` 里选 `qwenwork/flash` 这类模型即用。模型名后的 `x 1.00` 是积分倍率，不是价格。

要求 Node >= 22.6、pi >= 1.x。

## 安装

pi 和 pi-web 共用同一套扩展，推荐官方入口（可同页更新、禁用）。

- **pi 终端**：`pi install git:https://github.com/dd-luka/pi-qwenwork-connect`
- **pi-web**：设置 › 插件 → 添加插件，来源填 `git:https://github.com/dd-luka/pi-qwenwork-connect`（或 `npm:pi-qwenwork-connect`、本地绝对路径），然后**新开会话**或 `/reload`。
  容器内没配 PATH 时用镜像内置的：`docker exec pi-web /app/node_modules/.bin/pi install git:...`
- **离线拷贝**：把本目录放进 `~/.pi/agent/extensions/`（pi-web 容器是挂载卷的 `<agent>/extensions/`，注意属主 uid）。能 `/reload`，但不会出现在「设置 › 插件」里，无法一键更新。

pi-web 容器要能访问 github，agent 目录必须是挂载卷，否则重启全丢。

## 使用

1. **登录**：pi-web 走 设置 › 模型 → 【+ 添加 Provider】→ 千问办公 → 登录；终端 `/login qwenwork`。授权页没自动弹出时，把 `https://gateway.qwenwork.cn/device/selectAccounts?...` 链接复制到浏览器打开。
2. **验证**：`/qwenwork doctor` 现场开一次会话，通就打印接入地址。
3. **选模型**：登录后默认档位 `qwenwork/flash`（「标准」）自动可用；其他档位在 设置 › 模型 勾选（`enabledModels`）。
4. 首次装好且未登录时，进会话会提示一次登录入口。

命令 `/qwenwork`（不带参 = `status`）：`status` 登录/模型/余额一览 · `refresh` 重拉模型目录 · `doctor` 连通性自检 · `logout` 清本地会话缓存（删凭据用 `/logout qwenwork`）· `config` 打开设置页。

思考档位：办公问答建议常驻 `/thinking low`；`off` 能真关思考（不设置反而落到服务端默认档，可能比 `high` 还长）。

## 设置

日常用设置页：**`/qwenwork config`**。pi-web 在右侧面板开常驻 tab，终端里是同款表单；改一项存一项，即时生效。可调：联网搜索与搜索间隔、429 重试与退避封顶、请求超时、会话缓存上限、同步会话标题（默认关）、诊断日志、恢复默认。

凭据相关项不进设置页，直接编辑 `<agent 目录>/qwenwork.json`（默认 `~/.pi/agent/qwenwork.json`），或设环境变量 `QWENWORK_*`（优先级最高，适合容器 compose）。常用键：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `gateway` | `https://gateway.qwenwork.cn` | 覆盖网关（改了要重启会话进程） |
| `personalAccessToken` | 空 | 免浏览器登录令牌，对应 `QWENWORK_PAT` |
| `rateLimitMaxRetries` / `rateLimitMaxWaitMs` | 3 / 60000 | 429 自动重试次数（0=关）/ 单次退避封顶 |
| `requestTimeoutMs` | 30000 | 普通请求超时 |
| `debug` | 关 | 往 stderr 打脱敏诊断日志 |
| `webSearch` | 关 | 开启 `web_search` 联网搜索工具 |
| `webSearchMinIntervalMs` | 0 | 相邻搜索最小间隔，0=不隔 |

**联网搜索（默认关）**：开启后模型多一个 `web_search` 工具，检索词会发到千问办公云端搜索，返回带 URL 的来源（检索词前 70 字生效；可选 `max_results` 1–50、`time_range` day/week/month）。连续搜索常撞 429，可调「搜索最小间隔」。

完整键表、技术架构与实测结论见 [docs/TECHNICAL-NOTES.md](docs/TECHNICAL-NOTES.md)。

## 注意点与边界

- **积分显示是估算**：消耗按倍率折算，**真实扣费以千问办公账单为准**。「上轮消耗」要等账单结算才显示，未结算不会写 0。夜间疑似半价折扣，确认前估算按全价，夜间可能偏高约一倍。
- **限流按「账号+模型」60s 滑窗**，每模型 12 次/分钟（同账号其它会话、桌面端共用）。被限流时会按服务端 `retry_after` 自动退避重发，仅在尚未输出内容时重试；换模型不受牵连。
- **查账有界重试**（5s→30s→60s→120s），429/401/403 暂停该会话查账 60s 但不丢数据。
- **搜索费不显示在状态栏**：搜索有独立计费 id，不归集进按轮账本；若日后批量结算，以账单页为准。
- PAT 无人值守登录只做了自测，**未用真 PAT 实测**。
- 模型一律走 `openai-completions` 协议；`protocolOverride` 是未实测的逃生门。
- pi-web 里 `qwenwork` 的图标由 pi-web 决定，显示为字母 `Q` 方框。
- 「仅聊天 / Chat only」工具预设不加载扩展，需选其他预设。

## 开发

```bash
npm install && npm test   # 61 项自检，假网关，不碰真账号；其余脚本见 test/README.md
```

协议细节参考 DSH 插件 [qwenwork-connect](https://github.com/AlaIchhe/dsh-qwenwork-connect)；设置页 tab 依 [pi-web ADR 0008](https://github.com/agegr/pi-web)（web plugins）实现。
