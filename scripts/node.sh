#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if [ -x "$root/.runtime/node/bin/node" ]; then
  PATH="$root/.runtime/node/bin:$PATH"
  export PATH
fi
node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 2)) { console.error("Node.js 24.22.2以上の24系が必要です。nvm install && nvm use を実行してください。"); process.exit(1); }'
exec node "$@"
