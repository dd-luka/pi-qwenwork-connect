/**
 * 装好后第一次进会话时的一次性登录提示。
 *
 * 只做提示，不自动弹登录：pi-web 里所有会话跑在同一个进程，弹在哪个会话都不合适，
 * 而且设备码流程必须有人去点链接。标记文件写进 pi 的 agent 目录（`wx` 独占创建），
 * 因此全进程只会打扰用户一次。参照 pi-web 官方示例 examples/pi-ask-user/first-run.ts 的做法。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_ID, log } from "./config.ts";
import type { ExtensionAPI, ExtensionContext } from "./types.ts";

const MARKER_FILE = "qwenwork-connect-first-run.json";

export const HINT_TEXT =
  "千问办公还没登录：设置 › 模型 → 千问办公 → 登录（终端里执行 /login qwenwork）。" +
  "容器里要把授权链接复制到本机浏览器打开；登录成功后「标准」这一档会自动可用，更多档位到设置 › 模型 里勾选。";

/** pi 的 agent 目录，解析口径跟 pi 一致（PI_CODING_AGENT_DIR 优先） */
export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override || join(homedir(), ".pi", "agent");
}

export interface FirstRunDeps {
  notify(ctx: unknown, text: string): void;
  /** 测试注入用 */
  dir?(): string;
}

export function hintFirstRun(pi: ExtensionAPI, deps: FirstRunDeps): void {
  pi.on?.("session_start", async (_data: unknown, ctx: ExtensionContext) => {
    if (!ctx?.hasUI) return;
    const registry = ctx.modelRegistry as
      | { getApiKeyForProvider?(provider: string): Promise<string | undefined> }
      | undefined;
    let key: string | undefined;
    try {
      key = await registry?.getApiKeyForProvider?.(PROVIDER_ID);
    } catch (error) {
      log("首次提示跳过：读凭据失败", error instanceof Error ? error.message : String(error));
      return;
    }
    if (typeof key === "string" && key !== "") return; // 已登录，别吵

    const dir = (deps.dir ?? agentDir)();
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, MARKER_FILE), `${JSON.stringify({ hintShown: new Date().toISOString() })}\n`, {
        flag: "wx",
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") log("首次提示标记写失败", code ?? String(error));
      return; // 提示过了，或者目录不可写——都不再打扰
    }
    deps.notify(ctx, HINT_TEXT);
  });
}
