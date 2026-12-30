# 技术细节

> 「已探明细节」汇总自原 `official-request-headers.md` 与 `native-oauth-channel.md`（取证基准：桌面端 2.10.0-26122901，2026-12-29/30 核验）。用户向内容见 [README](../README.md)。

## 一、技术架构

三条链路（`index.ts` 注册为 provider `qwenwork`）：

1. **登录拿 T1**（`src/auth.ts`）：设备码 + PKCE 轮询，或 `personalAccessToken` 换取。T1 由 pi 的凭据存储持有（auth.json），`oauth.refreshToken` 负责续期。
2. **每会话开桌面会话换 T2**（`src/maas.ts`）：`POST /api/desktop-sessions` mint 一条 MaaS 桌面会话令牌；缓存键 = pi 会话 id（pi-web 单进程多会话必须隔离），条数受 `maxCachedSessions` 有界；T2 401 时轮换复用。
3. **推理**（`src/stream.ts`）：不改协议，改写 model 的 `baseUrl/apiKey/headers` 后委托宿主 `@earendil-works/pi-ai` 的 `openai-completions` 实现。目录里 `protocol:"anthropic"` **不能**映射成 `anthropic-messages`——pi 对非 openai 协议会绕开 `streamSimple` 直连 provider baseUrl，结果 `404 (no body)`；原生协议是显式逃生门（`protocolOverride`，未实测）。

横切件：

- **限流闸门**：键 = T1 credentialId + 模型 id（`rateLimitKey`），撞 429 后同「账号+模型」的后续请求对齐到放行时刻（≤150ms 抖动）；未吐字时最多 `rateLimitMaxRetries` 次按 429 body 里的 `retry_after` 退避重发（`src/http.ts` `parseRateLimit`，注意 JSON 嵌套时引号转义 `\"retry_after\"`）。报错文案刻意只写「限流（rate limit）」——`quota exceeded` 会命中 pi 的 NON_RETRYABLE 表，让 agent 层放弃兜底。
- **计费状态栏**（`src/billing.ts`，含原 balance.ts）：`usage.cost` 是倍率估算（基准 x1 = 输入 200 / 输出 800 / 缓存读 4 积分每百万 token）；真实扣费按轮账本 `details`，靠 `x-mm-client-request-id`（= turnId）归集，轮次结束后 5s→30s→60s→120s 有界重试，只查未结算 id，并发 4，401/403/429 暂停该会话 60s 不丢 id。
- **模型目录**（`src/catalog.ts`）：`/api/desktop/chat-modes` → pi 模型表；倍率 0 显示「限免」；思考档映射取目录自带 `thinking_policy.levels`。
- **云端联网搜索**（`src/search.ts`，默认关）：`POST {maasBase}/v1/tools/web-search`，T2 鉴权 + MaaS 归因头，契约取证自 DSH 线上实现（query 截 70 码点、count 按 10 分页 10–50、recency 只认 day/week/month）。两条红线：搜索用**独立 requestId**（真网关实测 2027-01，t7-search-probe 轮询至 5min：共用 turnId 服务端也不把搜索归集进轮次账、搜索 id 不落按轮账本且余额差恰等于纯 chat——搜索计费若有也是滞后/批量结算，状态栏不显示）；搜索 401 = **T2 被拒**不是 T1 失效（重签一次再报）。不选 chat+搜索参数的路线：嵌套 LLM 双份配额双份延迟，且把一手来源换成二手结论（评估见 dev 记录）。
- **设置页**（`src/settings.ts` 数据层+TUI 组件 + `web/config.js` 卡片）：`/qwenwork config` 打开 `ctx.ui.custom`，同步段发 `pi-web/v1/claim-ui { placement:"panel" }`，pi-web 画成右侧面板 tab（ADR 0008 命令卡），卡片失败自动落 TUI 兜底；写盘在 settings.ts，快照不带 PAT 明文（PAT 不进设置页，只认文件/环境变量）。
- **会话标题同步**（`src/titlesync.ts`，默认关）：开启 `titleSync` 后把会话名同步到千问办公（服务端账单/会话列表展示用），**只传标题不传推理内容**；隐私闸门 `hasT2` 限定只上报跑过推理的会话。钩子：`session_info_changed`（/name 改名）+ `agent_settled`（兕底首报，未命名回落首条用户消息）。协议：首报 `POST /api/desktop-sessions/report {session_id, session_name, created_at, updated_at}`，409 = 服务端已有该会话 → `GET /api/chat-sessions/{uuid}` 取真实 `created_at` 重报；已注册后改名 `PATCH /api/chat-sessions/{uuid} {name}`，404 回落重报。标题规范化：控制字符→空格、空白折叠、截 50 码点（服务端上限）；进程内同名去重 + 每会话串行队列，失败静默进 debug 日志。

