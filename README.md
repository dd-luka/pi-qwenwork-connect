# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源：设备码登录拿到账号令牌（T1），每个会话向网关开一个桌面会话换 MaaS 令牌（T2），推理走 MaaS 网关的 `/v1/chat/completions`。

注册成 provider `qwenwork`，`/model` 里选 `qwenwork/flash`、`qwenwork/qwen4-max` 这样用。

## 致谢

协议细节与整体实现方式参考了 DSH 插件 **qwenwork-connect**（<https://github.com/AlaIchhe/dsh-qwenwork-connect>），在此致谢其作者。本项目做的是把同一套流程（设备码授权 / PAT 换取 / T1 续期 / 桌面会话 mint / MaaS 流式转发）移植到 pi 的扩展 API（`registerProvider` + `streamSimple`），并针对 pi-web 单进程多会话做了 T2 的会话隔离与有界缓存。

另：网上已有的 `ErkundenSie/pi-qwenwork-provider`（provider id `qwenwork-browser`）走的是**反代官方桌面 App + 复用其 WASM 签名组件**的路线，和本插件是两条不同路子，可以同时装、互不覆盖。

## 安装

pi 和 pi-web 共用同一套扩展：在一边装好，另一边也有。推荐用官方入口（`Settings › Plugins` / `pi install`），这样以后能在同一个页面里更新、禁用、删除。

### A. pi-web（官方默认方式）

1. **设置 › 插件 → 添加插件**
2. 填来源，三选一：
   - `git:https://github.com/dd-luka/pi-qwenwork-connect`（pi 会 clone 到 agent 目录的 `git/github.com/...` 下）
   - `npm:pi-qwenwork-connect`（发布到 npm 之后）
   - `/绝对路径/pi-qwenwork-connect`（本地文件夹；容器里填**容器内**路径）
3. 选 **全局**（所有项目共用）还是**项目**（只在当前项目生效）。项目级的要先点 **信任项目** 才会加载 —— 未信任时插件是装不上去的。
4. **新开会话**，或在已开的会话里点 **重新加载会话** / 发 `/reload`

终端里等价：`pi install git:https://github.com/dd-luka/pi-qwenwork-connect`。
容器里没有 `pi` 的 PATH，命令行装要走镜像内置的那份：

```bash
docker exec pi-web /app/node_modules/.bin/pi install git:https://github.com/dd-luka/pi-qwenwork-connect
```

> 容器部署要点：pi 的 agent 目录必须是挂载卷，否则重启容器全丢。本机的 compose 把宿主机 `/opt/pi-web/data/agent` 挂成容器里的 `/home/node/.pi/agent`，`git:` 方式 clone 下来就落在这个卷里。容器要能访问 github；访问不了就用本地文件夹方式，或直接把目录拷进 `~/.pi/agent/extensions/`（pi 自动发现该目录，见 C）。

### B. 本地 pi 终端

```bash
pi install git:https://github.com/dd-luka/pi-qwenwork-connect
```

### C. 直接拷目录（离线 / 内网机器）

```bash
# 本地 pi
mkdir -p ~/.pi/agent/extensions
cp -R pi-qwenwork-connect ~/.pi/agent/extensions/qwenwork-connect

# pi-web 容器（宿主机执行；容器以 uid 1000 跑，属主要改对）
D=/opt/pi-web/data/agent
cp -a ./pi-qwenwork-connect $D/extensions/ && chown -R 1000:1000 $D/extensions/qwenwork-connect
docker restart pi-web
```

自动发现的扩展能热载（`/reload`），但**不会出现在「设置 › 插件」列表里**，也就享受不到一键更新。

## 第一次使用：从装好到能对话

装完不会自己弹登录，也不会自动多出模型。按这五步走：

