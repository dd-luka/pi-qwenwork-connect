#!/bin/sh
# 在容器内跑：假网关 + 真 pi，验证「凭据 → 模型目录 → 开 T2 → 对话」整条链路。
# 用法：docker exec pi-dev sh /work/qwenwork-connect/test/smoke-in-container.sh
#
# 为什么直接写 auth.json：`pi auth login <p> --api-key` 要求先能解析出该 provider 的模型，
# 而我们的模型全部来自登录后的目录接口，命令行进不去；真机走 /login（设备码）没有这个循环。
PI=/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
EXT=/work/qwenwork-connect/index.ts
PORT=9099
AUTH=/home/node/.pi/agent/auth.json
export QWENWORK_GATEWAY="http://127.0.0.1:$PORT"
export QWENWORK_DEBUG=1
export QWENWORK_CACHE_FILE=/tmp/qwenwork-mock-catalog.json

rm -f /tmp/qwenwork-mock.log
node /work/qwenwork-connect/test/mock-gateway.mjs "$PORT" >/tmp/qwenwork-mock.log 2>&1 &
MOCK=$!
trap 'kill "$MOCK" 2>/dev/null' EXIT
# 跑完会留下假凭据与假目录缓存（auth.json 的 qwenwork 项、~/.pi/agent/qwenwork-catalog.json）；
# 真机联调前手动清掉：node -e 'const f=process.env.HOME+"/.pi/agent/auth.json";const j=JSON.parse(require("fs").readFileSync(f,"utf8"));delete j.qwenwork;require("fs").writeFileSync(f,JSON.stringify(j,null,2))' && rm -f ~/.pi/agent/qwenwork-catalog.json

node -e '
const fs = require("node:fs");
const file = process.argv[1];
const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
data.qwenwork = { type: "oauth", access: "T1-mock", refresh: "R-mock", expires: Date.now() + 86400000 };
fs.writeFileSync(file, JSON.stringify(data, null, 2));
' "$AUTH"

echo "=== list-models qwenwork ==="
node "$PI" -e "$EXT" --list-models qwenwork 2>&1 | tail -8

echo "=== -p 对话 ==="
node "$PI" -e "$EXT" --no-session -p "打个招呼" --model qwenwork/mock-chat 2>&1 | tail -8

echo "=== 假网关看到什么 ==="
cat /tmp/qwenwork-mock.log
