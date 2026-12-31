# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源，并可启用账号内联的联网搜索工具 `web_search`（默认关）。

要求 Node >= 22.6、pi 1.x。

## 安装

- **pi 终端**：`pi install npm:pi-qwenwork-connect`
- **pi-web**：设置 › 插件 → 添加插件，来源填 `npm:pi-qwenwork-connect`（也可用 git: 地址或本地绝对路径），然后**新开会话**或 `/reload`。
  容器内没配 PATH 时用镜像内置的：`docker exec pi-web /app/node_modules/.bin/pi install npm:pi-qwenwork-connect`

## 使用

1. **登录**：pi-web 走 设置 › 模型 → 【+ 添加 Provider】→ 千问办公 → 登录；终端 `/login qwenwork`。授权页没自动弹出时，把 `https://gateway.qwenwork.cn/device/selectAccounts?...` 链接复制到浏览器打开。
2. **验证**：`/qwenwork doctor`，通就打印接入地址。
3. **选模型**：登录后默认档位 `qwenwork/flash`（「标准」）自动可用；其他档位在 设置 › 模型 勾选（`enabledModels`）。

命令 `/qwenwork`：

| 子命令 | 作用 |
| --- | --- |
| `status` | 登录/模型/余额一览（不带参即此项） |
| `refresh` | 重拉模型目录 |
| `doctor` | 连通性自检 |
| `logout` | 清本地会话缓存（删凭据用 `/logout qwenwork`） |
| `config` | 打开设置页 |

## 设置

**`/qwenwork config`** 打开设置页（pi-web 右侧 tab，终端同款表单），可调项与页面分组一致：

| 分组 | 条目 | 键 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 工具 | 联网搜索工具 | `webSearch` | 关 | 向 pi 注册 `web_search` 工具 |
| 工具 | 搜索最小间隔（ms） | `webSearchMinIntervalMs` | 0 | 0=不隔；连续搜索常撞 429 再调 |
| 限流与缓存 | 429 重试次数 | `rateLimitMaxRetries` | 3 | 0=关 |
| 限流与缓存 | 单次退避封顶（ms） | `rateLimitMaxWaitMs` | 60000 | |
| 限流与缓存 | 请求超时（ms） | `requestTimeoutMs` | 30000 | |
| 限流与缓存 | 会话缓存上限 | `maxCachedSessions` | 64 | |
| 隐私 | 同步会话标题 | `titleSync` | 关 | 千问账单页按标题区分会话 |
| 调试 | 诊断日志 | `debug` | 关 | 向 stderr 输出脱敏诊断信息 |

设置页之外的键，编辑 `<agent 目录>/qwenwork.json`（默认 `~/.pi/agent/qwenwork.json`）或环境变量 `QWENWORK_*`（优先级高于文件）：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `gateway` | `https://gateway.qwenwork.cn` | 覆盖网关（改了要重启会话进程） |
| `personalAccessToken` | 空 | 免浏览器登录令牌，对应 `QWENWORK_PAT` |
| `protocolOverride` | 空 | 强制某些模型走指定协议：`id=anthropic-messages,...`（未实测） |

完整键表、技术架构与实测结论见 [docs/TECHNICAL-NOTES.md](docs/TECHNICAL-NOTES.md)。

## 注意点与边界

- **积分显示是估算**：消耗按倍率折算，**真实扣费以千问办公账单为准**。「上轮消耗」要等账单结算才显示，未结算不会写 0。夜间疑似半价，确认前估算按全价，可能偏高约一倍。
- **搜索费不显示在状态栏**：搜索有独立计费 id，不归集进按轮账本；若日后批量结算，以账单页为准。
- **查账有界重试**（5s→30s→60s→120s），429/401/403 暂停该会话查账 60s 但不丢数据。
- PAT 无人值守登录只做了自测，**未用真 PAT 实测**。
- 模型一律走 `openai-completions` 协议。
- 「仅聊天 / Chat only」工具预设不加载扩展，需选其他预设。

## 开发

```bash
npm install && npm test   # 61 项自检，假网关，不碰真账号
```

## 致谢

协议逆向与字段契约基于 DSH 插件 [qwenwork-connect](https://github.com/AlaIchhe/dsh-qwenwork-connect)；设置页 tab 依 [pi-web ADR 0008](https://github.com/agegr/pi-web)（web plugins）实现。感谢两位作者。