1. **让扩展真正加载**：新开一个会话，或在旧会话点 **重新加载会话** / 发 `/reload`。**设置 › 插件** 里它的状态应是 `loaded`（`missing` / `disabled` 就是没进进程）。
   装好后第一次进会话、且还没登录时，插件会自己提示一次登录入口（标记文件 `~/.pi/agent/qwenwork-connect-first-run.json`，只打扰一次）。
   注意「**仅聊天 / Chat only**」这个工具预设**不加载任何扩展** —— 选别的预设，否则插件根本没进进程。
2. **登录**：设置 › 模型 → 找到 **千问办公（qwenwork.cn）** → 点【登录】。全新用户也可以在新会话首页的「开始使用」步骤里直接点它的【登录】（pi-web 会把带 OAuth 的 provider 列成一行）。
3. **复制授权链接**：面板里会给出 `https://gateway.qwenwork.cn/device/selectAccounts?...` 这样一串地址。**容器里没有浏览器**，手动复制到你自己电脑上打开、选账号、授权；页面提示「无法打开客户端」是正常的（回调协议 `qwenwork-cn://` 没人接），插件是轮询设备令牌，不依赖回调。
4. **确认登录到位**：面板显示已登录，或会话里发 `/qwenwork status` / `/qwenwork doctor`（doctor 会现场开一个 MaaS 会话，能打印出 `https://api9...` 就是真通了）。
5. **确认模型出现在选择器里**：登录成功时 pi-web 会把该 provider 的默认模型（我们是 `qwenwork/flash`「标准」）自动设成可用，正常情况下**这一步不用动手**，直接发一句话即可。
   想用上其它档位才需要动手：pi 有个 `enabledModels` 白名单（`~/.pi/agent/settings.json`，UI 上是设置 › 模型的勾选），**没勾选的模型不会出现在模型选择器里**，`/model` 也看不到。

之后每次换模型、看倍率都在模型选择器里，名称后面跟着固定格式的消耗倍率：`千问办公 · 标准 限免`、`千问办公 · 高级 x 1.00`、`Kimi-K3.1-Pro x 2.40`。倍率为 0 写「限免」而不是 x 0.00，其余两位小数；只有网关里叫「标准 / 高级」的两档加站点前缀（`千问办公 · `），别的模型名保持原样。

### 关于「自动触发登录」

做不到，也是刻意的：pi-web 所有会话跑在同一个进程里，扩展在加载时主动弹登录提示会变成「每个会话都弹一次」，而且设备码流程需要人去点链接，弹在错误的会话里反而更乱。所以本插件只把 OAuth provider 注册好，登录入口交给 pi-web 自己的「开始使用 / 设置 › 模型」页面；未登录时的报错文案也直接指向那两个入口。

### 登录的其它途径

- 有浏览器的终端：`/login qwenwork`。**注意这条只在 pi 终端成立** —— pi-web 输入框的内置命令表里没有 `/login`，网页里得走设置 › 模型。
- 容器里没 UI 可用：`node --experimental-strip-types test/login-cli.ts`，它打印授权链接，你在本机浏览器点一下，进程轮询拿 T1 并写进 `auth.json`。
- 完全无人值守：设 `QWENWORK_PAT`（个人访问令牌）跳过设备码。**注意：这条分支只做了单测，没有用真 PAT 实测过。**

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `QWENWORK_GATEWAY` | `https://gateway.qwenwork.cn` | 覆盖网关（联调 / 走代理） |
| `QWENWORK_PAT` | 空 | 免浏览器登录的个人访问令牌 |
| `QWENWORK_BASE_SUFFIX` | 空 | 追加到 mint 返回的 MaaS base_url |
| `QWENWORK_PROTOCOL_OVERRIDE` | 空 | `id=anthropic-messages,...` 强制某些模型走原生协议 |
| `QWENWORK_DEVICE_TYPE` | 按平台推断 | `x-mm-device-type` 头 |
| `QWENWORK_MAX_CACHED_SESSIONS` | 64 | 会话级 T2 缓存条数上限（pi-web 必须有限） |
| `QWENWORK_TIMEOUT_MS` | 30000 | 普通请求超时 |
| `QWENWORK_LOGIN_TIMEOUT_MS` / `QWENWORK_LOGIN_POLL_MS` | 300000 / 2000 | 设备码轮询 |
| `QWENWORK_CATALOG_TTL_MS` | 300000 | 模型目录内存缓存时长 |
| `QWENWORK_CACHE_FILE` | `<agent 目录>/qwenwork-catalog.json` | 目录落盘位置（测试用临时文件覆盖） |
| `QWENWORK_DEBUG` | 关 | `=1` 往 stderr 打脱敏诊断，容器日志可见 |

