/** 假网关：只用于在真 pi 里跑一遍三条链路，不进发布路径。 */
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 9099);
const log = (row) => console.log(JSON.stringify(row));
const json = (res, body, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
  });

createServer(async (req, res) => {
  const body = await readBody(req);
  const path = new URL(req.url, "http://x").pathname;
  const auth = String(req.headers.authorization ?? "");
  const session = req.headers["x-session-id"] ?? null;

  if (path === "/api/v1/jobToken/exchange") return json(res, { data: { token: "T1-mock", refresh_token: "R-mock", user_id: "U-mock" } });

  if (path === "/api/desktop/chat-modes") {
    log({ hit: "catalog", auth, headerKeys: Object.keys(req.headers).sort().join(",") });
    return json(res, {
      catalog: [
        {
          key: "mock-chat",
          display_name: "Mock Chat",
          protocol: "openai/chat-completions",
          enable: true,
          is_default: true,
          price_factor: 1.2,
          max_output_tokens: 1024,
          default_context_window: 32768,
        },
        { key: "mock-off", display_name: "Mock Off", enable: false },
      ],
    });
  }

  if (path === "/api/desktop-sessions") {
    const requested = JSON.parse(body || "{}").session_id ?? null;
    log({ hit: "mint", auth, requested });
    return json(res, {
      access_token: "T2-mock",
      session_id: requested,
      base_url: `http://127.0.0.1:${port}`,
      ttl_ms: 1800000,
      expires_at_ms: Date.now() + 1800000,
    });
  }

  if (path.endsWith("/v1/tools/web-search")) {
    const payload = JSON.parse(body || "{}");
    log({ hit: "web-search", auth, session, query: payload.query, count: payload.count, recency: payload.recency ?? null });
    return json(res, {
      provider: "mock",
      query: payload.query ?? "",
      results: [
        { title: "模拟结果 1", url: "https://example.com/1", snippet: "这是模拟搜索摘要。" },
        { title: "模拟结果 2", url: "https://example.com/2", content: "没有摘要时的正文" },
      ],
    });
  }

  if (path.endsWith("/chat/completions")) {
    const payload = JSON.parse(body || "{}");
    const last = [...(payload.messages ?? [])].reverse().find((m) => m.role === "user");
    log({
      hit: "chat",
      path,
      auth,
      session,
      traceId: req.headers["x-mm-client-trace-id"] ?? null,
      model: payload.model,
      stream: payload.stream === true,
      messages: payload.messages?.length ?? 0,
    });
    const text = `模拟回复：${typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "")}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "mock", choices: [{ index: 0, delta: { role: "assistant", content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }

  log({ hit: "unknown", method: req.method, path, auth });
  json(res, { error: "mock: unhandled" }, 500);
}).listen(port, "127.0.0.1", () => log({ hit: "listen", port }));
