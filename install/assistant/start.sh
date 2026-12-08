#!/bin/bash
# The assistant's container: Claude Code into the home volume the first time (so its own updates last), Otto's setup
# for it, the hub's instructions; then otto-device and otto-bots. When either ends, the container ends, and Docker
# starts it again.
set -euo pipefail
[ -x ~/.local/bin/claude ] || curl -fsSL https://claude.ai/install.sh | bash
# Codex, for the voice's Codex sign-in (`codex login --device-auth` in here, once).
[ -x ~/.local/bin/codex ] || npm i -g --prefix ~/.local @openai/codex >/dev/null 2>&1 || true
node /opt/otto/adapters/claude/setup.mjs
mkdir -p ~/code && cp /opt/otto/install/assistant/hub.md ~/code/CLAUDE.md
node /opt/otto/box/device/dist/main.js & device=$!
node /opt/otto/box/bots/dist/main.js & bots=$!
# The voice only reads the Codex sign-in; Codex renews it when it runs. Nothing else runs Codex here, so once a day a
# one-word request keeps the sign-in from lapsing.
(while sleep 86400; do
  ~/.local/bin/codex login status >/dev/null 2>&1 && timeout 120 ~/.local/bin/codex exec --skip-git-repo-check 'Reply with: ok' >/dev/null 2>&1
done) &
# docker stop: TERM to both, so otto-device closes its link cleanly (the hub shows it offline at once).
trap 'kill -TERM "$device" "$bots" 2>/dev/null; wait; exit 0' TERM INT
wait -n "$device" "$bots" || true
kill -TERM "$device" "$bots" 2>/dev/null || true
wait || true
exit 1
