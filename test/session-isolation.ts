/**
 * 真网关的会话隔离探针：同一个进程里两个 pi 会话必须各自 mint 自己的桌面会话。
 * 这是 pi-web 单进程多会话场景的核心风险，selftest 用假网关证不了，只能真跑。
 *
 * 运行（pi-dev 容器内，需已 test/login-cli.ts 登录）：
 *   docker exec pi-dev sh -lc 'cd /work/qwenwork-connect && node --experimental-strip-types test/session-isolation.ts'
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { acquireT2, clearT2Cache, invalidateT2, t2CacheStats } from "../src/maas.ts";
import type { OAuthCredentials } from "../src/types.ts";

const SESSION_A = "isolation-probe-a";
const SESSION_B = "isolation-probe-b";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const file = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");
const store = JSON.parse(readFileSync(file, "utf8")) as Record<string, OAuthCredentials>;
const t1 = store.qwenwork?.access;
assert(t1, `${file} 里没有 qwenwork 的 T1，先跑 test/login-cli.ts`);

async function main(): Promise<void> {
  clearT2Cache();

  const [a, b] = await Promise.all([
    acquireT2({ t1: t1!, sessionId: SESSION_A }),
    acquireT2({ t1: t1!, sessionId: SESSION_B }),
  ]);

  console.log(`A: session=${a.sessionId} token=${a.credentialId} baseUrl=${a.baseUrl}`);
  console.log(`B: session=${b.sessionId} token=${b.credentialId} baseUrl=${b.baseUrl}`);
  assert(a.sessionId !== b.sessionId, "两个 pi 会话共用了同一个桌面会话 id");
  assert(a.access !== b.access, "两个 pi 会话共用了同一个 T2 令牌");
  assert(t2CacheStats().sessions === 2, `缓存应有 2 条，实际 ${t2CacheStats().sessions}`);

  const again = await acquireT2({ t1: t1!, sessionId: SESSION_A });
  assert(again.access === a.access, "同一会话第二次取应命中缓存，不该重新 mint");

  invalidateT2(SESSION_A);
  assert(t2CacheStats().sessions === 1, "invalidateT2 没清掉指定会话");
  clearT2Cache();
  console.log("会话隔离 OK：两个会话各自 mint，缓存命中与失效都按会话走");
}

main().catch((error: unknown) => {
  clearT2Cache();
  console.error("FAIL:", error instanceof Error ? error.message : error);
  process.exit(1);
});
