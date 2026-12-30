# test/ 目录索引

| 文件 | 什么时候用 |
| --- | --- |
| `selftest.ts` | `npm test`。56 项自检：假 fetch / 假网关 / 注入时钟，**不碰真账号**，CI 门禁 |
| `mock-gateway.mjs` | 假网关 HTTP 服务（凭据→目录→mint→对话→搜索→账单全端点），配合下一条用 |
| `smoke-in-container.sh` | 容器内「假网关 + 真 pi」三条链路端到端：`docker exec pi-dev sh /work/qwenwork-connect/test/smoke-in-container.sh` |
| `login-cli.ts` | 容器/无 UI 环境手跑设备码登录并写 auth.json（pi 原生 `/login qwenwork` 不可用时的替代） |
| `session-isolation.ts` | 真网关取证：同进程两个 pi 会话必须各自 mint T2（pi-web 单进程多会话核心风险，selftest 用假网关证不了） |
| `t7-search-probe.mjs` | 真网关取证：web_search 契约 + 计费归集实验。复跑：`T7_TARGET=pro T7_POLL=5000,30000,60000,120000,180000,240000,300000 node --experimental-strip-types test/t7-search-probe.mjs` |

**已退役的探针**：t6 三件套（限流形状 / 账本线性 / 被拒请求计费）与 refresh-cli、show-names 的结论已全部固化——四条 T6 结论在 `docs/dev-todo.md`，限流/计费口径在 `src/http.ts`/`src/maas.ts`/`src/billing.ts` 注释里。脚本已从仓库删除，需要考古时 `git log --diff-filter=D --name-only -- test/` 找回。