## 二、配置指南

优先级：**环境变量 > `<agent 目录>/qwenwork.json` > 默认值**。`agentDir` 跟 pi 一致（`PI_CODING_AGENT_DIR` 优先）。配置文件由 `/qwenwork config` 写出（含 PAT，权限 0600），也可手改；写后 `reloadFileConfig()` 即生效，例外：`gateway` 在 provider 注册时读一次，改了要重启会话进程。

| 键 | 环境变量 | 默认 | 设置页 | 说明 |
| --- | --- | --- | --- | --- |
| `gateway` | `QWENWORK_GATEWAY` | `https://gateway.qwenwork.cn` | ✗ | 联调 / 代理；改后需重启 |
| `personalAccessToken` | `QWENWORK_PAT` | 空 | ✗ | 免浏览器登录（不进设置页，写文件/环境变量）；**未用真 PAT 实测过** |
| `baseSuffix` | `QWENWORK_BASE_SUFFIX` | 空 | ✗ | 追加到 mint 返回的 MaaS base_url |
| `protocolOverride` | `QWENWORK_PROTOCOL_OVERRIDE` | 空 | ✗ | `id=anthropic-messages,...`；逃生门未实测 |
| `deviceType` | `QWENWORK_DEVICE_TYPE` | `windows` | ✗ | `x-mm-device-type` 头 |
| `maxCachedSessions` | `QWENWORK_MAX_CACHED_SESSIONS` | 64 | ✓ | T2 与积分状态缓存上限 |
| `requestTimeoutMs` | `QWENWORK_TIMEOUT_MS` | 30000 | ✓ | 普通请求 / 目录 / 轮询超时 |
| `loginTimeoutMs` | `QWENWORK_LOGIN_TIMEOUT_MS` | 300000 | ✗ | 设备码整体等待（不进设置页） |
| `loginPollIntervalMs` | `QWENWORK_LOGIN_POLL_MS` | 2000 | ✗ | 设备码轮询间隔（不进设置页） |
| `catalogTtlMs` | `QWENWORK_CATALOG_TTL_MS` | 300000 | ✗ | 目录内存缓存时长 |
| `rateLimitMaxRetries` | `QWENWORK_RATE_LIMIT_RETRIES` | 3 | ✓ | 429 重试次数，0=关 |
| `rateLimitMaxWaitMs` | `QWENWORK_RATE_LIMIT_MAX_WAIT_MS` | 60000 | ✓ | 单次退避封顶 |
| `debug` | `QWENWORK_DEBUG` | 关 | ✓ | stderr 脱敏诊断日志 |
| `webSearch` | `QWENWORK_WEB_SEARCH` | 关 | ✓ | `web_search` 工具：开启后仅在当前模型属千问办公时激活声明（工具恒注册、`defaultActive:false`，不覆盖用户 /tools 选择） |
| `webSearchMinIntervalMs` | `QWENWORK_SEARCH_MIN_INTERVAL_MS` | 0 | ✓ | 相邻搜索最小发送间隔（进程全局错峰，防同账号 429）；其它搜索参数（单请求 20s、总预算 25s、429 重试 1 次、401 重签 1 次）写死对齐 DSH 默认值 |
| `titleSync` | `QWENWORK_TITLE_SYNC` | 关 | ✓ | 会话标题同步到千问办公；仅上报跑过推理的会话，只传标题 |
| — | `QWENWORK_CACHE_FILE` | `<agent>/qwenwork-catalog.json` | ✗ | 目录落盘位置，仅测试隔离用 |

站点常量（clientId、appVersion 三元组、端点表）固定伪装官方 Windows 客户端，写死在 `src/config.ts` 的 `SITE` / `PATHS`，不开放配置。测试注入缝：`overrideConfig(key, value|null)` 钉住任一 CONFIG 键（selftest 在用）。

## 三、待解决问题

