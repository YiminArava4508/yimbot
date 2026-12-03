#!/bin/bash
# preview-slots.sh - show the codebase repo's preview environment slots: who holds
# them, which of the bot's PRs wait for one (in grant order), and which cannot use
# one and why. With a PR number, check just that PR (exit 0 eligible, 3 not).
# Runs from anywhere (symlinked to ~/preview-slots.sh); resolves back to the
# yimbot repo so its .env supplies CODEBASE_PATH and PREVIEW_CAP.
# Usage: preview-slots.sh [pr-number]
set -euo pipefail

SCRIPT_DIR=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
REPO_DIR=$(dirname "$SCRIPT_DIR")
cd "$REPO_DIR"
exec node --env-file-if-exists=.env --import tsx/esm scripts/preview-slots.ts "$@"