## 已知坑

1. **别把目录里的 `protocol: anthropic` 直接映射成 `model.api="anthropic-messages"`。** pi 对非 openai 协议会绕过插件的 `streamSimple`，改用 provider 的 `baseUrl`（网关域名）走内置实现，结果 `404 (no body)`。实测 MaaS 域 `api9.qwenwork.cn` 对 `/v1/chat/completions`、`/v1/messages`、`/v1/responses` 都返 200，所以目录统一发 `openai-completions`，想试原生协议请显式设 `QWENWORK_PROTOCOL_OVERRIDE`（**该逃生门未实测**）。
2. T2 有 `ttl_ms` / `expires_at_ms`，插件按 `computeRefreshLeadMs` 提前重开；推理遇 401 会 `refresh: true` 强制重开一次。换了 T1（重新登录）会整片丢掉旧 T2 缓存。
3. 「关掉浏览器页面后任务继续跑」是 pi-web 自身的会话保活，本插件不参与。
4. 目录每天会变，模型数、倍率以 `/qwenwork refresh` 拉到的为准。

## 命令

`/qwenwork`（不带参数 = status）：

- `status` — 已登录与否、缓存里有多少个模型、T2 缓存条数、网关地址
- `refresh` — 清缓存并重新拉模型目录
- `doctor` — 现场 mint 一个 T2，打印 MaaS 地址与会话 id，用来验登录是否真通
- `logout` — 清 T2 缓存（删凭据请用 `/logout qwenwork`）

## 测试

```bash
npm test                     # 17 项自检，打假网关，不碰真账号
node test/show-names.mts         # 看线上目录的展示名与倍率格式（需已登录）
# 真网关会话隔离（需已登录）：
docker exec pi-dev sh -lc 'cd /work/qwenwork-connect && node --experimental-strip-types test/session-isolation.ts'
```

### pi-web 三场景怎么验

pi-web 的 HTTP 入口是 **HTTP Basic，用户名固定 `pi`**（`lib/web-auth.ts` 里的 `PI_WEB_AUTH_USERNAME`），而且 API 请求必须带同源 `Origin` 头，否则 401/403；反复试错会被 `lib/auth-throttle.ts` 限流成 429。

```bash
B=http://127.0.0.1:30141; O="Origin: http://127.0.0.1:30141"
# 1) 新建会话 + 2) 并发多会话：同时发两个，看两个会话文件各自有回复
curl -s -u "pi:$PI_WEB_PASSWORD" -H "$O" -H 'content-type: application/json' -X POST $B/api/agent/new \
  -d '{"cwd":"/home/node/pi-cwd/xxx","type":"prompt","message":"只回复两个字母：AAA","provider":"qwenwork","modelId":"flash"}'
# 3) 空闲回收：闲置超过 PI_WEB_IDLE_TIMEOUT_MS（默认 300s）后再对同一 sessionId 发一轮，
#    能正常回话就说明回收后重建会话 + T2 复用/重 mint 都没问题
curl -s -u "pi:$PI_WEB_PASSWORD" -H "$O" -H 'content-type: application/json' -X POST $B/api/agent/<sessionId> \
  -d '{"type":"prompt","message":"只回复两个字母：R2"}'
```

跑完 `curl $B/api/agent/running` 应为 `"runningSessionIds":[]`；回复文本可在容器内 `/home/node/.pi/agent/sessions/--<cwd>--/<时间戳>_<sessionId>.jsonl` 里核对。

## 模型供应商图标（pi-web 的模型页）

