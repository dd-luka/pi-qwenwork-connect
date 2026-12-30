/**
 * qwenwork-connect —— 在 pi / pi-web 里用千问办公（qwenwork.cn）账号跑模型。
 *
 * 三条链路：设备码或 PAT 换 T1（src/auth.ts）→ 每个 pi 会话开一条 MaaS 桌面会话拿 T2（src/maas.ts）
 * → 推理委托给 pi-ai 内置协议实现（src/stream.ts）。模型目录来自网关（src/catalog.ts）。
 */

import { cachedModels, fetchCatalog, resetCatalogCache, toProviderModels } from "./src/catalog.ts";
import { CONFIG, PROVIDER_ID, log } from "./src/config.ts";
import { FIELDS, resetDefaults, SettingsPanel, setValue, snapshot, settingsFilePath } from "./src/settings.ts";
import { QwenError, parseRateLimit, redact } from "./src/http.ts";
import { acquireT2, beginTurn, clearT2Cache, drainTurnRequestIds, normalizeDesktopSessionUuid, t2CacheStats } from "./src/maas.ts";
import { exchangePat, loginWithDeviceCode, refreshT1 } from "./src/auth.ts";
import { hintFirstRun } from "./src/first-run.ts";
import { fetchBalance, TURN_POLL_OFFSETS_MS, composeBalanceStatus, fetchTurnCredits } from "./src/billing.ts";
import { syncSessionTitle } from "./src/titlesync.ts";
import { runWebSearch, webSearchResultText } from "./src/search.ts";
import { streamQwenwork } from "./src/stream.ts";
import type { ExtensionAPI, ExtensionContext } from "./src/types.ts";

/**
 * 上报用的会话标题：/name 显式命名优先，否则回落首条用户消息——
 * pi/pi-web 界面显示的正是这个回落标题，getSessionName 只有 /name 过才有值。
 */
