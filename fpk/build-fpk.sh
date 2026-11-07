#!/bin/bash
# 构建 Folia NAS 版 FPK：打包 app 负载 → 写 checksum → 产出 release/folia.fpk
set -e

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/app"
OUT="${1:-$HERE/../release/folia.fpk}"

cd "$HERE"

echo ">>> 1/4 清理临时文件"
rm -f app.tgz folia.fpk
rm -rf "$SRC/.data" "$SRC/app.sock"
find "$SRC" -name "*.part" -delete 2>/dev/null || true

echo ">>> 2/4 打包 app 负载"
# 记录打包时间：管理器显示「Deploy: v…·<构建时间>」用的就是它。
python3 - "$SRC/version.json" <<'PYEOF'
import json, sys, datetime
path = sys.argv[1]
try:
    data = json.load(open(path))
except Exception:
    data = {}
data['builtAt'] = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
json.dump(data, open(path, 'w'), ensure_ascii=False, indent=2)
PYEOF
# ui/ 需要同时出现在 app.tgz 里：飞牛安装时把 app.tgz 解到应用目录，桌面图标从那里读。
rm -rf "$SRC/ui"
cp -a "$HERE/ui" "$SRC/ui"
tar czf app.tgz \
    --exclude='./.data' \
    --exclude='./app.sock' \
    --exclude='**/.DS_Store' \
    -C "$SRC" .

echo ">>> 3/4 写入 checksum"
CHK=$(md5sum app.tgz | awk '{print $1}')
sed -i "s/^checksum\( *\)= .*/checksum\1= ${CHK}/" manifest
echo "    checksum=$CHK"

echo ">>> 4/4 打包 fpk"
# wizard 是可选的：git 里空目录不落盘，缺了就不打进去。
ENTRIES="manifest ICON.PNG ICON_256.PNG cmd config ui app.tgz"
[ -e wizard ] && ENTRIES="$ENTRIES wizard"
tar czf folia.fpk $ENTRIES

mkdir -p "$(dirname "$OUT")"
cp folia.fpk "$OUT"
rm -f folia.fpk

echo ">>> 完成: $OUT ($(du -h "$OUT" | cut -f1))"
grep -E "^appname|^version|^display_name|^checksum" manifest
