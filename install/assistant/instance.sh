#!/bin/bash
# An assistant instance on the Otto hub: the image (Dockerfile here) run as a container with a home of its own (its
# Otto config and state, the agent's logins and folder), linked to a relay as the device "hub". Production and
# development are two instances of the same image, each built from its own checkout:
#
#   prod  container otto-assistant-prod, home ~/otto-assistant-prod/home, built from /srv/otto/src (main), on the
#         prod relay (this machine's, port 9401), 1.5 GB
#   dev   container otto-assistant, home ~/otto-assistant/home, built from ~/otto-assistant/src (dev), on the dev
#         relay (the devbox's, port 9501), 1 GB
#
# Run on the hub's host, as the user that owns the homes (uid 1000, the image's node user):
#   instance.sh <prod|dev> build        the image, from the instance's checkout as it is
#   instance.sh <prod|dev> init         the home and its config.toml (when there's none; nothing secret in it)
#   instance.sh <prod|dev> join [CODE]  links it to its relay as "hub" (otto setup; approve on the phone, or give
#                                       an invite code from `otto devices invite` on the hub)
#   instance.sh <prod|dev> run          starts the container (it starts again by itself after a crash or a boot)
#   instance.sh <prod|dev> update       build, then the container replaced (the home stays)
#   instance.sh <prod|dev> stop         stops it (the bot, its voice, Telegram and schedules with it)
#   instance.sh <prod|dev> status       the container, its memory, its bots, its logins
#   instance.sh <prod|dev> sh           a shell in it
#   instance.sh <prod|dev> reach        whether its network reaches the relay (check before join)
set -euo pipefail
instance=${1:-}; cmd=${2:-}
case "$instance" in
  prod) C=otto-assistant-prod; H=~/otto-assistant-prod/home; SRC=${OTTO_SRC:-/srv/otto/src}; MEM=1536m; PORT=9401 ;;
  dev)  C=otto-assistant;      H=~/otto-assistant/home;      SRC=${OTTO_SRC:-~/otto-assistant/src}; MEM=1g; PORT=9501 ;;
  *) sed -n '2,/^set -e/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2 ;;
esac
# For a rehearsal elsewhere (another machine, another name): OTTO_ASSISTANT_{CONTAINER,HOME,NAME,ARGS}, DOCKER.
C=${OTTO_ASSISTANT_CONTAINER:-$C}; H=${OTTO_ASSISTANT_HOME:-$H}; NAME=${OTTO_ASSISTANT_NAME:-hub}
read -r -a ARGS <<< "${OTTO_ASSISTANT_ARGS:-}"
read -r -a docker <<< "${DOCKER:-docker}"
IMAGE=otto-assistant:$instance
# The tailnet's DNS: the container finds the user's machines (and the relay) by their tailnet names.
suffix() { tailscale status --self --json | jq -r .MagicDNSSuffix; }
# Its relay over the tailnet (OTTO_RELAY=wss://door.<domain> for the door instead: it then needs the door-access file).
relay() { if [ -n "${OTTO_RELAY:-}" ]; then echo "$OTTO_RELAY"; elif [ "$instance" = prod ]; then echo "$(hostname).$(suffix)"; else echo "claude-devbox.$(suffix)"; fi; }

case "$cmd" in
  build)
    "${docker[@]}" build --build-arg OTTO_VERSION="$(git -C "$SRC" rev-parse --short HEAD)" -t "$IMAGE" -f "$SRC/install/assistant/Dockerfile" "$SRC" ;;
  init)
    mkdir -p "$H/.config/otto/bots" "$H/.config/otto/schedules" "$H/code"
    f=$H/.config/otto/config.toml
    if [ -e "$f" ]; then echo "$f is there already: left as it is"; else
      cat > "$f" <<EOF
