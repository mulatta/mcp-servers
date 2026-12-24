# Run on a server with Neko

This page sets up a browser and the MCP server on a Linux machine without a screen.
[Neko](https://github.com/m1k1o/neko) runs Chromium in a container and shows it in a web
page, so that you can sign in from another machine.

```mermaid
flowchart LR
    subgraph yours["Your machine"]
        client["MCP client"]
        screen["Web browser"]
    end
    subgraph host["Server"]
        mcp["YouTube MCP server<br/>:8765"]
        cdp["youtube-cdp<br/>:9222"]
        neko["youtube-neko: Chromium<br/>screen :8080, video :59000"]
    end
    client -->|"SSH tunnel or TLS proxy"| mcp
    screen -->|"SSH tunnel, to sign in"| neko
    mcp -->|"CDP"| cdp --> neko
    mcp --> youtube["YouTube"]
```

Every port listens on `127.0.0.1` only. All services run as an ordinary user. You need
systemd, Podman 5.3 or newer with pasta, and the server's own
[prerequisites](../README.md#prerequisites).

## 1. Prepare the files

Run this on the server:

```sh
umask 077
mkdir -p ~/youtube-mcp/profile ~/.config/containers/systemd ~/.config/systemd/user
cd ~/youtube-mcp
random() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
from_image() { podman run --rm --entrypoint cat ghcr.io/m1k1o/neko/chromium:3.2.0 "$1"; }

from_image /etc/neko/supervisord/chromium.conf |
  sed -e '/--bwsi/d' \
    -e 's#--user-data-dir=.*#--user-data-dir=/home/neko/profile --remote-debugging-port=9222#' \
    > chromium.conf
from_image /etc/chromium/policies/managed/policies.json |
  sed 's/"DeveloperToolsAvailability": 2/"DeveloperToolsAvailability": 1/' \
    > policies.json

cat > neko.env <<EOF
NEKO_MEMBER_MULTIUSER_USER_PASSWORD=$(random)
NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD=$(random)
EOF

random > token
```

The image is not made for CDP, so the commands change three of its settings:

- They open the CDP port.
- They turn off guest mode, which would forget your sign-in.
- They set `DeveloperToolsAvailability` to 1. With the image's value, the port is open but
  every call returns `BROWSER_UNAVAILABLE`.

## 2. Start the browser

Save this as `~/.config/containers/systemd/youtube-neko.container`:

```ini
[Container]
ContainerName=youtube-neko
Image=ghcr.io/m1k1o/neko/chromium:3.2.0
HostName=neko
User=0
Group=0
UserNS=keep-id:uid=1000,gid=1000
ShmSize=1g
Network=pasta:--ipv4-only
PublishPort=127.0.0.1:8080:8080/tcp
PublishPort=127.0.0.1:9222:9223/tcp
PublishPort=127.0.0.1:59000:59000/tcp
Volume=%h/youtube-mcp/profile:/home/neko/profile
Volume=%h/youtube-mcp/chromium.conf:/etc/neko/supervisord/chromium.conf:ro
Volume=%h/youtube-mcp/policies.json:/etc/chromium/policies/managed/policies.json:ro
EnvironmentFile=%h/youtube-mcp/neko.env
Environment=NEKO_MEMBER_PROVIDER=multiuser
Environment=NEKO_WEBRTC_ICELITE=true
Environment=NEKO_WEBRTC_NAT1TO1=127.0.0.1
Environment=NEKO_WEBRTC_TCPMUX=59000

[Service]
ExecStartPre=/usr/bin/env rm -f %h/youtube-mcp/profile/SingletonLock %h/youtube-mcp/profile/SingletonCookie %h/youtube-mcp/profile/SingletonSocket
Restart=always

[Install]
WantedBy=default.target
```

Chromium opens CDP only on the loopback address inside its container, where a published port
does not reach it. A second container shares that network and passes port 9223 on. Save it as
`~/.config/containers/systemd/youtube-cdp.container`:

```ini
[Unit]
PartOf=youtube-neko.service

[Container]
Image=docker.io/alpine/socat:1.8.0.3
Network=youtube-neko.container
Exec=tcp-listen:9223,fork,reuseaddr tcp:127.0.0.1:9222

[Service]
Restart=always

[Install]
WantedBy=youtube-neko.service
```

Start both, and let them run while you are logged out:

```sh
systemctl --user daemon-reload
systemctl --user start youtube-neko youtube-cdp
loginctl enable-linger
curl http://127.0.0.1:9222/json/version
```

After a few seconds, `curl` prints the Chromium version. `ExecStartPre` removes the lock files
that a crash leaves in the profile, because Chromium may refuse to open it while they exist.

## 3. Sign in to YouTube

On your own machine, forward the UI and the video:

```sh
ssh -N -L 8080:127.0.0.1:8080 -L 59000:127.0.0.1:59000 your-server
```

1. Allow WebRTC on loopback in your browser. In Firefox, set
   `media.peerconnection.ice.loopback` to `true` in `about:config`. Start Chromium with
   `--allow-loopback-in-peer-connection`. Without this you can join but see no screen.
1. Open <http://127.0.0.1:8080>. Enter any name, and the admin password from `neko.env`.
1. Take control, open `youtube.com`, and sign in. Leave the page open.

Close the tunnel when you are done. The profile keeps the sign-in across restarts.

## 4. Start the MCP server

Install the server. With Nix:

```sh
nix profile install github:mulatta/mcp-servers#youtube
```

Save this as `~/.config/systemd/user/youtube-mcp.service`:

```ini
[Unit]
Description=YouTube MCP server

[Service]
ExecStart=%h/.nix-profile/bin/youtube-mcp
Environment=YOUTUBE_TRANSPORT=http
Environment=YOUTUBE_HTTP_PORT=8765
Environment=YOUTUBE_HTTP_TOKEN_FILE=%h/youtube-mcp/token
Restart=on-failure

[Install]
WantedBy=default.target
```

Without Nix, follow the [local setup](../README.md#without-nix) up to `npm ci`, and set
`ExecStart` to the full paths of `node` and `src/index.ts`.

```sh
systemctl --user daemon-reload
systemctl --user enable --now youtube-mcp
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8765/mcp
```

`401` means that the server runs and refuses a request without the token.

### On NixOS

With [flakelet](https://github.com/Mic92/flakelet), this replaces the unit above:

```nix
services.flakelets = {
  enable = true;
  services.youtube-mcp = {
    flake = "github:mulatta/mcp-servers";
    output = "flakelets.youtube";
    settings.tokenFile = "/path/to/token";
  };
};
```

[Configuration](configuration.md) lists the other settings.

## 5. Connect a client

Add a Streamable HTTP server to your client with these values:

- URL: `http://127.0.0.1:8765/mcp`
- Header: `Authorization: Bearer <token>`, with the token from `~/youtube-mcp/token` on the
  server

### Through an SSH tunnel

This is enough for one person. Keep the tunnel open on the client's machine:

```sh
ssh -N -L 8765:127.0.0.1:8765 your-server
```

### Through a TLS proxy

Use this for several machines. This is a complete Caddyfile:

```
youtube-mcp.example.com {
  reverse_proxy 127.0.0.1:8765
}
```

Add this to the service, or the server answers 403 to the proxy. The setting replaces the
default list, so keep the loopback names for the tunnel and the check in step 4:

```ini
Environment=YOUTUBE_HTTP_ALLOWED_HOSTS=localhost,127.0.0.1,youtube-mcp.example.com
```

The URL is then `https://youtube-mcp.example.com/mcp`.

## Before you leave it running

- Do not publish port 9222 or 8080. Each of them gives control of a browser that is signed
  in to your Google account.
- Turn on only the [write groups](tools.md#write-tools) that you need.
- Everyone with the token uses the same YouTube account. To replace the token, write a new
  one to the file and restart the server.
- When `AUTH_REQUIRED` comes back, repeat step 3.
