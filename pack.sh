#!/usr/bin/env bash
# Build the zip for extensions.gnome.org into dist/.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
extra=()
for f in extension/*.js extension/icons; do
    case "$(basename "$f")" in extension.js|prefs.js) continue ;; esac
    extra+=("--extra-source=$(basename "$f")")
done
gnome-extensions pack extension "${extra[@]}" --out-dir=dist --force
ls -l dist/*.zip
