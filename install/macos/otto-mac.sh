#!/bin/sh
# Builds otto-mac, the Mac helper behind `otto desktop`, beside its source when that's newer. Part of box/device's build;
# nothing to do off a Mac. Without swiftc (Xcode's command line tools) Otto works, but for `otto desktop`.
set -eu
[ "$(uname)" = Darwin ] || exit 0
cd "$(dirname "$0")"
[ otto-mac -nt otto-mac.swift ] && exit 0
if ! xcrun --find swiftc >/dev/null 2>&1; then echo "otto-mac not built: no swiftc (xcode-select --install)" >&2; exit 0; fi
xcrun swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13" otto-mac.swift -o otto-mac.new
mv -f otto-mac.new otto-mac
