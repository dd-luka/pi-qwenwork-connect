/**
 * 只刷一次模型目录并落盘（不重新登录），给「先有缓存、再让 pi 解析 --model」的验证用。
 * docker exec pi-dev sh -lc 'cd /work/qwenwork-connect && node --experimental-strip-types test/refresh-cli.ts'
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { fetchCatalog } from "../src/catalog.ts";

const authFile = join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? homedir(), ".pi", "agent"), "auth.json");
const t1 = (JSON.parse(readFileSync(authFile, "utf8")) as { qwenwork: { access: string } }).qwenwork.access;
const snapshot = await fetchCatalog({ token: t1, force: true });
console.log(`目录 ${snapshot.models.length} 个，缓存 ${process.env.QWENWORK_CACHE_FILE ?? "agent 目录/qwenwork-catalog.json"}`);
console.log(snapshot.models.map((model) => `${model.id}:${model.api}`).join(" "));