# The $instance assistant's Otto config (install/assistant/instance.sh). otto setup (instance.sh $instance join) adds
# the link's name, relay, ports and key to [device].
[device]
serve_bots = true      # otto-bots here: the relay reaches it through this link (the voice, schedules, otto send)
chats = false          # no chats of its own: chat commands name a device
exec = false           # nobody runs commands in here from another machine
files = false
terminal = false
local_port = 9434      # the CLI, the scheduler and otto-bots' notifications reach the relay through this

[device.dictation]
engine = "bots"        # the hub's dictation (the Kindle pages, the collector): otto-bots here, OpenAI on the Codex
                       # sign-in, Deepgram as the fallback

[voice]
port = 9436
deepgram_key_file = "~/.config/otto/deepgram.key"   # dictation's fallback; the one copy of the key (0600)

[schedules]
timezone = "Asia/Kolkata"
tell = "telegram"      # a schedule that couldn't run is told there (else a phone notification)
EOF
      echo "wrote $f"
    fi
    "${docker[@]}" network inspect otto-private >/dev/null 2>&1 || "${docker[@]}" network create --subnet 172.30.0.0/24 otto-private
    [ "$(stat -c %u "$H")" = 1000 ] || sudo chown -R 1000:1000 "$H"
    ;;
  join)
    # Through a container of its own (the instance's may not be running yet), into the instance's home.
    "${docker[@]}" run --rm $([ -t 0 ] && echo -it || echo -i) --network otto-private --dns 100.100.100.100 --dns-search "$(suffix)" -v "$H:/home/node" \
      --entrypoint otto "$IMAGE" setup --hub "$(relay)" --name "$NAME" --port "$PORT" --pipe-port $((PORT + 1)) \
      --local-port 9434 --no-service --no-agents ${3:+--code "$3"} ;;
  run)
    "${docker[@]}" run -d --name "$C" --init --restart unless-stopped --memory "$MEM" \
      --network otto-private --dns 100.100.100.100 --dns-search "$(suffix)" -v "$H:/home/node" ${ARGS[@]+"${ARGS[@]}"} "$IMAGE" ;;
  update)
    "$0" "$instance" build
    "${docker[@]}" rm -f "$C" 2>/dev/null || true
    "$0" "$instance" run ;;
  stop)
    "${docker[@]}" stop "$C" ;;
  status)
    "${docker[@]}" ps -a --filter "name=^$C\$" --format '{{.Names}}: {{.Status}} ({{.Image}})'
    "${docker[@]}" stats --no-stream --format '{{.Name}}: {{.MemUsage}} ({{.MemPerc}}), CPU {{.CPUPerc}}' "$C" || true
    "${docker[@]}" exec "$C" otto bot list || true
    "${docker[@]}" exec "$C" sh -c 'test -s ~/.claude/.credentials.json && echo "claude: logged in" || echo "claude: NOT logged in"'
    "${docker[@]}" exec "$C" sh -c '~/.local/bin/codex login status 2>&1 | head -1' || true
    "${docker[@]}" exec "$C" sh -c 'curl -s 127.0.0.1:9434/link; echo' || true ;;
  sh)
    "${docker[@]}" exec -it "$C" bash ;;
  reach)
    # Whether the container's network reaches the relay's tunnel port (before join).
    "${docker[@]}" run --rm --network otto-private --dns 100.100.100.100 --dns-search "$(suffix)" --entrypoint node "$IMAGE" -e "
      const s = require('net').connect($PORT, '$(relay)');
      s.on('connect', () => { console.log('reaches $(relay):$PORT'); process.exit(0); });
      s.on('error', e => { console.log('can\'t reach $(relay):$PORT: ' + e.message); process.exit(1); });
      setTimeout(() => { console.log('timed out reaching $(relay):$PORT'); process.exit(1); }, 5000);" ;;
  *) echo "instance.sh $instance build|init|reach|join [CODE]|run|update|stop|status|sh" >&2; exit 2 ;;
esac
