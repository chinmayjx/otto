#!/bin/sh
# Otto.app: this Mac's Otto under its own name, so macOS asks for "Otto", not "node".
#
# macOS asks for permissions (files in Desktop, Documents and Downloads; the local network; ...) on behalf of the
# program that does the thing. Run by plain node, Otto's requests came from "node", and a grant to node is a grant to
# every Node script on the Mac. Otto.app holds a copy of Node as Contents/MacOS/Otto, with Otto's bundle id
# (io.github.otto.mac) and a Mach-O UUID of its own, signed ad hoc. Otto's own files stay outside it (the checkout, $OTTO), so updating Otto changes
# nothing in the app and macOS keeps what it was granted. After a Node upgrade, run this again (macOS asks once more).
#
# Then the background service (the LaunchAgent io.github.otto.device) and the otto command run through Otto.app.
#
#   install/macos/otto-app.sh [otto checkout, default: this script's]   NODE=/path/to/node to pick the Node
set -eu
OTTO="$(cd "${1:-$(dirname "$0")/../..}" && pwd)"
NODE="${NODE:-$(command -v node)}"
APP="$HOME/Applications/Otto.app"
EXE="$APP/Contents/MacOS/Otto"
PLIST="$HOME/Library/LaunchAgents/io.github.otto.device.plist"
LABEL=io.github.otto.device
[ -f "$OTTO/box/device/dist/main.js" ] || { echo "no Otto build in $OTTO (npm run build there first)" >&2; exit 1; }
[ -x "$NODE" ] || { echo "no node (set NODE=)" >&2; exit 1; }
NODEV="$("$NODE" --version | sed 's/^v//')"

# The app: Node under Otto's name
mkdir -p "$APP/Contents/MacOS"
cp "$NODE" "$EXE.new" && chmod 755 "$EXE.new"
# Its own identity, not Node's: macOS keeps the local network permission by the program's Mach-O UUID, and a plain
# copy of Node shares it with every other node on the Mac ("node" and "Otto" became two entries for one program, and
# Otto was cut off from the LAN with its switch on). So the copy gets a UUID of its own before it's signed.
"$NODE" -e 'const fs=require("fs"),f=process.argv[1],b=fs.readFileSync(f);if(b.readUInt32LE(0)!==0xfeedfacf)process.exit(0);let o=32;for(let i=b.readUInt32LE(16);i>0;i--){if(b.readUInt32LE(o)===0x1b)require("crypto").randomFillSync(b,o+8,16);o+=b.readUInt32LE(o+4)}fs.writeFileSync(f,b)' "$EXE.new"
mv "$EXE.new" "$EXE"
cat > "$APP/Contents/Info.plist" <<EOF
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
EOF
codesign --force --sign - --identifier io.github.otto.mac "$APP"
codesign --verify "$APP"

# The otto command, through the app
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/otto" <<EOF
#!/bin/sh
# Otto's CLI, from $OTTO, run by Otto.app (install/macos/otto-app.sh)
exec "$EXE" "$OTTO/cli/dist/main.js" "\$@"
EOF
chmod 755 "$HOME/.local/bin/otto"

# The service: an existing LaunchAgent keeps its settings (environment, logs) and runs through the app; else a new one
if [ -f "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c "Delete :ProgramArguments" "$PLIST"
  /usr/libexec/PlistBuddy -c "Add :ProgramArguments array" -c "Add :ProgramArguments:0 string $EXE" \
    -c "Add :ProgramArguments:1 string $OTTO/box/device/dist/main.js" "$PLIST"
else
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$EXE</string><string>$OTTO/box/device/dist/main.js</string></array>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/otto-device.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/otto-device.log</string>
</dict>
</plist>
EOF
fi
plutil -lint "$PLIST" >/dev/null

# Restart it from the new plist; detached, as this may run through the service itself (otto exec)
nohup sh -c "sleep 2; launchctl bootout gui/$(id -u)/$LABEL 2>/dev/null; sleep 1; launchctl bootstrap gui/$(id -u) '$PLIST'" >/dev/null 2>&1 </dev/null &
echo "Otto.app (node $NODEV) at $APP; otto-device and the otto command run through it (restarting in a few seconds)"
