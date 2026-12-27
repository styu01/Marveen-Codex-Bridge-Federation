#!/usr/bin/env bash
# 0.3.6 E2E in the production file layout, under the same systemd hardening as the live unit.
set -euo pipefail
L=${LAYOUT:-e2e036}
H=$HOME
OUT=${OUT:?set OUT to the output folder}
WT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p -m 700 "$H/.config/marveen-codex-bridge-$L" "$H/.local/state/marveen-codex-bridge-$L" "$H/.local/share/marveen-codex-bridge-$L" "$H/codex-review-$L-other" "$OUT"
# The workspace is a detached worktree of the Marveen repository, as the live programozo; removed at the end.
git -C "$H/marveen" worktree add -q --detach "$H/codex-review-$L"
trap 'git -C "$H/marveen" worktree remove --force "$H/codex-review-$L"' EXIT
systemd-run --user --wait --pipe --collect --unit "codex-bridge-$L-$$" \
  -p NoNewPrivileges=true -p PrivateTmp=true -p ProtectSystem=strict -p ProtectHome=read-only -p UMask=0077 \
  -p "ReadWritePaths=$H/.config/marveen-codex-bridge-$L $H/.local/state/marveen-codex-bridge-$L $H/.local/share/marveen-codex-bridge-$L $H/.codex $H/codex-review-$L $H/codex-review-$L-other $OUT" \
  -p "WorkingDirectory=$WT" -E CODEX_HOME=$H/.codex \
  "${NODE:-$(command -v node)}" "$WT/scripts/real-p0-preflight.mjs" \
  --codex-bin "$H"/.local/opt/codex-cli-0.171.0/codex-bridge \
  --better-sqlite3-path "$WT/node_modules/better-sqlite3" \
  --output-root "$OUT" --layout "$L" "$@"
