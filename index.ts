/**
 * qwenwork-connect —— 在 pi / pi-web 里用千问办公（qwenwork.cn）账号跑模型。
 *
 * 三条链路：设备码或 PAT 换 T1（src/auth.ts）→ 每个 pi 会话开一条 MaaS 桌面会话拿 T2（src/maas.ts）
 * → 推理委托给 pi-ai 内置协议实现（src/stream.ts）。模型目录来自网关（src/catalog.ts）。
 */

import { cachedModels, fetchCatalog, resetCatalogCache, toProviderModels } from "./src/catalog.ts";
import { CONFIG, PROVIDER_ID, log } from "./src/config.ts";
import { QwenError, redact } from "./src/http.ts";
import { acquireT2, clearT2Cache, t2CacheStats } from "./src/maas.ts";
import { exchangePat, loginWithDeviceCode, refreshT1 } from "./src/auth.ts";
import { hintFirstRun } from "./src/first-run.ts";
import { streamQwenwork } from "./src/stream.ts";
import type { ExtensionAPI } from "./src/types.ts";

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

export default function activate(pi: ExtensionAPI): void {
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
        if (CONFIG.personalAccessToken) {
          callbacks.onProgress?.("用 QWENWORK_PAT 换取访问令牌…");
          return await exchangePat({ personalToken: CONFIG.personalAccessToken, signal: callbacks.signal });
        }
        const credential = await loginWithDeviceCode(callbacks);
        await fetchCatalog({ token: credential.access, signal: callbacks.signal }).catch((error: unknown) =>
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

  pi.registerCommand("qwenwork", {
    description: "千问办公：status | refresh | doctor | logout",
    handler: async (args, ctx) => {
      const sub = (args.trim().split(/\s+/)[0] ?? "status").toLowerCase();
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
        say(
          ctx,
          `已登录 · ${cachedModels().length} 个模型 · 缓存 T2 ${stats.sessions} 条 · 网关 ${CONFIG.gateway}`,
        );
      } catch (error) {
        say(ctx, describeError(error));
      }
    },
  });

  hintFirstRun(pi, { notify: say });
}
