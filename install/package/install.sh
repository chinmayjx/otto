#!/bin/sh
# Installs this Otto package for this user, no sudo needed (but for a Linux service):
#
#   ~/.local/share/otto/versions/<version>/   this package (the 3 newest are kept)
#   ~/.local/share/otto/current               -> the version in use; services and agents' configs go through it
#   ~/.local/bin/otto                         the command
#   ~/Applications/Otto.app                   a Mac: the package's Node under Otto's name (made again on a new Node)
#
# and points the device service at it (systemd's otto-device, or launchd's io.github.otto.device), restarting it. A
# machine that hasn't joined a hub yet gets no service: otto setup --hub … makes it. OTTO_HOME: another install folder.
#
#   ./install.sh                 install (or update to) this package
#   ./install.sh --no-service    install, leave the service as it is
#   ./install.sh --service-only  (otto setup) the service, for the installed copy
set -eu
SRC="$(cd "$(dirname "$0")" && pwd -P)"
BASE="${OTTO_HOME:-$HOME/.local/share/otto}"
VER="$(cat "$SRC/VERSION")"
SERVICE=yes; COPY=yes
for a in "$@"; do case "$a" in --no-service) SERVICE=;; --service-only) COPY=;; *) echo "install.sh [--no-service | --service-only]" >&2; exit 2;; esac; done
OTTO="$BASE/current/bin/otto"

if [ -n "$COPY" ]; then
  DEST="$BASE/versions/$VER"
  if [ "$SRC" != "$(cd "$DEST" 2>/dev/null && pwd -P || true)" ]; then
    mkdir -p "$BASE/versions"
    rm -rf "$DEST.new"
    cp -R "$SRC" "$DEST.new"
    rm -rf "$DEST"
    mv "$DEST.new" "$DEST"
  fi
  ln -sfn "versions/$VER" "$BASE/current"

  mkdir -p "$HOME/.local/bin"
  printf '#!/bin/sh\n# Otto, installed in %s (its install.sh)\nexec "%s" "$@"\n' "$BASE" "$OTTO" > "$HOME/.local/bin/otto.new"
  chmod 755 "$HOME/.local/bin/otto.new"
  mv -f "$HOME/.local/bin/otto.new" "$HOME/.local/bin/otto"

  # A Mac: Otto.app holds the package's Node. Otto's files stay outside it, so an Otto update leaves the app (and what
  # macOS granted it) as it is; only a new Node makes it again
  if [ "$(uname)" = Darwin ]; then
    APP="$HOME/Applications/Otto.app"
    NODEV="$("$BASE/current/runtime/node" --version)"
    HAVE="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist" 2>/dev/null || true)"
    if [ "$HAVE" != "node-$NODEV" ]; then
      mkdir -p "$APP/Contents/MacOS"
      cp "$BASE/current/runtime/node" "$APP/Contents/MacOS/Otto.new"
      chmod 755 "$APP/Contents/MacOS/Otto.new"
      # Its own identity, not Node's: macOS keeps the local network permission by the program's Mach-O UUID, and a plain
      # copy of Node shares it with every other node on the Mac ("node" and "Otto" became two entries for one program, and
      # Otto was cut off from the LAN with its switch on). So the copy gets a UUID of its own before it's signed.
      "$BASE/current/runtime/node" -e 'const fs=require("fs"),f=process.argv[1],b=fs.readFileSync(f);if(b.readUInt32LE(0)!==0xfeedfacf)process.exit(0);let o=32;for(let i=b.readUInt32LE(16);i>0;i--){if(b.readUInt32LE(o)===0x1b)require("crypto").randomFillSync(b,o+8,16);o+=b.readUInt32LE(o+4)}fs.writeFileSync(f,b)' "$APP/Contents/MacOS/Otto.new"
      mv -f "$APP/Contents/MacOS/Otto.new" "$APP/Contents/MacOS/Otto"
      cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>io.github.otto.mac</string>
  <key>CFBundleName</key><string>Otto</string>
  <key>CFBundleDisplayName</key><string>Otto</string>
  <key>CFBundleExecutable</key><string>Otto</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>node-$NODEV</string>
  <key>LSUIElement</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Otto links this Mac to your phone and your other machines.</string>