export function sessionTitleOf(sm: unknown): string | undefined {
  const mgr = sm as { getSessionName?(): string | undefined; getEntries?(): unknown[] } | undefined;
  const name = mgr?.getSessionName?.();
  if (name !== undefined && name !== "") return name;
  for (const raw of mgr?.getEntries?.() ?? []) {
    const entry = raw as { type?: string; message?: { role?: string; content?: unknown } };
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const c = entry.message.content;
    const text = typeof c === "string"
      ? c
      : Array.isArray(c)
        ? c.map((b) => ((b as { type?: string })?.type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join(" ")
        : "";
    if (text.trim() !== "") return text.trim();
  }
  return undefined;
}

/** 隐私闸门：会话历史里确实有千问推理记录才上报（不依赖进程内 T2 缓存，重启/老会话也能补报） */
export function hasQwenInference(sm: unknown): boolean {
  const entries = (sm as { getEntries?(): unknown[] } | undefined)?.getEntries?.() ?? [];
  return entries.some((raw) => {
    const entry = raw as { type?: string; message?: { role?: string; provider?: string } };
    return entry?.type === "message" && entry.message?.role === "assistant" && entry.message?.provider === PROVIDER_ID;
  });
}

async function readT1(ctx: { modelRegistry?: unknown }): Promise<string> {
  const registry = ctx.modelRegistry as { getApiKeyForProvider?(p: string): Promise<string | undefined> };
  const key = await registry?.getApiKeyForProvider?.(PROVIDER_ID);
  if (typeof key !== "string" || key === "") {
    throw new QwenError(
      "not_authenticated",
      "未登录：终端里执行 /login qwenwork；pi-web 里到「设置 › 模型 → 千问办公 → 登录」，或设 QWENWORK_PAT。",
    );
  }
  return key;
}

const say = (ctx: unknown, text: string): void => {
  const ui = (ctx as { ui?: { notify?(m: string, t?: string): void } }).ui;
  if (ui?.notify !== undefined) ui.notify(text, "info");
  else process.stdout.write(`qwenwork: ${text}\n`);
  log("command", text);
};

const describeError = (error: unknown): string =>
  error instanceof QwenError ? `${error.code}: ${error.message}` : redact(String(error), 300);

/** 回执里只出现界面上的中文 label，不把英文键名拍给用户 */
const labelOf = (key: string): string => FIELDS.find((f) => f.key === key)?.label ?? key;

/**
 * web_search 工具声明的激活同步：开关开 且 当前模型属千问办公才进 active set。
 * 工具本身恒注册（pi 不能注销工具，defaultActive:false 保证关着时模型看不到声明）。
 * shortcut: setActiveTools 只动本会话；pi-web 其它活跃会话等各自 session_start 生效。
 */
function syncWebSearchTool(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const want =
    CONFIG.webSearch && (ctx.model as { provider?: string } | undefined)?.provider === PROVIDER_ID;
  const active = pi.getActiveTools();
  const kept = active.filter((name) => name !== "web_search"); // 只动自己的键，别覆盖用户的 /tools 选择
  const next = want ? [...kept, "web_search"] : kept;
  if (next.length !== active.length) pi.setActiveTools(next);
}

/**
 * 重查轮次拖一点随机偏移：同一账号的多个会话可能几乎同时结算，重试时间点不要完全对齐。
 * 首轮（5s）不拖，保持“轮次刚结束就尽快拿到上轮消耗”。查账走站点配额，不占大模型的 12 次/分钟窗口。
 */
const jitter = (ms: number): number => ms + Math.floor(Math.random() * Math.min(5_000, ms * 0.2));

/** 查账被 429：服务端给了 retry_after 就听它的，否则沿用 60s 暂停 */
const billingBackoffMs = (error: unknown): number => {
  const hint = parseRateLimit(describeError(error))?.retryAfterMs;
  return hint === null || hint === undefined ? 60_000 : Math.min(Math.max(hint, 5_000), 120_000);
};

export interface ActivateDeps {
  /** 测试注入：默认 setTimeout(...).unref() */
  setTimer?(fn: () => void, ms: number): void;
  now?(): number;
}

/**
 * 设置页：pi-web 里是右侧面板 tab（ADR 0008 命令卡，claim 只在 custom 工厂同步段发），
 * pi CLI / 卡片加载失败时落到同款 TUI 表单。即时保存：每项校验过就写 qwenwork.json 并生效。
 */
async function openSettings(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const ui = ctx.ui as
    | {
        custom?(factory: (tui: { requestRender(): void }, theme: never, kb: never, done: (value?: unknown) => void) => unknown): Promise<unknown>;
        input?(title: string, placeholder?: string): Promise<string | undefined>;
      }
    | undefined;
  if (typeof ui?.custom !== "function") {
    return say(ctx, `当前界面不支持设置页，请直接编辑 ${settingsFilePath()}（保存即生效）。`);
  }
  let notice: string | undefined;
  let requestRender: (() => void) | null = null;
  /** 卡片动作里的网络活是异步的：完成后更新 notice 再推一次 props */
  const runAction = (id: string): void => {
    const settle = (text: string): void => {
      notice = text;
      requestRender?.();
    };
    if (id === "clearT2") {
      clearT2Cache();
      return settle("已清除 T2 缓存");
    }
    if (id === "reset") {
      return settle(resetDefaults() ?? "已恢复默认（PAT 保留）");
    }
    if (id === "refresh") {
      notice = "刷新中…";
      requestRender?.();
      void readT1(ctx)
        .then(async (token) => {
          resetCatalogCache();
          clearT2Cache();
          const snapshotOfModels = await fetchCatalog({ token, force: true });
          settle(`已刷新模型目录：${snapshotOfModels.models.length} 个`);
        })
        .catch((error: unknown) => settle(describeError(error)));
      return;
    }
    settle(`未知动作 ${id}`);
  };
  const handle = (message: { type?: string; key?: string; value?: unknown; action?: string }): void => {
    if (message.type === "set" && message.key !== undefined) {
      notice = setValue(message.key, message.value) ?? `已保存「${labelOf(message.key)}」`;
      if (message.key === "webSearch") syncWebSearchTool(pi, ctx); // 保存即生效，不等新会话
    } else if (message.type === "action" && message.action !== undefined) {
      return runAction(message.action);
    } else notice = "未知的卡片消息";
    requestRender?.();
  };
  await ui.custom((tui, theme, _kb, done) => {
    requestRender = () => tui.requestRender();
    const events = pi.events as { emit?(channel: string, payload: unknown): void } | undefined;
    events?.emit?.("pi-web/v1/claim-ui", {
      entry: "./web/config.js",
      placement: "panel",
      props: () => snapshot(notice),
      onMessage: (message: Parameters<typeof handle>[0]) => handle(message),
    });
    return new SettingsPanel({
      theme: theme as never,
      onSet: (key, raw) => {
        const error = setValue(key, raw);
        notice = error ?? `已保存「${labelOf(key)}」`;
        if (key === "webSearch") syncWebSearchTool(pi, ctx);
        return error;
      },
      onAction: runAction,
      onClose: () => done(),
      requestRender: () => tui.requestRender(),
    });
  });
  requestRender = null;
}

export default function activate(pi: ExtensionAPI, deps: ActivateDeps = {}): void {
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref();
    });
  const initialModels = toProviderModels(cachedModels());
  log("registerProvider", PROVIDER_ID, `models=${initialModels.length}`, `gateway=${CONFIG.gateway}`);
  pi.registerProvider(PROVIDER_ID, {
    name: "千问办公",
    baseUrl: CONFIG.gateway,
    // provider 级 api 用 pi-ai 已知的协议名；自定义 streamSimple 会覆盖内置实现
    api: "openai-completions",
    models: initialModels,
    getDefaultModelId: () => cachedModels().find((m) => m.isDefault)?.id ?? cachedModels()[0]?.id,
    oauth: {
      name: "千问办公（qwenwork.cn）",
      async login(callbacks) {
        let credential;
        if (CONFIG.personalAccessToken) {
          callbacks.onProgress?.("用 QWENWORK_PAT 换取访问令牌…");
          credential = await exchangePat({ personalToken: CONFIG.personalAccessToken, signal: callbacks.signal });
        } else {
          credential = await loginWithDeviceCode(callbacks);
        }
        callbacks.onProgress?.("已登录。设置：/qwenwork config（网页里在右侧面板打开）");
        await fetchCatalog({ token: credential.access, force: true, signal: callbacks.signal }).catch((error: unknown) =>
          log("目录预热失败，稍后 /qwenwork refresh", describeError(error)),
        );
        return credential;
      },
      async refreshToken(credential, signal) {
        if (typeof credential.refresh === "string" && credential.refresh !== "") {
          return await refreshT1({ credential, signal });
        }
        if (CONFIG.personalAccessToken) {
          return await exchangePat({ personalToken: CONFIG.personalAccessToken, signal });
        }
        throw new QwenError("not_authenticated", "凭据不可续期，请重新 /login qwenwork。");
      },
      getApiKey: (credential) => credential.access,
    },
    async refreshModels(ctx) {
      const credential = ctx.credential;
      log(
        "refreshModels",
        `cred=${credential?.type ?? "none"}`,
        `allowNetwork=${ctx.allowNetwork}`,
        `force=${ctx.force === true}`,
      );
      // pi 存两种凭据：/login 走 oauth（access=T1），`pi auth login --api-key` 走 api_key（key=T1）
      const t1 =
        credential?.type === "oauth" ? credential.access : credential?.type === "api_key" ? credential.key : undefined;
      if (typeof t1 !== "string" || t1 === "") {
        throw new QwenError(
          "not_authenticated",
          "先登录再取模型目录：终端 /login qwenwork；pi-web 走「设置 › 模型 → 千问办公 → 登录」。",
        );
      }
      // shortcut: 不把目录写回 pi 的 models store（publish 语义未定）；每次启动重新拉一次
      if (ctx.allowNetwork === false) return toProviderModels(cachedModels());
      const snapshot = await fetchCatalog({ token: t1, force: ctx.force === true, signal: ctx.signal });
      log("refreshModels ok", `models=${snapshot.models.length}`, `source=${snapshot.source}`);
      return toProviderModels(snapshot.models);
    },
    streamSimple: streamQwenwork,
  });

  // 云端联网搜索（涉隐私，默认关）：模型侧契约是普通 function tool，
  // 调用转化在 src/search.ts（T2 鉴权打 MaaS 搜索端点），不碰推理链路。
  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "web_search",
      label: "联网搜索",
      description: "搜索互联网获取实时信息（千问办公云端搜索），返回带 URL 的来源列表",
      promptSnippet: "联网搜索，返回带 URL 的来源列表",
      promptGuidelines: ["Use web_search when the answer needs current, recent or online information."],
      defaultActive: false,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索词（前 70 字有效）" },
          max_results: { type: "integer", minimum: 1, maximum: 50, description: "返回来源数，默认 5" },
          time_range: { type: "string", enum: ["day", "week", "month"], description: "仅近一天/一周/一月，缺省不限制" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(_toolCallId, input, signal, _onUpdate, ctx) {
        const t1 = await readT1(ctx);
        const sid =
          (ctx.sessionManager as { getSessionId?(): string } | undefined)?.getSessionId?.() ?? "default";
        const out = await runWebSearch({
          t1,
          piSessionId: sid,
          query: String(input?.query ?? ""),
          ...(typeof input?.max_results === "number" ? { maxResults: input.max_results } : {}),
          ...(typeof input?.time_range === "string" ? { timeRange: input.time_range } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        return {
          content: [{ type: "text", text: webSearchResultText(out) }],
          details: { results: out.results.length },
        };
      },
    });
  } else {
    log("宿主不支持 registerTool，跳过 web_search（pi 版本过旧？）");
  }

  pi.registerCommand("qwenwork", {
    description: "千问办公：status | refresh | doctor | logout | config",
    handler: async (args, ctx) => {
      const sub = (args.trim().split(/\s+/)[0] ?? "status").toLowerCase();
      if (sub === "config") return openSettings(pi, ctx); // 设置页不要登录态，放 readT1 之前
      try {
        const t1 = await readT1(ctx);
        if (sub === "refresh") {
          resetCatalogCache();
          clearT2Cache();
          const models = await fetchCatalog({ token: t1, force: true });
          say(ctx, `已刷新模型目录：${models.models.length} 个。`);
          return;
        }
        if (sub === "doctor") {
          const models = await fetchCatalog({ token: t1, force: true });
          const t2 = await acquireT2({ t1, sessionId: "qwenwork-connect-doctor", refresh: true });
          say(
            ctx,
            `登录正常 · ${models.models.length} 个模型 · T2 ${t2.baseUrl}（会话 ${t2.sessionId.slice(0, 8)}）`,
          );
          return;
        }
        if (sub === "logout") {
          clearT2Cache();
          say(ctx, "已清理本地 T2 缓存；删除凭据请执行 /logout qwenwork。");
          return;
        }
        const stats = t2CacheStats();
        const balance = await fetchBalance({ token: t1 }).catch(() => null);
        say(
          ctx,
          `已登录 · ${cachedModels().length} 个模型 · 缓存 T2 ${stats.sessions} 条 · 网关 ${CONFIG.gateway}` +
            (balance?.remaining !== null && balance !== null ? ` · 积分余额 ${balance.remaining?.toFixed(2)}` : ""),
        );
      } catch (error) {
        say(ctx, describeError(error));
      }
    },
  });

  hintFirstRun(pi, { notify: say });

  // 积分状态栏（仅当前模型属千问办公组时显示）：余额走 account-context；
  // 上轮真实消耗走按轮账本 details，按时间表有界重试直到结算齐或到上限，
  // 401/403/429 暂停该会话 60s（对齐 DSH 防限流口径）。
  const balanceState = new Map<string, { remaining: number; exceeded: boolean; turnCredits: number | null }>();
  /** 每个会话当前最新一轮的 turnId；旧轮轮询据此丢弃自己的结果 */
  const activeTurnId = new Map<string, string>();
  const billingPausedUntil = new Map<string, number>();
  /** 每次刷新余额递增；旧请求回来后序号对不上就丢弃，避免切走模型后把状态栏画回来 */
  const balanceReq = new Map<string, number>();
  const prune = <T>(map: Map<string, T>): void => {
    while (map.size > CONFIG.maxCachedSessions) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const sessionIdOf = (ctx: ExtensionContext): string =>
    (ctx.sessionManager as { getSessionId?(): string } | undefined)?.getSessionId?.() ?? "default";
  const putBalance = (ctx: ExtensionContext, text?: string): void => {
    const setStatus = ctx.ui?.setStatus as ((id: string, text?: string) => void) | undefined;
    if (typeof setStatus === "function") setStatus("qwenwork-balance", text);
  };
  const renderBalance = (ctx: ExtensionContext, sid: string): void => {
    const st = balanceState.get(sid);
    putBalance(ctx, st === undefined ? undefined : composeBalanceStatus(st.remaining, st.exceeded, st.turnCredits));
  };
  const refreshBalance = (ctx: ExtensionContext): void => {
    const sid = sessionIdOf(ctx);
    const seq = (balanceReq.get(sid) ?? 0) + 1;
    balanceReq.set(sid, seq);
    prune(balanceReq);
    if ((ctx.model as { provider?: string } | undefined)?.provider !== PROVIDER_ID) {
      balanceState.delete(sid);
      activeTurnId.delete(sid);
      return putBalance(ctx);
    }
    readT1(ctx)
      .then((token) => fetchBalance({ token }))
      .then((balance) => {
        if (balanceReq.get(sid) !== seq) return;
        if (balance === null || balance.remaining === null) balanceState.delete(sid);
        else {
          balanceState.set(sid, {
            remaining: balance.remaining,
            exceeded: balance.exceeded,
            turnCredits: balanceState.get(sid)?.turnCredits ?? null,
          });
          prune(balanceState);
        }
        renderBalance(ctx, sid);
      })
      .catch((error) => {
        if (balanceReq.get(sid) !== seq) return;
        log("balance", describeError(error));
        balanceState.delete(sid);
        putBalance(ctx);
      });
  };
  const watchTurnCredits = (ctx: ExtensionContext, sid: string, settledAt: number): void => {
    const desktopUuid = normalizeDesktopSessionUuid(sid);
    const ids = drainTurnRequestIds(desktopUuid);
    if (ids.length === 0) return;
    const turnId = ids[ids.length - 1]!;
    activeTurnId.set(sid, turnId);
    prune(activeTurnId);
    const state = balanceState.get(sid);
    if (state !== undefined) state.turnCredits = null; // 「上轮」已变成这一次，旧数字作废
    readT1(ctx)
      .then((token) => {
        const settled = new Map<string, number>();
        let pending = ids;
        let attempt = 0;
        const runRound = async (): Promise<void> => {
          if (activeTurnId.get(sid) !== turnId) return; // 已开新一轮，旧轮作废
          // 暂停中跳过这一轮，但保留 id，下个时间点再试；全部结算即提前结束
          if (now() >= (billingPausedUntil.get(sid) ?? 0)) {
            const results: PromiseSettledResult<{ id: string; credits: number | null }>[] = [];
            // 限制并发，避免长轮次一次打出几十个账单请求触发限流
            for (let i = 0; i < pending.length; i += 4) {
              const batch = pending.slice(i, i + 4);
              results.push(
                ...(await Promise.allSettled(
                  batch.map(async (id) => ({
                    id,
                    credits: await fetchTurnCredits({ token, sessionUuid: desktopUuid, turnId: id }),
                  })),
                )),
              );
            }
            let rateLimited = false;
            let rateLimitedError: unknown = null;
            for (const result of results) {
              if (result.status === "fulfilled") {
                if (result.value.credits !== null) settled.set(result.value.id, result.value.credits);
              } else {
                log("billing", describeError(result.reason));
                const status = result.reason instanceof QwenError ? result.reason.status : undefined;
                if (status === 401 || status === 403 || status === 429) {
                  rateLimited = true;
                  if (status === 429 && rateLimitedError === null) rateLimitedError = result.reason;
                }
              }
            }
            if (rateLimited) {
              billingPausedUntil.set(sid, now() + (rateLimitedError === null ? 60_000 : billingBackoffMs(rateLimitedError)));
              prune(billingPausedUntil);
            }
            pending = pending.filter((id) => !settled.has(id));
            if (activeTurnId.get(sid) !== turnId) return; // await 期间已开新一轮
            const st = balanceState.get(sid);
            if (settled.size > 0 && st !== undefined) {
              st.turnCredits = [...settled.values()].reduce((a, b) => a + b, 0);
              renderBalance(ctx, sid);
            }
          }
          attempt += 1;
          if (pending.length === 0 || attempt >= TURN_POLL_OFFSETS_MS.length) return;
          const delay = Math.max(0, settledAt + TURN_POLL_OFFSETS_MS[attempt]! - now());
          setTimer(() => void runRound(), attempt === 0 ? delay : jitter(delay));
        };
        setTimer(() => void runRound(), Math.max(0, settledAt + TURN_POLL_OFFSETS_MS[0]! - now()));
      })
      .catch((error) => log("billing", describeError(error)));
  };
  // 标题同步（默认关）：只传跑过推理的会话；开会话 / 改名 / 轮次结束都补报，同名去重在 titlesync 里
  const syncTitle = (ctx: ExtensionContext): void => {
    if (!CONFIG.titleSync) return;
    if (!hasQwenInference(ctx.sessionManager)) return;
    const sid = sessionIdOf(ctx);
    const name = sessionTitleOf(ctx.sessionManager);
    if (name === undefined || name === "") return;
    readT1(ctx)
      .then((token) => syncSessionTitle({ token, sessionUuid: normalizeDesktopSessionUuid(sid), name }))
      .catch((error) => log("titlesync", describeError(error)));
  };
  pi.on?.("session_start", (_data: unknown, ctx: ExtensionContext) => {
    refreshBalance(ctx);
    syncWebSearchTool(pi, ctx);
    syncTitle(ctx); // 打开老会话时补报历史标题
  });
  pi.on?.("before_agent_start", (_data: unknown, ctx: ExtensionContext) => {
    if ((ctx.model as { provider?: string } | undefined)?.provider !== PROVIDER_ID) return;
    beginTurn(sessionIdOf(ctx));
  });
  pi.on?.("model_select", (_data: unknown, ctx: ExtensionContext) => {
    refreshBalance(ctx);
    syncWebSearchTool(pi, ctx);
  });
  pi.on?.("session_info_changed", (_data: unknown, ctx: ExtensionContext) => syncTitle(ctx));
  pi.on?.("agent_settled", (_data: unknown, ctx: ExtensionContext) => {
    if ((ctx.model as { provider?: string } | undefined)?.provider !== PROVIDER_ID) return;
    const sid = sessionIdOf(ctx);
    const settledAt = now();
    setTimer(() => refreshBalance(ctx), 5_000);
    watchTurnCredits(ctx, sid, settledAt);
    syncTitle(ctx);
  });
}