pi-web 在「设置 › 模型」的 provider 列表和模型选择处会画一个图标，认不出的 provider 退化成方框里的首字母（我们这边是个 `Q`）。这个图标**扩展声明不了**，原因在宿主侧：

- pi 的 `ProviderConfig` 里没有 logo/icon 字段（`@earendil-works/pi-coding-agent` 的 `dist/core/extensions/types.d.ts`，字段只有 `name`/`baseUrl`/`apiKey`/`api`/`models`/`oauth`/`headers` 等）；
- pi-web 的 `components/ProviderIcon.tsx` 里 `PROVIDER_ICONS` 是一张写死的常量表，`{ providerId: { symbol, color } }`，symbol 指向 `public/provider-icons.svg` 里的 `<symbol id>`；这张表编译进了客户端 chunk（`/app/.next/static/chunks/app/page-<hash>.js`）。

所以只能给部署补两个只读挂载。仓库里带了做这件事的脚本和素材：

- `assets/qwenwork-256.png` —— 千问办公的官方图标，从本机桌面端 `QwenWorkCN\<版本>\resources\window-icon.ico` 的 256px 帧里取的（商标归阿里所有，只用于本地识别）。
- `tools/pi-web-icon.sh` —— 从容器里抄出 sprite 和 chunk，加一个 `qwenwork` symbol（内嵌上面那张 PNG，保住品牌绿）+ 往 `PROVIDER_ICONS` 里插一条 `qwenwork:{symbol:"qwenwork",color:!0}`，最后打印要加的两行挂载。

在跑 pi-web 容器的那台机器上：

```bash
tools/pi-web-icon.sh pi-web /opt/pi-web/brand
```

把脚本输出的两行加进 compose 的 `volumes`，再 `docker compose up -d`：

```yaml
    volumes:
      - /opt/pi-web/brand/provider-icons.svg:/app/public/provider-icons.svg:ro
      - /opt/pi-web/brand/page.patched.js:/app/.next/static/chunks/app/page-<hash>.js:ro
```

注意两点：**pi-web 升级后 chunk 的哈希名会变**，挂载会指到一个不存在的旧文件（图标退回 `Q`），重跑一次脚本就行；另外别把 provider id 改成 `qwen` 去蹭 pi-web 自带的那个 Qwen 图标——`qwen` 是官方 DashScope provider 的 id，蹭上会跟人家的模型和凭据打架。
## 落盘的东西

- 凭据：pi 的 `auth.json` 里键 `qwenwork`（`{type:"oauth", access, refresh, expires}`）
- 模型目录缓存：`<agent 目录>/qwenwork-catalog.json`
- 日志：插件 `log()` 走 stderr，仅在 `QWENWORK_DEBUG=1` 时输出，内容已脱敏（只到令牌前 12 位哈希）

## 目录结构

```
assets/qwenwork-256.png   千问办公官方图标（pi-web 模型页用）
tools/pi-web-icon.sh      给 pi-web 部署补图标的脚本
index.ts
src/config.ts     # 站点常量与全部可调口径（环境变量覆盖）
src/auth.ts       # 设备码 PKCE、轮询、PAT 换取、T1 续期
src/maas.ts       # 桌面会话 mint / 轮换 / 会话级 T2 缓存 / 请求头
src/catalog.ts    # chat-modes 目录 → pi 模型表（含协议映射）
src/stream.ts     # streamSimple：SSE 转发成 pi 的事件流
src/http.ts       # 带超时的 fetch 封装、错误分类
src/pi-ai.ts      # pi-ai 兼容层的类型与常量
test/selftest.ts  # 17 项自检（假网关）
test/mock-gateway.mjs  # 假网关
test/login-cli.ts # 无 UI 的设备码登录
test/show-names.mts # 打印真实目录里每个模型的展示名（含倍率）
test/refresh-cli.ts    # T1 续期探针
test/session-isolation.ts # 真网关会话隔离
```

要求 Node >= 22.6（直接跑 `.ts`），pi >= 1.x。