</dict>
</plist>
PLIST
      codesign --force --sign - --identifier io.github.otto.mac "$APP" 2>/dev/null
      echo "Otto.app: made with node $NODEV"
    fi
  fi

  # The 3 newest versions stay (and always the one in use)
  KEEP="$(cd "$BASE/current" && pwd -P)"
  ls -1t "$BASE/versions" | tail -n +4 | while read -r v; do
    [ "$BASE/versions/$v" = "$KEEP" ] || rm -rf "$BASE/versions/$v"
  done
  echo "Otto $VER installed in $BASE (otto: $HOME/.local/bin/otto)"
fi

[ -n "$SERVICE" ] || exit 0
CONFIG="${OTTO_CONFIG:-$HOME/.config/otto/config.toml}"
joined() { grep -q '^\[device\]' "$CONFIG" 2>/dev/null; }

if [ "$(uname)" = Darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/io.github.otto.device.plist"
  LABEL=io.github.otto.device
  if [ -f "$PLIST" ]; then
    /usr/libexec/PlistBuddy -c "Delete :ProgramArguments" "$PLIST"
    /usr/libexec/PlistBuddy -c "Add :ProgramArguments array" -c "Add :ProgramArguments:0 string $OTTO" -c "Add :ProgramArguments:1 string daemon" "$PLIST"
  elif [ -z "$COPY" ] || joined; then
    mkdir -p "$(dirname "$PLIST")"
    cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$OTTO</string><string>daemon</string></array>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>$( [ -n "${OTTO_CONFIG:-}" ] && printf '\n    <key>OTTO_CONFIG</key><string>%s</string>' "$OTTO_CONFIG" )
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/otto-device.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/otto-device.log</string>
</dict>
</plist>
PLIST
  else
    echo "no service yet: join a hub with otto setup --hub <hub>"; exit 0
  fi
  plutil -lint "$PLIST" >/dev/null
  # Detached: this can run through the service itself (otto exec)
  nohup sh -c "sleep 2; launchctl bootout gui/$(id -u)/$LABEL 2>/dev/null; sleep 1; launchctl bootstrap gui/$(id -u) '$PLIST'" >/dev/null 2>&1 </dev/null &
  echo "otto-device (launchd $LABEL) runs $OTTO daemon; restarting"
  exit 0
fi

UNIT=/etc/systemd/system/otto-device.service
if [ -f "$UNIT" ]; then
  NEW="$(sed "s#^ExecStart=.*#ExecStart=$OTTO daemon#" "$UNIT")"
elif [ -z "$COPY" ] || joined; then
  NEW="$(cat <<UNITFILE
[Unit]
Description=Otto device: this machine on the Otto hub (its chats, and the otto CLI's way to the hub)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=$(id -un)
Environment=PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin$( [ -n "${OTTO_CONFIG:-}" ] && printf '\nEnvironment=OTTO_CONFIG=%s' "$OTTO_CONFIG" )
ExecStart=$OTTO daemon
Restart=always
RestartSec=3
# What it starts for chats (Remote Control servers in tmux, an agy turn) lives on: a restart of this one leaves them be.
KillMode=process

[Install]
WantedBy=multi-user.target
UNITFILE
)"
else
  echo "no service yet: join a hub with otto setup --hub <hub>"; exit 0
fi
if ! printf '%s\n' "$NEW" | sudo -n tee "$UNIT" >/dev/null 2>&1; then
  printf '%s\n' "$NEW" > /tmp/otto-device.service
  echo "couldn't write the service without a password. Do it yourself:"
  echo "  sudo cp /tmp/otto-device.service $UNIT && sudo systemctl daemon-reload && sudo systemctl enable otto-device && sudo systemctl restart otto-device"
  exit 0
fi
sudo -n systemctl daemon-reload
sudo -n systemctl enable otto-device >/dev/null 2>&1 || true
# Detached: this can run through the service itself (otto exec), which the restart stops
setsid nohup sh -c "sleep 2; sudo -n systemctl restart otto-device" >/dev/null 2>&1 </dev/null &
echo "otto-device (systemd) runs $OTTO daemon; restarting"
