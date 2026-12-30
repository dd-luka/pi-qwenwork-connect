# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源：设备码（或 PAT）登录 → 每会话向网关开桌面会话换 MaaS 令牌 → 推理走网关 `/v1/chat/completions`。

注册成 provider `qwenwork`，装好登录后在 `/model` 里选 `qwenwork/flash` 这类模型即用。模型名后的 `x 1.00` 是积分倍率，不是价格。

要求 Node >= 22.6、pi >= 1.x。

## 安装

pi 和 pi-web 共用同一套扩展，推荐官方入口（后续可同页更新、禁用）。

- **pi 终端**：`pi install git:https://github.com/dd-luka/pi-qwenwork-connect`
- **pi-web**：设置 › 插件 → 添加插件，来源填 `git:https://github.com/dd-luka/pi-qwenwork-connect`（或发布后的 `npm:pi-qwenwork-connect`、本地绝对路径），然后**新开会话**或 `/reload`。
  容器内没配 PATH 时用镜像内置的：`docker exec pi-web /app/node_modules/.bin/pi install git:...`
- **离线拷贝**：把本目录放进 `~/.pi/agent/extensions/`（pi-web 容器则是挂载卷的 `<agent>/extensions/`，注意属主 uid）。拷贝法能 `/reload`，但不进「设置 › 插件」列表，无法一键更新。

注意：pi-web 容器里 agent 目录必须是挂载卷，否则重启全丢；容器要能访问 github。

## 使用

1. **登录**：pi-web 走 设置 › 模型 → 【+ 添加 Provider】→ 千问办公 → 登录；终端 `/login qwenwork`。授权页没自动弹出时，把 `https://gateway.qwenwork.cn/device/selectAccounts?...` 链接复制到浏览器打开。
2. **验证**：`/qwenwork doctor`（现场开一次 MaaS 会话，通就打印接入地址）。
3. **选模型**：登录成功默认档位 `qwenwork/flash`（「标准」）自动可用；其他档位需在 设置 › 模型 勾选（`enabledModels`）。
4. 首次装好且未登录时，进会话会提示一次登录入口。

命令 `/qwenwork`（不带参 = status）：`status` 登录/模型/余额一览 · `refresh` 重拉模型目录 · `doctor` 连通性自检 · `logout` 清 T2 缓存（删凭据用 `/logout qwenwork`）· `config` 打开设置页。

思考档位：办公问答建议常驻 `/thinking low`；`off` 真能关思考（不设置反而落到服务端默认档，实测比 high 还长）。

## 设置

日常用设置页就够：**`/qwenwork config`** —— pi-web 在右侧面板开常驻 tab，终端里是同款表单。改一项存一项，即时生效。覆盖：联网搜索工具与搜索错峰间隔、429 重试与退避封顶、请求超时、会话缓存上限、同步会话标题（默认关）、诊断日志、恢复默认。PAT、设备码超时等凭据相关项不进设置页，写 `qwenwork.json` 或环境变量（无 UI 场景的免浏览器登录仍用 `QWENWORK_PAT`）。

进阶项直接编辑 `<agent 目录>/qwenwork.json`（默认 `~/.pi/agent/qwenwork.json`）；环境变量 `QWENWORK_*` 优先级最高，留给容器 compose 与联调。常用键：
| 键 | 默认 | 作用 |
| --- | --- | --- |
| `gateway` | `https://gateway.qwenwork.cn` | 覆盖网关（改了要重启会话进程） |
| `personalAccessToken` | 空 | 免浏览器登录令牌（文件建议 `chmod 600`） |
| `rateLimitMaxRetries` / `rateLimitMaxWaitMs` | 3 / 60000 | 429 自动重试次数（0=关）/ 单次退避封顶 |
| `requestTimeoutMs` | 30000 | 普通请求超时 |
| `debug` | 关 | 往 stderr 打脱敏诊断日志 |
| `webSearch` | 关 | 联网搜索工具：向 pi 注册 `web_search` |
| `webSearchMinIntervalMs` | 0 | 相邻搜索最小发送间隔，0=不隔 |

完整键表、技术架构、实测结论与待办见 [docs/TECHNICAL-NOTES.md](docs/TECHNICAL-NOTES.md)。

**联网搜索（默认关）**：开启后模型多一个 `web_search` 工具，检索词发送到千问办公云端搜索，拿回带 URL 的来源列表（前 70 字生效；可选 `max_results` 1–50、`time_range` day/week/month）。搜索不吃模型的 12 次/分限流窗；连续搜索常撞 429 再调「搜索最小间隔」。

## 注意点与边界

- **积分显示是估算**：每条消息的消耗按倍率折算（基准 x1 = 输入 200 / 输出 800 / 缓存读 4 积分每百万 token），**真实扣费以千问办公账单为准**。「上轮消耗」等账单结算后才显示，未结算不会写 0。实测夜间疑似半价折扣，起止与覆盖模型未确认，确认前估算按全价、夜间会偏高约一倍。
- **限流按「账号+模型」60s 滑窗**，每模型 12 次/分钟（同账号其它会话、桌面端共用）。插件按服务端 `retry_after` 自动退避重发，仅在尚未吐出内容时重试；被拒请求不占窗口，换模型不受牵连。
- **查账有界重试**（5s→30s→60s→120s），429/401/403 暂停该会话查账 60s 但不丢数据。
- **搜索费不进出轮次账**：真网关实测（轮询至 5min）共用 turnId 服务端也不把搜索归集进按轮账本，搜索自己的 id 不结算；若站点日后滞后/批量计搜索费，以账单页为准，状态栏不会显示它。
- PAT 无人值守分支只做了单测，**未用真 PAT 实测**。
- 目录里的 `protocol: anthropic` 不映射为原生协议（pi 会绕开插件直连导致 404），统一走 `openai-completions`；`protocolOverride` 是显式逃生门，未实测。
- pi-web 的 provider 图标由 pi-web 自己决定，`qwenwork` 显示为字母 `Q` 方框。
- 「仅聊天 / Chat only」工具预设不加载扩展，需选其他预设。

## 开发

```bash
npm install && npm test   # 56 项自检，假网关，不碰真账号；其余脚本用途见 test/README.md
```

## 致谢

协议细节与整体实现参考 DSH 插件 **[qwenwork-connect](https://github.com/AlaIchhe/dsh-qwenwork-connect)**（设备码 / PAT 登录、T1 续期、桌面会话 mint、MaaS 流式转发、联网搜索端点契约）；本项目将其移植到 pi 扩展 API，并针对 pi-web 单进程多会话做了 T2 会话隔离与有界缓存。设置页 tab 依 [pi-web ADR 0008](https://github.com/agegr/pi-web)（web plugins）实现。
