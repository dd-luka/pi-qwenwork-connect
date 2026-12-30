/**
 * 会话标题同步到千问办公（可选功能，默认关）。
 *
 * 端点与策略对齐 DSH qwenwork-connect 的线上实现（account-runtime.ts）：
 * - 首次上报  POST {gateway}/api/desktop-sessions/report { session_id, session_name, created_at, updated_at }
 *   409 = 服务端已有该会话 → GET {gateway}/api/chat-sessions/{uuid} 取真实 created_at 重报
 * - 已注册后的改名  PATCH {gateway}/api/chat-sessions/{uuid} { name }，404 则回落到上报
 * - 标题规范：控制字符→空格、空白折叠、截 50 码点（服务端上限）
 * 同名去重 + 每会话串行队列；失败静默（只进 debug 日志），不影响推理链路。
 */

import { CONFIG, log } from "./config.ts";
import { QwenError, gatewayHeaders, isRecord, requestJson } from "./http.ts";
import type { FetchLike } from "./types.ts";

const MAX_TITLE_CODE_POINTS = 50;

export function normalizeTitle(raw: string): string {
  const cleaned = Array.from(raw, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? " " : ch;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, MAX_TITLE_CODE_POINTS).join("");
}

/** uuid → 最近一次成功同步的名字（进程内；重启后首个 agent_settled 会重报，服务端幂等） */
const synced = new Map<string, string>();
const inflight = new Map<string, { name: string; task: Promise<boolean> }>();

/** 同名去重缓存必须有界：pi-web 是长期单进程，不能按会话数一直涨 */
function rememberSynced(uuid: string, name: string): void {
  synced.delete(uuid);
  synced.set(uuid, name);
  while (synced.size > CONFIG.maxCachedSessions) {
    const oldest = synced.keys().next().value;
    if (oldest === undefined) break;
    synced.delete(oldest);
  }
}

/** 非 2xx 也拿状态码：requestJson 会把 HTTP 错误包成带 status 的 QwenError */
type Outcome = { status: number; data: unknown };
async function attempt(promise: Promise<{ status: number; data: unknown }>): Promise<Outcome | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof QwenError && typeof error.status === "number") return { status: error.status, data: undefined };
    return null;
  }
}

async function send(options: {
  token: string;
  sessionUuid: string;
  name: string;
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  const { token, sessionUuid, name, fetchImpl } = options;
  const headers = gatewayHeaders({ token, json: true });
  const chatSession = `${CONFIG.gateway}/api/chat-sessions/${encodeURIComponent(sessionUuid)}`;
  const report = (createdAt: string) =>
    attempt(
      requestJson(
        "title-report",
        `${CONFIG.gateway}/api/desktop-sessions/report`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ session_id: sessionUuid, session_name: name, created_at: createdAt, updated_at: new Date().toISOString() }),
        },
        { fetchImpl },
      ),
    );
  const patch = () => attempt(requestJson("title-patch", chatSession, { method: "PATCH", headers, body: JSON.stringify({ name }) }, { fetchImpl }));
  const read = () => attempt(requestJson("title-get", chatSession, { headers }, { fetchImpl }));

  let result = synced.has(sessionUuid) ? await patch() : null;
  if (result === null || result.status === 404) {
    const createdAt = new Date().toISOString();
    result = await report(createdAt);
    if (result?.status === 409) {
      const existing = await read();
      const root = isRecord(existing?.data) ? existing.data : null;
      const record = isRecord(root?.data) ? root.data : root;
      const realCreated = record?.created_at;
      if (existing === null || record?.id !== sessionUuid || typeof realCreated !== "string") return false;
      result = await report(realCreated);
    }
  }
  const ok = result !== null && result.status >= 200 && result.status < 300;
  if (ok) rememberSynced(sessionUuid, name);
  else log("titlesync", `未同步 status=${result?.status ?? "network"}`);
  return ok;
}

export async function syncSessionTitle(options: {
  token: string;
  sessionUuid: string;
  name: string;
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  const name = normalizeTitle(options.name);
  if (name === "") return false;
  const uuid = options.sessionUuid;
  if (synced.get(uuid) === name) return true;
  const pending = inflight.get(uuid);
  if (pending !== undefined && pending.name === name) return pending.task;
  const previous = pending?.task ?? Promise.resolve(true);
  const task = previous
    .then(() => send(options))
    .catch((error) => {
      log("titlesync", error instanceof Error ? error.message : String(error));
      return false;
    })
    .finally(() => {
      if (inflight.get(uuid)?.task === task) inflight.delete(uuid);
    });
  inflight.set(uuid, { name, task });
  return task;
}
