#!/usr/bin/env bash
# 给 pi-web 的「模型」页补上千问办公的图标。
#
# 为什么要在部署侧动手：pi 的 ProviderConfig 没有 logo/icon 字段
# （pi-coding-agent 的 dist/core/extensions/types.d.ts 里 ProviderConfig 只有
# name/baseUrl/apiKey/api/models/oauth/headers 那些），而 pi-web 的图标表
# components/ProviderIcon.tsx 里的 PROVIDER_ICONS 是编译死的常量表，
# 所以扩展自己声明不了图标，只能给 pi-web 容器补两个只读挂载。
#
# 用法（在跑 pi-web 容器的那台机器上）：
#   tools/pi-web-icon.sh [容器名] [输出目录] [图标 png]
#   tools/pi-web-icon.sh pi-web /opt/pi-web/brand
# 跑完按最后输出的两行往 compose 的 volumes 里加挂载，然后 docker compose up -d。
# pi-web 升级后 chunk 文件名会变，重跑一次即可。
set -euo pipefail

CONTAINER="${1:-pi-web}"
OUT="${2:-/opt/pi-web/brand}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ICON="${3:-$HERE/../assets/qwenwork-256.png}"
[ -f "$ICON" ] || { echo "找不到图标文件：$ICON" >&2; exit 1; }
mkdir -p "$OUT"

CHUNK="$(docker exec "$CONTAINER" sh -lc 'grep -rl "symbol:\"qwen\"" /app/.next/static/chunks/ | head -1')"
[ -n "$CHUNK" ] || { echo "在 $CONTAINER 里没找到 provider 图标表所在的 chunk（镜像结构变了？）" >&2; exit 1; }
echo "图标表所在 chunk: $CHUNK"

docker cp "$CONTAINER:/app/public/provider-icons.svg" "$OUT/provider-icons.svg"
docker cp "$CONTAINER:$CHUNK" "$OUT/page.patched.js"

OUT="$OUT" ICON="$ICON" CHUNK="$CHUNK" python3 - <<PY
import base64, io, os

out, icon, chunk = os.environ["OUT"], os.environ["ICON"], os.environ["CHUNK"]

png = base64.b64encode(open(icon, "rb").read()).decode()
p = out + "/provider-icons.svg"
s = io.open(p, encoding="utf-8").read()
if 'id="qwenwork"' in s:
    print("sprite: 已经有 qwenwork symbol，跳过")
else:
    # 用 xlink:href 而不是裸 href：Safari/iOS 只认前者，Chrome 两个都认
    if 'xmlns:xlink' not in s.split('>')[0]:
        s = s.replace('<svg xmlns=', '<svg xmlns:xlink="http://www.w3.org/1999/xlink" xmlns=', 1)
    sym = ('\\n  <!-- 千问办公官方图标，内嵌 PNG 以保住品牌绿 -->\\n'
           '  <symbol id="qwenwork" viewBox="0 0 256 256">'
           '<image width="256" height="256" xlink:href="data:image/png;base64,' + png + '"/></symbol>\\n')
    i = s.rindex("</svg>")
    io.open(p, "w", encoding="utf-8").write(s[:i] + sym + s[i:])
    print("sprite: 已加 qwenwork symbol（%d -> %d 字节）" % (len(s), len(s) + len(sym)))

p = out + "/page.patched.js"
j = io.open(p, encoding="utf-8").read()
needle = 'qwen:{symbol:"qwen",color:!0}'
if 'qwenwork:{symbol:"qwenwork"' in j:
    print("chunk: 已经打过补丁，跳过")
elif j.count(needle) == 1:
    io.open(p, "w", encoding="utf-8").write(j.replace(needle, 'qwenwork:{symbol:"qwenwork",color:!0},' + needle, 1))
    print("chunk: 已加 qwenwork 的映射")
else:
    raise SystemExit("chunk 里图标表的结构和预期不符（锚点出现 %d 次），请手工核对 %s 里的 PROVIDER_ICONS" % (j.count(needle), p))

print("""
把下面两行加进 compose 的 volumes，然后 docker compose up -d：
  - %s/provider-icons.svg:/app/public/provider-icons.svg:ro
  - %s/page.patched.js:%s:ro
""" % (out, out, chunk))
PY
