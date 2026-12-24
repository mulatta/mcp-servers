# YouTube MCP

An MCP server for your own YouTube account. An assistant can use it to:

- read playlists, Watch Later, liked videos, the watch history, subscriptions and the
  subscription feed
- search the watch history, search or sort a channel's videos, and filter a playlist
- change playlists, likes, subscriptions and notification bells, if you allow it

## How it works

```mermaid
flowchart LR
    client["MCP client"] -->|"stdio or HTTP"| server["YouTube MCP server"]
    server -->|"reads cookies over CDP"| browser["Your browser,<br/>signed in to YouTube"]
    server -->|"sends requests with the cookies"| youtube["YouTube"]
```

The server has no login of its own. It reads the YouTube cookies from a browser in which you
are signed in, over the Chrome DevTools Protocol (CDP). It then sends its requests to YouTube
itself, and does not click or open pages in the browser.

## Prerequisites

- A YouTube account that has a channel. The server identifies the account by its channel ID.
- Chrome or Chromium, for a local setup. The server setup runs its own in a container.
- [Nix](https://nixos.org/download/) with flakes, or Node.js 24.2 or newer with npm and git.

## Choose a setup

| | Local | Server |
| --- | --- | --- |
| Runs on | your own computer | a machine that is always on |
| Browser | a window on your desktop | Chromium in a container |
| Started by | your MCP client, when it needs it | systemd |
| Your client needs | a command (stdio) | a URL and a token (HTTP) |
| Good for | one computer, or trying it out | several computers or clients |

Both work with any MCP client that supports the transport.

## Local setup

### 1. Start the browser and sign in

Start the browser with a debugging port and a profile of its own. The separate profile keeps
your everyday browsing out of the server's reach.

```sh
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.local/share/youtube-mcp-browser"
```

The command may have another name on your system, such as `google-chrome`. Sign in to YouTube in
that window, and keep the page open.

### 2. Add the server to your client

Your client starts the server itself, so there is no address to enter. Add a stdio server with
one of the configurations below. Many clients take it as JSON in this form. Others have their own
format or a command for it, with the same values.

#### With Nix

```json
{
  "mcpServers": {
    "youtube": {
      "command": "nix",
      "args": ["run", "github:mulatta/mcp-servers#youtube"]
    }
  }
}
```

The first start builds the server. If your client gives up waiting, run
`nix run github:mulatta/mcp-servers#youtube` once by hand.

#### Without Nix

Get the server and its dependencies:

```sh
git clone https://github.com/mulatta/mcp-servers
cd mcp-servers/mcp_servers/youtube
npm ci
```

Then use the full path of `src/index.ts`:

```json
{
  "mcpServers": {
    "youtube": {
      "command": "node",
      "args": ["/path/to/mcp-servers/mcp_servers/youtube/src/index.ts"]
    }
  }
}
```

To update, run `git pull` and `npm ci` there.

## Server setup

[Run on a server with Neko](docs/deployment.md) goes through the whole setup. At the end, your
client needs two values:

- URL: `http://127.0.0.1:8765/mcp` through an SSH tunnel, or `https://<your host>/mcp` behind a
  TLS proxy
- Header: `Authorization: Bearer <token>`

## Try it

Ask the assistant, for example:

- "Which videos in my Watch Later are shorter than ten minutes?"
- "Find the video about sourdough that I watched recently."
- "What are the most popular videos of the first channel I subscribe to?"
- "Make a playlist from these videos." This one needs [write access](#allow-writes).

## If it does not work

| Error | What to do |
| --- | --- |
| `BROWSER_UNAVAILABLE` | Start the browser of your setup, and keep a page open. |
| `AUTH_REQUIRED` | Sign in to YouTube in that browser. |

[Errors](docs/errors.md) lists the other codes.

## Security

Never open port 9222 to a network. It gives full control of the browser and of the accounts in
it. To use a browser on another machine, forward the port over SSH.

## Allow writes

The server only reads by default. `YOUTUBE_WRITES` turns on groups of write tools: `playlist`,
`rating`, `subscription`, `notification`, or `all`. Turn on only what you need, because some of
the tools delete things. [Write tools](docs/write-tools.md) describes each one.

In a local setup, set it in the client, next to `command`:

```json
"env": { "YOUTUBE_WRITES": "playlist" }
```

In a server setup, set it in the systemd service.

## Documentation

To use the server:

- [Read tools](docs/read-tools.md): inputs, result fields, paging
- [Write tools](docs/write-tools.md): groups, inputs, how a write is confirmed
- [Errors](docs/errors.md): each code and what to do
- [Configuration](docs/configuration.md): environment variables, stdio and HTTP
- [Run on a server with Neko](docs/deployment.md): a complete example
- [Operations](docs/operations.md): HTTP request checks, the browser session, logs

To work on it:

- [Development](docs/development.md): setup, tests, live checks
- [YouTube behaviour](docs/upstream.md): what the server depends on and does not control
- [Verification](docs/verification.md): what has been checked against live YouTube. Writes have
  not been checked live since the server moved to Node.js.
