# Set it up

Start with one always-on hub, one Android phone and one computer that runs your agent. This guide uses a separate Linux hub with an HTTPS reverse proxy. Replace `door.example.com` with your own hostname throughout.

## 1. Run the hub

On the hub, use Git, Node.js 22 or newer and npm. Run the relay and its local CLI as the same user. The machine package only contains the client side, so build the relay from source.

```sh
git clone https://github.com/chinmayjx/otto
cd otto
npm ci
npm run build
```

For a fresh install, create a private pairing token. Keep an existing token if you already have one.

```sh
mkdir -p ~/.config/otto
(umask 077 && set -C && openssl rand -hex 32 > ~/.config/otto/token)
```

Add these settings to `~/.config/otto/config.toml`. If the file exists, merge the keys into their respective sections.

```toml
[relay]
tailnet_host = "127.0.0.1"
door_host = "127.0.0.1"
door_port = 9403

[phone]
box = "door.example.com"
door_url = "wss://door.example.com"
require_key = true
```

Start the relay from the repository root.

```sh
node box/relay/dist/main.js
```

Keep it running. For a persistent Linux service, adapt [otto-relay.service](https://github.com/chinmayjx/otto/blob/main/install/otto-relay.service) to your user, Node binary and checkout path.

Point your DNS record at the HTTPS proxy. Forward the door hostname to `127.0.0.1:9403` on the same host, including WebSocket upgrades for `/link` and `/pipe` and ordinary requests for `/go/`. For example, in a Caddyfile on the hub with a publicly resolvable domain:

```text
door.example.com {
    reverse_proxy 127.0.0.1:9403
}
```

Keep the local API and plain TCP ports private. The relay checks device keys. An interactive login page in front of the WebSockets will block the app. If you also use Cloudflare Access, configure service tokens before pairing. See the [config example](https://github.com/chinmayjx/otto/blob/main/install/config.example.toml) and [security model](https://getotto.sh/docs/security/).

## 2. Pair Android

Build the app on a development computer from the same checkout revision. You’ll need JDK 17 or newer, Android SDK 35 and an Android 12+ phone. Set `sdk.dir` in `android/local.properties` if needed. From the repository root:

```sh
cd android
./gradlew assembleRelease -Potto.extraLinkHosts=door.example.com
```

Install `app/build/outputs/apk/release/app-release.apk` on the phone. The release variant handles `otto://` pairing links. It uses the debug signing key unless you [configure release signing](https://github.com/chinmayjx/otto/tree/main/android). Keep the same signing key for updates.

From another terminal in the **hub checkout**, generate the pairing link. Install `qrencode` for the QR option or omit `--qr` to print just the link.

```sh
node cli/dist/main.js pair --qr
```

1. Scan the code or open the private link on the phone. Check the host and confirm pairing. Keep the link secret. Its token can enroll a new phone.
2. Open Otto and follow the prompts for the overlay and accessibility service. Review what each permission allows. APK installs and log access are separate options.
3. In Android settings, open **Apps → Otto → Open by default** and enable the door hostname. Turn on the Otto handle and check the connection in the app.

The app creates a signing key in the Android Keystore. With `require_key = true` the relay requires a signed connection. The token still authorizes enrollment of new keys. See [phone authentication](https://getotto.sh/docs/security/#the-phone).

## 3. Install on a Linux machine or Mac

Build a package on a computer with the **same OS and CPU architecture** as the target. In a fresh checkout, install dependencies with `npm ci` first. Run this from the repository root with Node.js 22+:

```sh
node tools/package.mjs
```

Copy the matching archive from `dist-packages/` to the target computer and unpack it. Inside the extracted directory, run:

```sh
./install.sh
export PATH="$HOME/.local/bin:$PATH"
otto help
```

The package includes Node, the CLI, the device service, adapters and desktop helpers. The target needs neither Node nor a checkout. Add `~/.local/bin` to your shell’s PATH permanently if needed. For a local build and install on the same computer, `node tools/package.mjs --install` combines these steps.

### Join the hub

Read [what a connected machine can access](https://getotto.sh/docs/security/) before enrolling it. The default setup also configures Claude Code for this user. Add `--no-agents` to leave agent settings alone.

```sh
otto setup --hub wss://door.example.com --name laptop
```

Match the six digits on your phone and the computer before approving. Setup writes the device configuration and starts `otto daemon` through systemd on Linux or launchd on macOS. On Linux, follow any printed service installation instructions if sudo needs a password.

Without the phone, run `node cli/dist/main.js devices joins` and then `node cli/dist/main.js devices approve <id>` on the hub after checking the digits. Alternatively, create a single-use code with `node cli/dist/main.js devices invite` on the hub and append `--code <code>` to the setup command. Codes expire after 30 minutes.

### Check the connection

On the enrolled machine, sign in to the agents you use and run:

```sh
otto devices
otto sessions list --device all
otto link file ~
```

Look for your machine marked online. Open the last command’s link on your phone. It should open your home folder in Files. In Chats, tap **+** and choose a machine, agent and project folder to start a session.

## If something is missing

- **No chats?** Make sure the device service can find the installed agents on its PATH. The Android Chats list currently polls machines advertising Claude Code. If only Codex or Antigravity is installed, try `otto sessions list --device laptop --all` directly. See [chat providers](https://getotto.sh/docs/cli/#chat-providers) to add another agent.
- **No terminal?** Install tmux and Python 3 on the machine and restart the device service. Desktop sharing needs [platform-specific setup](https://github.com/chinmayjx/otto/blob/main/docs/device-components.md).
- **Link opens in the browser?** Check the build’s extra link hosts and Android’s supported web addresses. The hostname must match the paired door.
- **Updating a machine?** Build and install a new matching archive. The installer switches the current version and restarts the service. An enrolled machine keeps its configuration.

For a first task, try [searching sessions](https://getotto.sh/docs/cli/#your-machines) or [opening a browser tab](https://getotto.sh/docs/cli/#the-phones-browser).