1. **原生 OAuth 通道**：设计稿完成、代码未动（协议事实与实测见 §四.2，实施改动面见彼节末）。落地前默认仍是 device-flow。
2. **动态注册** `/oauth2/register` 是否允许第三方客户端——未跑；现方案直接用官方 `client_id`，不需要。
3. **国际站 qwenwork.ai**：discovery 与常量已对齐，未做真实授权往返；请求头文档除域名外按与国内站同源假设处理，未单独核验。
4. **redirect 白名单收紧风险**：授权站当前只认 `127.0.0.1:<任意端口>`；若收紧，插件端口应可配置以便避让。
5. **企业身份的行为差异**：`account-context` 的逐字段差异已探明（§四.2），但企业身份下模型目录与 `/api/v2/quota/usage` 的行为未测；`src/auth.ts` 目前只存 `teamId`，未解析企业票的 `biz_team_id` claims。
6. **`app-mode` 运行时取值**：官方随选中模式变化，插件固定 `standard`；是否影响服务端分流未验证。
7. **桌面端版本漂移**：请求头版本三元组与端点取证自 2.10.0-26122901，客户端升级后需重新核对（复查方法见 §四.1 末）。

## 四、已探明细节

### 1. 官方客户端请求头（`official-request-headers.md`，asar 反解 + 2026-12-29 核验）

**网关通用头**（`getQwenWorkClientHeaders()`，偏移 ~279505375）：

| 头 | 官方取值 | 实测值 |
| --- | --- | --- |
| `User-Agent` | `qoderwork/${app.getVersion()}` | `qoderwork/2.10.0` |
| `X-QwenWork-Version` | asar 内 `package.json` version（`name=qwen-work-cn`） | `2.10.0` |
| `X-QwenWork-Release-Version` | `qoderworkUpgradeVersion` → 回退运行目录名 → `app.getVersion()` | `2.10.0-26122901` |
| `X-QwenWork-Build` | release 取 `-` 后整数 | `26122901` |
| `X-QwenWork-Platform` | 显式枚举 `openharmony\|win32\|darwin\|linux`（非 `process.platform` 直传，**Windows 发 `win32` 不是 `windows`**） | `win32` |
| `X-QwenWork-Arch` | `process.arch` | `x64` |
| `X-QwenWork-Channel` | 写死 `stable`（`ln = "stable"`） | `stable` |
| `X-QwenWork-App-Mode` | `AppProfile.appModeId`，回退常量 `standard` | `standard` |
| `X-QwenWork-Project-Env` | 仅 `QODER_ENV=test` 时发 | 不发 |

**MaaS 归因头**（偏移 ~284408195 / ~294115867）：`x-session-id` 引擎会话；`x-mm-client-request-id` = 轮次 turnId（**服务端按它归集计费与日志，账单查询依赖此值**）；`x-mm-client-trace-id` 每轮 32 位小写 hex（OTel trace-id 或 `randomUUID()` 去横杠）；`x-mm-client-request-source: qwenwork_desktop`；`x-mm-device-type` 枚举 `windows|macos|linux|unknown`（**与 `X-QwenWork-Platform` 是两套取值，别混用**）；`x-mm-request-set` 桌面端不发；`x-mm-client-request-task-type: prompt_suggestion` 仅辅助请求。

**其他场景头**（择要）：写操作带 `Idempotency-Key`；通用 API 带 `X-Request-Id: randomUUID()`；反馈/上传用 `X-QwenWork-Access-Token`；媒体生成 UA 换 `QwenWork/media-generation` 且带 `X-Agent-Skills: qwenwork-router`；网关分析头组默认关闭；MCP 透传白名单硬限制 ≤10 头 / 单值 ≤512B / 快照 ≤8KB。全量扫描 **0 命中**因此插件也不发的：`x-client-source`、`x-device-id`。

**与本插件差异**：逐头一致，差异均为刻意固定——platform 固定 `win32`、arch 固定 `x64`、deviceType 固定 `windows`（协议取自 Windows 官方客户端，不随宿主系统；`deviceType` 可覆盖）；`app-mode` 运行时随模式变化的部分未实现；账单接口另有 `QwenWork/<版本> (Windows; x64)` UA（已固定对齐）。

**复查方法**：asar 偏移 4 读目录 pickle 大小，偏移 12 起括号配对取目录 JSON（首字节是填充）；数据区基址 = 8 + pickle 大小，用 `package.json` 的 `integrity.hash` SHA-256 验证；常量在 `out/main/chunks/constants-*.js`（CommonJS，无 export 语句，按 `exports.<短名>` 反查）。

### 2. 原生 OAuth 通道（`native-oauth-channel.md`，设计稿未实施；桌面端 2.10.0 个人版已改走此通道，device-flow 仍是旗舰 realm 唯一入口）

