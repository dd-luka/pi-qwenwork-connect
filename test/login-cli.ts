/**
 * 设备码登录探针：打印授权 URL → 轮询拿 T1 → 拉一次模型目录 → 写进 pi 的 auth.json。
 * 用法（容器内）：node --experimental-strip-types /work/qwenwork-connect/test/login-cli.ts
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { loginWithDeviceCode } from "../src/auth.ts";
import { fetchCatalog } from "../src/catalog.ts";

const credential = await loginWithDeviceCode({
  onAuth: (info) => {
    console.log(`\n请打开这个链接授权：\n${info.url}\n`);
  },
  onProgress: (message) => console.log(`… ${message}`),
});

console.log(
  `拿到 T1：${String(credential.access).slice(0, 6)}…（refresh=${
    typeof credential.refresh === "string" && credential.refresh !== "" ? "有" : "无"
  }，到期 ${new Date(Number(credential.expires)).toISOString()}）`,
);

const catalog = await fetchCatalog({ token: credential.access, force: true });
console.log(`模型目录 ${catalog.models.length} 个：`);
for (const model of catalog.models) {
  console.log(
    `  ${model.id} · ${model.name} · ${model.api}${model.isDefault ? " ·default" : ""}${
      model.supportsImages ? " ·vl" : ""
    }${model.reasoning ? " ·thinking" : ""} · ${model.contextWindow}w${
      model.billingRate !== null ? ` · ${model.billingRate}x` : ""
    }`,
  );
}

const file = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const stored = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
stored.qwenwork = {
  type: "oauth",
  access: credential.access,
  refresh: credential.refresh ?? "",
  expires: credential.expires,
};
writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
console.log(`已写入 ${file}`);
