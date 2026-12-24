# Operating the YouTube MCP

## HTTP requests

Each request is checked in this order: `Host` hostname against the allowlist
(403), `Authorization: Bearer` with a constant-time comparison (401), path
`/mcp` (404), and method `POST` (405). Rejections log `http.rejected` with the
status only. `Host` is matched by hostname without the port; repeated
spellings of one host are accepted, malformed entries refuse to start. Keep
the listener on loopback and put TLS in front; the server speaks plain HTTP.

Every request gets a fresh MCP server; all requests share one browser session,
so concurrent clients share one refresh and one cursor store. Cursors work
across clients but compete for the same 128-entry limit, and an authentication
failure in any request expires every outstanding cursor. A client that
disconnects cancels its request. Every response, including rejections, carries
`Connection: close` and ends its connection: answers are stateless JSON, and a
client that left half-closed keep-alive sockets open once exhausted the file
descriptors of the relay in front of the server.

## Browser session boundary

Authentication is lazy: the first call reads cookies from an existing page in
the browser's default context over CDP. Only cookies applicable to
`https://www.youtube.com/` enter the in-memory YouTube.js session. No cookie
file, profile database or disk cache is used, and no page JavaScript runs.

Only HTTP(S) CDP origins are accepted; credentials, path prefixes, query
strings and fragments are rejected. Tools cannot override the endpoint. CDP
discovery redirects are rejected and the WebSocket authority is checked. Run
the server on the browser's host so CDP stays on loopback, or reach a remote
browser through an operator-managed SSH tunnel. Never expose CDP: it grants
full control of the browser.

On `AUTH_REQUIRED`, sign into the intended YouTube account in the browser and
keep a default-context page open. There is no automatic login, tab creation,
navigation or account switching. A stable channel ID must be readable; missing
or ambiguous identity fails closed. Snapshots last at most five minutes; a
clear authentication failure on a read causes at most one reacquisition.

Every authenticated request names the routes it may reach, and the transport
compares the whole request path against them: reads may reach only `browse`,
and each write tool only its own route (plus `browse` for the reads a move or
bell change needs). Requests to any other path never leave the process.
Cookie strings and client objects live only in process memory; JavaScript
cannot guarantee zeroization, so protect process memory and core dumps with
deployment controls. CDP and Google cookies grant more than this server's
tools; restricting the tools does not reduce those privileges.

## Logging

`YOUTUBE_LOG_LEVEL` selects `error`, `warn`, `info` (default) or `debug`.
Records are JSONL on stderr with `schema_version: 1`, UTC `timestamp`, `level`
and a fixed `event`. Fields are limited to generated correlation IDs, fixed
stage, tool and result names, limits, counts, durations, cache states, safe
error codes, HTTP statuses and YouTube response key names. Cookies, tokens, CDP URLs, account, video, playlist and channel
IDs, titles, cursors and raw requests or responses are never logged, nor are
their hashes. Requested results stay on stdout (stdio) or in the HTTP body.

| Event | Level | Content |
| --------------------------- | ---------- | -------------------------------------------------------------- |
| `server.start` | info | enabled write groups, if any |
| `server.stop` | info | `SIGINT`, `SIGTERM` or `transport_closed` |
| `server.fatal` | error | fixed code `PROCESS_FAILURE` |
| `config.invalid` | error | configuration code |
| `http.rejected` | warn | HTTP status |
| `request.end` | info, warn | tool, `limit` for reads, outcome, safe code, duration, cache states |
| `logs.dropped` | warn | count of records lost to backpressure |
| `stage.start`/`stage.end` | debug | stage boundaries, see below |
| `upstream.write` | debug | a sent write's HTTP status, whether its answer confirmed it, and the key names of the answer and its actions |

The writer keeps at most 256 records or 256 KiB pending; on saturation new
records are dropped and later counted in `logs.dropped`. A broken sink
disables diagnostics without recursion, and closing waits at most one second.
This is not a lossless audit log; capture, rotation and retention belong to
the operator. Shutdown paths share one idempotent `server.stop`.

`request.end` timing starts after input validation and ends when the result or
safe failure is decided; it excludes serialization, transport and startup. At
debug, stages mark these inclusive boundaries:

| Stage | Meaning |
| ------------------ | ----------------------------------------------------- |
| `auth.wait` | Snapshot acquisition or waiting on a shared refresh |
| `auth.refresh` | One shared authentication acquisition |
| `cdp.connect` | Discovery HTTP and WebSocket connection |
| `cdp.cookies` | Default-context selection, cookie read, and detach |
| `auth.identity` | Client creation and stable account verification |
| `upstream.request` | Browse execution through body consumption and parsing |
| `normalize` | Local page normalization |
| `pagination` | Page assembly, cursor management, and nested waits |

`upstream.write` explains a `WRITE_OUTCOME_UNKNOWN` after the fact: the
status shows a refused or failed request, and the key names show what an
unconfirmed answer held instead. Only names that are plain camelCase words
are kept, so an ID used as a key is left out.

Nested stage durations are inclusive; do not add them. A shared
authentication has its own `refresh_id`, linked from each waiting request.
`auth_cache` is `hit`, `miss`, `shared` or `mixed`; `page_cache` is `miss`,
`buffer`, `replay` or `shared`, omitted when not reached. Do not enable
upstream verbose logging: it can expose session material.
