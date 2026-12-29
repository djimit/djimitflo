#!/bin/sh
# Offline image-build regression for the npm version pinned in Dockerfile.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir pkg consumer
cd pkg
echo '{"name":"archive-contract","version":"1.0.0","bin":{"archive-contract":"bin.js"}}' >package.json
echo '#!/usr/bin/env node' >bin.js
echo 'console.log(42)' >>bin.js
npm pack --offline --ignore-scripts --json >"$work/packed.json"
node -e 'const p=require(process.argv[1])["archive-contract"]; if (!p.files.some(f=>f.path==="bin.js") || p.entryCount!==2) process.exit(1)' "$work/packed.json"
cd ../consumer
echo '{"name":"consumer","version":"1.0.0","private":true}' >package.json
npm install --offline --no-audit --no-fund --ignore-scripts ../pkg/archive-contract-1.0.0.tgz
npm ci --offline --no-audit --no-fund --ignore-scripts
test "$(node_modules/.bin/archive-contract)" = 42
cd ../pkg
echo 'console.log(43)' >>bin.js
npm diff --offline --diff=./archive-contract-1.0.0.tgz --diff=. -- bin.js >"$work/diff"
grep -Fq '+console.log(43)' "$work/diff"
