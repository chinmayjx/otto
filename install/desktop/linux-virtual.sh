#!/usr/bin/env bash
# The linux-virtual desktop provider (docs/device-components.md): a desktop of this machine's own for the app's
# Desktop section, independent of its screen. TigerVNC's virtual display, an XFCE session on it with a D-Bus session of
# its own, and the window-fit helper (desktop-refit), as systemd units: otto-desktop-xvnc, -xfce, -refit. The VNC
# server listens on loopback only; otto-device bridges the app to it, through the hub.
#
#   install/desktop/linux-virtual.sh [--display N]     (default :1, so VNC on 127.0.0.1:5901)
#
# It installs packages with apt (sudo), writes the units, starts them, and points this machine's otto-device at the
# display ([device.desktop] vnc in the Otto config), then restarts it. It runs beside whatever desktop the machine's own
# screen has. Undo: sudo systemctl disable --now otto-desktop-{refit,xfce,xvnc}, and drop [device.desktop].
set -euo pipefail

N=1
while [ $# -gt 0 ]; do
  case "$1" in
    --display) N="${2#:}"; shift 2 ;;
    *) echo "usage: $0 [--display N]" >&2; exit 2 ;;
  esac
done
PORT=$((5900 + N))
HERE="$(cd "$(dirname "$0")" && pwd)"
# The refit unit runs its helper from the installed Otto when there is one: a checkout, or one version's folder, can go.
CURRENT="$HOME/.local/share/otto/current/install/desktop"
if [ -f "$CURRENT/desktop-refit" ]; then HERE="$CURRENT"; fi
USER_NAME="$(id -un)"
HOME_DIR="$HOME"
CONFIG="${OTTO_CONFIG:-$HOME/.config/otto/config.toml}"

# Taken: an X server that's running there (its lock names a live process); a socket left behind doesn't count.
LOCK_PID="$(tr -d ' ' < "/tmp/.X$N-lock" 2>/dev/null || true)"
if [ -n "$LOCK_PID" ] && kill -0 "$LOCK_PID" 2>/dev/null && ! systemctl is-active -q otto-desktop-xvnc; then
  echo "display :$N is taken here; pick another with --display" >&2
  exit 1
fi

echo "packages: TigerVNC, XFCE, and the tools desktop-refit and desktop-control use"
# Only what's missing: --no-upgrade leaves the machine's own packages at their versions.
# Without recommends: XFCE's would bring a display manager (lightdm), which asks to take over the machine's own screen.
sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-upgrade --no-install-recommends tigervnc-standalone-server \
  xfce4 xfce4-terminal xfce4-notifyd dbus-x11 at-spi2-core adwaita-icon-theme fonts-dejavu-core wmctrl x11-utils \
  python3 python3-gi gir1.2-atspi-2.0 xdotool x11-xserver-utils imagemagick >/dev/null

unit() { sudo tee "/etc/systemd/system/$1.service" >/dev/null; }

unit otto-desktop-xvnc <<UNIT
[Unit]
Description=Otto desktop: TigerVNC virtual display :$N (loopback only; otto-device bridges the app to it). Resizable live.
After=network.target
RequiresMountsFor=$HOME_DIR

[Service]
User=$USER_NAME
ExecStart=/usr/bin/Xvnc :$N -geometry 1600x900 -depth 24 -desktop $(hostname) -nolisten tcp -localhost=1 -rfbport $PORT -SecurityTypes None -AlwaysShared=1 -AcceptSetDesktopSize=1
Restart=on-failure

[Install]
WantedBy=multi-user.target
UNIT

unit otto-desktop-xfce <<UNIT
[Unit]
Description=Otto desktop: an XFCE session on display :$N
Requires=otto-desktop-xvnc.service
After=otto-desktop-xvnc.service

[Service]
User=$USER_NAME
RuntimeDirectory=otto-desktop
RuntimeDirectoryMode=0700
Environment=DISPLAY=:$N HOME=$HOME_DIR XDG_RUNTIME_DIR=/run/otto-desktop
# Chrome, Electron and Qt apps started here say what's in their windows (otto desktop ui); GTK's do anyway. Firefox's: the second.
Environment=QT_ACCESSIBILITY=1 GNOME_ACCESSIBILITY=1
ExecStart=/usr/bin/dbus-run-session -- /usr/bin/startxfce4
Restart=on-failure

[Install]
WantedBy=multi-user.target
UNIT

unit otto-desktop-refit <<UNIT
[Unit]
Description=Otto desktop: keep maximized windows on display :$N clickable all over after it is resized
Requires=otto-desktop-xvnc.service
After=otto-desktop-xfce.service

[Service]
User=$USER_NAME
Environment=DISPLAY=:$N
ExecStart=/usr/bin/python3 $HERE/desktop-refit
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now otto-desktop-xvnc otto-desktop-xfce otto-desktop-refit
sudo systemctl restart otto-desktop-refit # its unit may have changed; nothing on the desktop notices
echo "desktop: display :$N, VNC on 127.0.0.1:$PORT"

# This machine's otto-device bridges to it.
if grep -q '^\[device\.desktop\]' "$CONFIG" 2>/dev/null; then
  sed -i "/^\[device\.desktop\]/,/^\[/ s|^vnc *=.*|vnc = \"127.0.0.1:$PORT\"|" "$CONFIG"
else
  printf '\n[device.desktop]\nvnc = "127.0.0.1:%s"\n' "$PORT" >> "$CONFIG"
fi
if systemctl is-active -q otto-device; then sudo systemctl restart otto-device; echo "otto-device restarted: the app shows a Desktop for this machine"; fi
