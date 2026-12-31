#!/usr/bin/env bash
# Builds a local, credential-free bundle for the comparison harness's
# `handler` mode: the deployed Lambda's node_modules and tools/util.js, this
# branch's index.js and newSystem/, and the offline stubs (tools/config.js, tools/tiles.js
# and empty stand-ins for the other legacy modules index.js loads). The deployed tools/config.js, queries/ and every other
# credential-bearing file are never extracted.
#
#   compare/make-offline-bundle.sh <deployed-bundle.zip> <out-dir>
#
# Get the deployed zip read-only with:
#   aws lambda get-function --function-name <live function> --query Code.Location --output text
# and download that URL (do not print it: it is a signed link).
set -euo pipefail
zip="${1:?deployed bundle zip}"
out="${2:?output directory}"
here="$(cd "$(dirname "$0")/.." && pwd)"

if [ -e "$out" ]; then
	echo "Refusing to write into an existing path: $out" >&2
	exit 1
fi
mkdir -p "$out"
unzip -q "$zip" 'node_modules/*' 'tools/util.js' -d "$out"
cp "$here/index.js" "$out/index.js"
cp -R "$here/newSystem" "$out/newSystem"
cp -R "$here/compare/offline-stubs/." "$out/"
echo "offline bundle: $out"
