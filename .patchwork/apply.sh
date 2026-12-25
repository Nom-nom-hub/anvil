#!/usr/bin/env bash
set -euo pipefail
cat .patchwork/part1.b64 .patchwork/part2.b64 | gzip -dc > /tmp/apply.patch
git apply --index --exclude=.github/workflows/ci.yml /tmp/apply.patch
git rm -q .patchwork/part1.b64 .patchwork/part2.b64 .patchwork/apply.sh
git config user.name Teck
git config user.email teck@users.noreply.github.com
git commit -m "Wire What this build does and update v0.3.0 docs"
git push origin HEAD:v0.3.0
