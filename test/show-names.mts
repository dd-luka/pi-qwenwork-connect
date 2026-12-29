/**
 * 把真实目录里每个模型的展示名打出来（含倍率格式）。
 * 运行：docker exec pi-dev node --experimental-strip-types /work/qwenwork-connect/test/show-names.mts
 */
import { readFileSync } from "node:fs";
import { fetchCatalog, modelDisplayName } from "../src/catalog.ts";

const auth = JSON.parse(readFileSync("/home/node/.pi/agent/auth.json", "utf8")) as Record<
  string,
  { access?: string; refresh?: string } | undefined
>;
const t1 = auth.qwenwork?.access ?? auth.qwenwork?.refresh;
if (typeof t1 !== "string" || t1 === "") {
  console.error("auth.json 里没有 qwenwork 凭据，先执行 node test/login-cli.ts");
  process.exit(1);
}
const catalog = await fetchCatalog({ token: t1, force: true });
for (const model of catalog.models) console.log(modelDisplayName(model));
