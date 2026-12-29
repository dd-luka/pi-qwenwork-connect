# pi-qwenwork-connect

把**千问办公国内站（QwenWork）**接成 [pi](https://github.com/earendil-works/pi) / [pi-web](https://github.com/agegr/pi-web) 的模型来源：设备码登录拿到账号令牌（T1），每个会话向网关开一个桌面会话换 MaaS 令牌（T2），推理走 MaaS 网关的 `/v1/chat/completions`。

注册成 provider `qwenwork`，`/model` 里选 `qwenwork/flash`、`qwenwork/qwen4-max` 这样用。

## 致谢

协议细节与整体实现方式参考了 DSH 插件 **[qwenwork-connect](https://github.com/AlaIchhe/dsh-qwenwork-connect)**，在此致谢其作者。
本项目做的是把同一套流程（设备码授权 / PAT 换取 / T1 续期 / 桌面会话 mint / MaaS 流式转发）移植到 pi 的扩展 API（`registerProvider` + `streamSimple`），并针对 pi-web 单进程多会话做了 T2 的会话隔离与有界缓存。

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
2. **登录**：设置 › 模型 → 左下角 **【+ 添加 Provider】** → 在 OAuth 列表里选 **千问办公（qwenwork.cn）** → 点【登录】。
   别在左侧那一列里找它 —— 那一列只列**已经有凭证**的 provider。还没登录时千问办公一定不在那里：没登录 → 拉不到模型目录 → 该 provider 零模型 → 面板把它收进【+ 添加 Provider】。新会话首页的「开始使用」步骤里也有同一个登录入口（这条未在 1.12.0 上实测）。
3. **复制授权链接**：面板里会给出 `https://gateway.qwenwork.cn/device/selectAccounts?...` 这样一串地址。**容器里没有浏览器**，手动复制到你自己电脑上打开、选账号、授权；页面提示「无法打开客户端」是正常的（回调协议 `qwenwork-cn://` 没人接），插件是轮询设备令牌，不依赖回调。
4. **确认登录到位**：面板显示已登录，或会话里发 `/qwenwork status` / `/qwenwork doctor`（doctor 会现场开一个 MaaS 会话，能打印出 `https://api9...` 就是真通了）。
5. **确认模型出现在选择器里**：登录成功时 pi-web 会把该 provider 的默认模型（我们是 `qwenwork/flash`「标准」）自动设成可用，正常情况下**这一步不用动手**，直接发一句话即可。
   想用上其它档位才需要动手：pi 有个 `enabledModels` 白名单（`~/.pi/agent/settings.json`，UI 上是设置 › 模型的勾选），**没勾选的模型不会出现在模型选择器里**，`/model` 也看不到。

之后每次换模型、看倍率都在模型选择器里，名称后面跟着固定格式的消耗倍率：`千问办公 · 标准 限免`、`千问办公 · 高级 x 1.00`、`Kimi-K3.1-Pro x 2.40`。倍率为 0 写「限免」而不是 x 0.00，其余两位小数；只有网关里叫「标准 / 高级」的两档加站点前缀（`千问办公 · `），别的模型名保持原样。

### 登录的其它途径

- 有浏览器的终端：`/login qwenwork`。**注意这条只在 pi 终端成立** —— pi-web 输入框的内置命令表里没有 `/login`，网页里得走设置 › 模型 →【+ 添加 Provider】。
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

2. **pi-web 的模型供应商图标不是插件能控制的东西。** pi 的 `ProviderConfig` 没有 logo 字段，pi-web 的 `PROVIDER_ICONS` 又是一张编译进静态 chunk 的常量表，认不出的 id 一律退化成方框首字母（`qwenwork` 显示成 `Q`）。想要真实图标只能改 pi-web（上游 PR），本仓库不提供改部署文件的补丁做法。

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

## 目录结构

```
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