**端点与常量**（授权服务器 Ory Hydra，两站对称）：`client_id: qwenwork-desktop-app`（公开客户端，与 device-flow 的站点 UUID **互不通用**，送错即 `invalid_client`）；`scope: openid offline_access qwen_work`（discovery 不列 `qwen_work` 但实测接受，加 `mcp` → `invalid_scope`）；`GET {origin}/.well-known/openid-configuration`（**仅授权站有，网关 404**）；授权 `/oauth2/auth`；换票/续期 `POST {origin}/auth/oauth/token`；回调 `http://127.0.0.1:<port>/oauth/callback`。

**流程**：discovery 校验（issuer 必须 https、origin 白名单、`pathname==="/"`、`authorization_endpoint` 同 origin 且路径 `/oauth2/auth`，任一不符即失败）→ PKCE S256（verifier 48B/state 32B base64url，一律纯随机 state）→ 127.0.0.1 端口 0 loopback（Host 校验、URL ≤8192、code ≤4096、`state` timingSafeEqual、二次回调 409、总超时 5 分钟）→ **表单**换票（`grant_type=authorization_code`，JSON body 报 `The POST body can not be empty`）→ 续期带**签发时的** client_id（丢了按 `INVALID_GRANT`）。native access_token 直接 `Bearer` 打网关适配器端点即可，无需 `X-QwenWork-*` 头。

**实测结论**（2026-12-29 两次真授权采集，票已 revoke）：

| 项 | 结果 |
| --- | --- |
| 有效期 | `expires_in 604800`（7 天）；access HS256 JWT、id_token RS256（1h）、refresh 不透明串 `ory_rt_` 前缀；无 `refresh_token_expires_in` |
| refresh 轮换 | 每次刷新发新 rt，**旧票不作废**（Hydra 未开 one-time-use） |
| redirect 白名单 | 仅 `http://127.0.0.1:<任意端口>/oauth/callback`；拒 `localhost`/`[::1]`/`0.0.0.0`/改路径/带 query/公网 https/自定义协议 |
| 授权参数 | 缺 `code_challenge` 仍放行（授权阶段不校验 PKCE）；缺 `state` → `invalid_state`；`response_type=code id_token` 不支持 |
| 安全因子 | 全程不带 `umid_token`/`x-mini_wua`，不被拒 |
| 通道序列化 | native 端点只吃表单，device `/api/v1/deviceToken/refresh` 只吃 JSON——两通道不能共用 |
| 通道互通 | native rt 送 device 端点 → 200 拿到 device_token（多 `expires_at/created_at`）；反向也通；device rt 二次送 device 端点 → 400。**未公开的兼容，只可作降级不可当契约** |
| 吊销 | `POST {origin}/oauth2/revoke`（`token_type_hint=refresh_token`）200 后 refresh 立即 `invalid_grant`，已发 access 到期前仍可用 |

**身份维度（个人 vs 企业）**：`GET /api/v1/adapter/auth/identities` 给列表；**无席位不拦登录也不拦切换**，席位问题只体现在 `account-context`（`quota.remaining=0`、`exceeded:true`、plan 落 `subscription-cn-free`、page 配额减半、`data_sharing` 键消失，约 31 处 diff）。企业票多出 `biz_org_id`/`biz_team_id`（字段名注意，`src/auth.ts` 现只存 `teamId`）/`is_biz` 等 claims；**`sub` 随身份变**，凭据主键不能只认 `sub`；切身份走 `?target=biz&team_id`（表单）或 `POST /api/v1/adapter/auth/switch`（JSON），**switch 不发新 rt**，继续用旧票刷新即可；授权页选企业与登录后切换拿到的票形状不完全一致（673/13 与 832/16 claims），勿按长度/claim 集合做假设；`/api/v3/user/status` 不能判席位（两身份返回相同）。UI 若做身份切换：`status!=='active'` 只标「不可用」并解释 `has_pending_seat_request`。

**设计决策**：默认仍 device-flow，新通道走开关 + `auto` 降级；不伪装 realm/protocol（native 凭据自描述 `protocol:'native-oauth'`）；用 loopback 不用自定义协议（防火墙拦监听端口时落回 device-flow）；只支持个人身份起步；不做 web-identity 注册（`_refreshViaWebIdentity` 最终落同一表单请求）；不伪造安全因子；换票不带网关客户端头。

**实施改动面**：`config.ts` 加 native 站点常量；新 `native-oauth.ts`（`createNativeLoginSession` + `refreshNativeOAuthToken`）；`types.ts` 凭据加 `protocol/authOrigin/oauthClientId`（缺省视为 device-token）；`index.ts` 登录按开关分派、刷新按 `credential.protocol` 分派；验收单测见设计稿 §8（discovery 逐条拒、PKCE/state、表单换票、刷新分派、device 凭据兼容回归）。

[返回首页](../README.md)
