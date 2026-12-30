# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源：设备码登录拿到账号令牌（T1），每个会话向网关开一个桌面会话换 MaaS 令牌（T2），推理走 MaaS 网关的 `/v1/chat/completions`。

注册成 provider `qwenwork`，`/model` 里选 `qwenwork/flash`、`qwenwork/qwen4-max` 这样用。

## 致谢

协议细节与整体实现参考了 DSH 插件 **[qwenwork-connect](https://github.com/AlaIchhe/dsh-qwenwork-connect)**。本项目把同一套流程（设备码 / PAT 登录、T1 续期、桌面会话 mint、MaaS 流式转发）移植到 pi 扩展 API，并针对 pi-web 单进程多会话做了 T2 会话隔离与有界缓存。

## 安装

pi 和 pi-web 共用同一套扩展，推荐用官方入口安装（后续可在同一页面更新、禁用、删除）。

### A. pi-web

1. **设置 › 插件 → 添加插件**
2. 来源三选一：
   - `git:https://github.com/dd-luka/pi-qwenwork-connect`（clone 到 agent 目录）
   - `npm:pi-qwenwork-connect`（发布到 npm 后）
   - `/绝对路径/pi-qwenwork-connect`（容器里填**容器内**路径）
3. 选 **全局** 或 **项目**（项目级需先点 **信任项目**）
4. **新开会话**，或旧会话点 **重新加载会话** / 发 `/reload`

终端等价：`pi install git:https://github.com/dd-luka/pi-qwenwork-connect`。
容器内没有 `pi` 的 PATH，用镜像内置的：

```bash
docker exec pi-web /app/node_modules/.bin/pi install git:https://github.com/dd-luka/pi-qwenwork-connect
```

> 容器里 pi 的 agent 目录必须是挂载卷，否则重启全丢；容器需能访问 github，否则用本地文件夹或方式 C。

### B. 本地 pi 终端

```bash
pi install git:https://github.com/dd-luka/pi-qwenwork-connect
```

### C. 直接拷目录（离线 / 内网）

```bash
# 本地 pi
mkdir -p ~/.pi/agent/extensions
cp -R pi-qwenwork-connect ~/.pi/agent/extensions/qwenwork-connect

# pi-web 容器（宿主机执行，容器以 uid 1000 跑）
D=/opt/pi-web/data/agent
cp -a ./pi-qwenwork-connect $D/extensions/ && chown -R 1000:1000 $D/extensions/qwenwork-connect
docker restart pi-web
```

自动发现的扩展能 `/reload` 热载，但**不会出现在「设置 › 插件」列表**，也不能一键更新。

## 第一次使用

装完不会自动弹登录或自动多出模型，按五步走：

1. **让扩展加载**：新开会话或 `/reload`，**设置 › 插件** 状态应为 `loaded`（`missing` / `disabled` 即没进进程）。
   首次进会话且未登录时会提示一次登录入口（标记文件 `~/.pi/agent/qwenwork-connect-first-run.json`）。
   「**仅聊天 / Chat only**」工具预设不加载扩展，需选其他预设。
2. **登录**：设置 › 模型 → 左下角 **【+ 添加 Provider】** → OAuth 列表选 **千问办公（qwenwork.cn）** → 【登录】。
   左侧列表只列已有凭证的 provider，未登录时不会出现在那里。
3. **复制授权链接**：如果没有自动弹出授权网页，把 `https://gateway.qwenwork.cn/device/selectAccounts?...` 复制到本机浏览器打开授权。
4. **确认登录**：面板显示已登录，或会话里发 `/qwenwork status` / `/qwenwork doctor`（doctor 现场开一次 MaaS 会话，打印 `https://api9...` 即通）。
5. **确认模型**：登录成功时默认模型 `qwenwork/flash`（「标准」）自动可用；要用其他档位需在设置 › 模型（或 `~/.pi/agent/settings.json` 的 `enabledModels`）勾选。


### 登录的其它途径

- 有浏览器终端：`/login qwenwork`（仅在 pi 终端成立，pi-web 网页里走设置 › 模型 →【+ 添加 Provider】）。
- 无 UI 容器：`node --experimental-strip-types test/login-cli.ts`，打印授权链接并写入 `auth.json`。
- 完全无人值守：设 `QWENWORK_PAT`。**该分支只做了单测，未用真 PAT 实测。**

## 积分与用量（重要）

状态栏在选中千问办公模型时显示：

- **剩余积分**：来自 `account-context` 的 `quota.remaining`。
- **上轮消耗**：来自每轮账单详情，按本轮所有请求 id 汇总**已确认扣费**；未结算时不会显示为 0。

**单次对话的 `usage` 消耗数据是按模型倍率折算的估算千问积分（credits），不是美元计价，也不等于实际扣费。** 模型列表里的 `cost` 是按倍率换算的积分/百万 token（基准 x1 = 输入 200 / 输出 800 / 缓存读 4，缓存写暂按输入价），pi 用它估算每条消息的 `usage.cost`；真实扣费以千问办公账单为准。模型名后的 `x 1.00` 等也只是消耗倍率，不是价格。

**已知偏差：疑似忙闲时折扣。** 2026-12-29 实测：18:44 与 19:03（CST）按上述基准价精确匹配；23:16 之后的受控请求与账本对比恰好是 **半价**（deepseek-flash 实测折合输入 10 / 输出 40 / 缓存读 0.2 每百万 token），`qwen3.8-flash` 同时间点也接近半价，但 `pro` / `glm-5.4` 对不上线性倍率，不排除模型单独定价。折扣起止时段、是否每日重复、是否所有模型生效都**尚未确认**；确认前估算按全价计算，夜间会偏高约 1 倍，请以账本返回的积分为准。复查方法：用无缓存的固定长度小请求记录 `usage` 与 `/details` 的 `transaction_amount`，不同整点各采一次并对比基准价。

计费查询策略：

- 轮次结束后从该时刻起按 **5s → 30s → 60s → 120s** 有界重试账单详情；全部请求 id 结算后立即停止，普通短轮次通常只查一次（实测简单单请求约 2 秒结算）。
- 每轮只重查未结算的 id，不会重复计入；并发限制为 4。
- 401 / 403 / 429 时暂停该会话查账 60 秒，但不丢弃请求 id，恢复后继续。
- 到 120 秒仍未结算的金额不会写 0，状态栏只显示余额。

## 限流退避（429）

千问办公的 LLM 限流是**按「账号 + 模型」的 60s 滑动窗口**，每模型 12 次/分钟（同一账号下其它会话、桌面端共用该模型的配额，但**不同模型各自计额**）。网关返回（2026-12-30 实测原文）：

```text
429 {"error":{"code":"quota_exceeded","details":{"dimension":"target","limit":12,"resource":"llm",
  "scope":"user","target":"flash","used":12},
  "message":"llm requests_per_minute quota exceeded at user scope",
  "retry_after":3,"type":"rate_limit_error"}}
```

实测结论：

- **被 429 拒掉的请求不计入滑窗**：连发打满后 `used` 停在 12 不再上涨 → 重试不会把窗口顶得更死。
- **`retry_after` 单位是秒**：值 3 → 等 3s 后放行；只等 0.6s 仍被拒。

处理方式：

- 按 body 里的 `retry_after` 退避后重发（pi 自己的两层重试都读不到这个值：provider 层只读 `Retry-After` 响应头，agent 层是固定的 2s/4s/8s 阶梯）。最多 `QWENWORK_RATE_LIMIT_RETRIES` 次，单次等待封顶 `QWENWORK_RATE_LIMIT_MAX_WAIT_MS`。
- **同账号同模型的请求共用一个限流闸门**（键 = T1 credentialId + 模型 id）：撞墙后同模型的下一次推理请求会一起对齐到放行时刻（带小抖动），避免并发重试互相踩；**换模型不受牵连**。
- 只在**尚未吐出任何内容**时重试；已经吐字就只报错，不重复回答。
- 报错文案只写「限流（rate limit）」，不抄网关的 `quota exceeded` 原话 —— pi 会按错误文本分类，`quota exceeded` 会被当成终局错误而放弃重试（`pi-ai/utils/retry.js` 的 NON_RETRYABLE 表）。真余额不足仍判为「额度不足」。

## 思考档位

插件会把目录里的 `thinking_policy.levels`（官方客户端自己用的映射）填成 `thinkingLevelMap`，所以 pi 的档位会转成服务端认的取值（多数模型：pi `low`→`low`、`medium`→`high`、`high`→`max`）。

- **`/thinking off` 真能关思考**（发 `reasoning_effort: "none"`，实测思考长度归零）。反过来，**什么都不发会落到服务端默认档，实测比 high 还长**，所以别把档位停在“未设置”。
- 办公/问答场景建议常驻 `low`；`medium` 在服务端等于 `high`，等待会明显变长。
- 有映射表的模型会**隐藏 `minimal`**（服务端词表不认这个值），可用档为 `off / low / medium / high`；`xhigh` / `max` 不单独出现，已归到 `high`。
- flash / pro / ling-3.1-flash 目录里没给映射表，除 `off` 外按档位名原样发送（`minimal` 保留，实测有效）。

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `QWENWORK_GATEWAY` | `https://gateway.qwenwork.cn` | 覆盖网关（联调 / 代理） |
| `QWENWORK_PAT` | 空 | 免浏览器登录的个人访问令牌 |
| `QWENWORK_BASE_SUFFIX` | 空 | 追加到 mint 返回的 MaaS base_url |
| `QWENWORK_PROTOCOL_OVERRIDE` | 空 | `id=anthropic-messages,...` 强制某些模型走原生协议 |
| `QWENWORK_DEVICE_TYPE` | `windows` | `x-mm-device-type` 头（默认伪装 Windows 客户端） |
| `QWENWORK_MAX_CACHED_SESSIONS` | 64 | 会话级缓存条数上限（T2 与积分状态） |
| `QWENWORK_TIMEOUT_MS` | 30000 | 普通请求 / 目录 / 设备码轮询超时 |
| `QWENWORK_LOGIN_TIMEOUT_MS` / `QWENWORK_LOGIN_POLL_MS` | 300000 / 2000 | 设备码整体等待 / 轮询间隔 |
| `QWENWORK_CATALOG_TTL_MS` | 300000 | 模型目录内存缓存时长 |
| `QWENWORK_RATE_LIMIT_RETRIES` | 3 | 推理被 429 限流后的自动重试次数（0 = 关闭） |
| `QWENWORK_RATE_LIMIT_MAX_WAIT_MS` | 60000 | 单次限流退避的封顶等待 |
| `QWENWORK_CACHE_FILE` | `<agent 目录>/qwenwork-catalog.json` | 目录落盘位置 |
| `QWENWORK_DEBUG` | 关 | `=1` 往 stderr 打脱敏诊断 |

## 已知坑

1. **不要把目录里的 `protocol: anthropic` 映射成 `model.api="anthropic-messages"`。** pi 对非 openai 协议会绕过插件的 `streamSimple`，改用 provider 的 `baseUrl` 走内置实现，结果 `404 (no body)`。实测 MaaS 域对 `/v1/chat/completions`、`/v1/messages`、`/v1/responses` 都返 200，所以目录统一走 `openai-completions`；要试原生协议需显式设 `QWENWORK_PROTOCOL_OVERRIDE`（该逃生门未实测）。
2. **pi-web 的模型供应商图标由 pi-web 自己决定。** 插件没有 logo 字段，pi-web 的图标表也编译在静态 chunk 里，认不出的 id 退化成首字母方框（`qwenwork` 显示 `Q`）。

## 命令

`/qwenwork`（不带参数 = status）：

- `status` — 登录状态、模型数、T2 缓存条数、网关、积分余额
- `refresh` — 清缓存并重新拉模型目录
- `doctor` — 现场 mint 一个 T2，验证登录是否真通
- `logout` — 清 T2 缓存（删除凭据用 `/logout qwenwork`）

## 测试

```bash
npm install                  # 先装 devDep（@earendil-works/pi-ai），自检要用真宿主实现
npm test                     # 39 项自检，假网关，不碰真账号
node test/show-names.mts     # 看线上目录展示名与倍率（需已登录）
# 真网关会话隔离（需已登录）：
docker exec pi-dev sh -lc 'cd /work/qwenwork-connect && node --experimental-strip-types test/session-isolation.ts'
```

为什么自检要用宿主包：其中 5 条测的是**与 pi-ai 的契约**（baseUrl/apiKey/头怎么发、非 2xx 长成什么形态的 error 事件、`thinkingLevelMap` 能不能变成 `reasoning_effort`）。mock 掉 pi-ai 这些断言就变成“我验我自己”，pi 改了选项名/错误格式也不会报警。

只有 `test/selftest.ts` 需要宿主包（它 import 了 `src/stream.ts` 与 `index.ts`）；`login-cli.ts` / `refresh-cli.ts` / `show-names.mts` / `session-isolation.ts` 只用 catalog/auth/maas，**没装 devDep 也能跑**。

它只在 `devDependencies` 里（钉住与本机 pi 同版本），运行时仍用 pi 注入的实例：`pi install git:...` 跑的是 `npm install --omit=dev --legacy-peer-deps`（`pi-coding-agent/dist/core/package-manager.js:1638`），所以**使用者不会多装这 113MB**，`peerDependencies: "*"` 也不会被装。升级 pi 后记得把 devDependency 对齐到同版本再跑自检。

## 目录结构

```
index.ts              # 扩展入口：provider 注册、/qwenwork 命令、积分状态栏
src/config.ts         # 站点常量与全部可调口径（环境变量覆盖）
src/auth.ts           # 设备码 PKCE、轮询、PAT 换取、T1 续期
src/maas.ts           # 桌面会话 mint / 轮换 / 会话级 T2 缓存 / 请求头
src/catalog.ts        # chat-modes 目录 → pi 模型表
src/stream.ts         # streamSimple：事件转发与 T2 401 重试
src/balance.ts        # 账号积分余额
src/billing.ts        # 按轮账本详情与状态栏文案
src/first-run.ts      # 首次使用登录提示
src/http.ts           # 带超时的请求封装、错误分类、脱敏
src/pi-ai.ts          # pi-ai 兼容边界与错误事件构造
test/selftest.ts      # 39 项自检（假网关）
test/mock-gateway.mjs # 假网关
test/login-cli.ts     # 无 UI 设备码登录
test/show-names.mts   # 打印真实目录展示名
test/refresh-cli.ts   # 刷新目录并落盘
test/session-isolation.ts # 真网关会话隔离
test/smoke-in-container.sh # 容器内假网关端到端
```

要求 Node >= 22.6（直接跑 `.ts`），pi >= 1.x。
