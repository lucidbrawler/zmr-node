#!/bin/bash
# Pack a ZMR Node window that can start a node on a fresh Linux computer.
# The chain is not packed. The first launch stores it in the home folder.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
OUT=${1:-"${HOME}/Downloads/zecnero/ZMR-Node-x86_64.AppImage"}
APPDIR=$(mktemp -d)
trap 'rm -rf "$APPDIR"' EXIT

echo "Building the panel"
(cd "$SRC" && npm run build)

mkdir -p "$APPDIR/bin" "$APPDIR/vendor" "$APPDIR/config"
cp "$HERE/AppRun" "$APPDIR/AppRun"
cp "$HERE/zmr-node.desktop" "$APPDIR/zmr-node.desktop"
cp "$HERE/zmr-node.png" "$APPDIR/zmr-node.png"
cp "$HERE/config/zecnerod.toml" "$APPDIR/config/zecnerod.toml"
cp "$HERE/config/zecnero-bridge.toml" "$APPDIR/config/zecnero-bridge.toml"
chmod +x "$APPDIR/AppRun"

cp -a "$SRC/dist" "$APPDIR/dist"
cp -a "$SRC/vendor/zecnerod" "$APPDIR/vendor/zecnerod"
cp -a "$SRC/vendor/zecnero-bridge" "$APPDIR/vendor/zecnero-bridge"
WALLET="$SRC/vendor/zecnero-wallet"
if [[ ! -f "$WALLET" ]]; then
  WALLET="${HOME}/Downloads/zecnero/zecnero-wallet"
fi
cp -a "$WALLET" "$APPDIR/vendor/zecnero-wallet"
chmod +x "$APPDIR/vendor/"*

NODE_BIN=${NODE_BIN:-/usr/local/bin/node}
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN=$(command -v node)
fi
cp -a "$NODE_BIN" "$APPDIR/bin/node"
chmod +x "$APPDIR/bin/node"

cat > "$APPDIR/package.json" << 'EOF'
{
  "name": "zmr-node-runtime",
  "private": true,
  "dependencies": {
    "@oslojs/encoding": "1.1.0",
    "clsx": "2.1.1",
    "cookie": "1.1.1",
    "cssesc": "3.0.0",
    "devalue": "5.9.4",
    "es-module-lexer": "1.7.0",
    "html-escaper": "3.0.3",
    "mrmime": "2.0.1",
    "piccolore": "0.1.3",
    "send": "1.2.1",
    "server-destroy": "1.0.1",
    "unstorage": "1.17.6",
    "zod": "3.25.76"
  }
}
EOF
echo "Installing the panel runtime"
(cd "$APPDIR" && npm install --omit=dev --no-audit --no-fund)
rm -rf /tmp/zmr-pack-check
mkdir -p /tmp/zmr-pack-check
set +e
timeout 4s env ZMR_APP="$APPDIR" ZMR_DATA="/tmp/zmr-pack-check" HOST=127.0.0.1 PORT=4399 \
  "$APPDIR/bin/node" "$APPDIR/dist/server/entry.mjs" > /tmp/zmr-pack-check/boot.log 2>&1
boot=$?
set -e
if [[ "$boot" -ne 0 && "$boot" -ne 124 ]]; then
  cat /tmp/zmr-pack-check/boot.log
  echo "The packed panel did not start (exit $boot)." >&2
  exit 1
fi
rm -rf /tmp/zmr-pack-check

# mktemp is private to this user. Current appimagetool rejects that.
chmod -R a+rX "$APPDIR"

TOOL=${APPIMAGETOOL:-/tmp/appimagetool-x86_64.AppImage}
if [[ ! -x "$TOOL" ]]; then
  curl -fsSL -o "$TOOL" https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$TOOL"
fi

STAGE=$(mktemp)
# VERSION in the environment would change the file name.
env -u VERSION ARCH=x86_64 "$TOOL" --appimage-extract-and-run "$APPDIR" "$STAGE"
# A running AppImage keeps its inode. Unlink the old path, then move the new file in.
rm -f "$OUT"
mv "$STAGE" "$OUT"
chmod +x "$OUT"
echo "$OUT"
