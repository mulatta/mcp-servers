# Configuration

| Variable | Default | Meaning |
| ---------------------------- | ----------------------- | ------------------------------------------------------------- |
| `YOUTUBE_CDP_URL` | `http://127.0.0.1:9222` | CDP endpoint of the signed-in browser |
| `YOUTUBE_WRITES` | unset (read-only) | Write groups to expose, see [Write tools](tools.md#write-tools) |
| `YOUTUBE_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` |
| `YOUTUBE_TRANSPORT` | `stdio` | `stdio` or `http` |
| `YOUTUBE_HTTP_PORT` | required for HTTP | TCP port, 1–65535 |
| `YOUTUBE_HTTP_TOKEN_FILE` | required for HTTP | File holding the bearer token on one line |
| `YOUTUBE_HTTP_HOST` | `127.0.0.1` | Listen address |
| `YOUTUBE_HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1` | Comma-separated hostnames accepted in `Host` |

An invalid log level, transport, HTTP setting or write group logs
`config.invalid` with a fixed code (`INVALID_LOG_LEVEL`, `INVALID_TRANSPORT`,
`INVALID_HTTP_CONFIG`, `INVALID_WRITES`) and exits 1 before serving. An invalid
`YOUTUBE_CDP_URL` fails later: every tool call returns `BROWSER_UNAVAILABLE`.

The flakelet module has the same settings as `listenAddress`, `port`, `allowedHosts`,
`tokenFile`, `cdpUrl`, `logLevel` and `writes`.

## Stdio

This is the default. Stdout carries only MCP messages, and logs go to stderr. Listing the tools
needs no browser. The [local setup](../README.md#local-setup) shows how to add the server to a
client.

## HTTP

Set `YOUTUBE_TRANSPORT=http`, `YOUTUBE_HTTP_PORT` and `YOUTUBE_HTTP_TOKEN_FILE`. The server
answers stateless Streamable HTTP at `/mcp`. The token must be at least 32 visible ASCII
characters without spaces. One trailing newline in the file is ignored.

The server speaks plain HTTP, so keep it on loopback and put TLS in front.
[Run on a server with Neko](deployment.md) is a complete example. [Operations](operations.md)
covers the request checks and what concurrent clients share.
