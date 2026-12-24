# Operating the YouTube MCP

## HTTP requests

The server checks each request in this order:

1. the hostname in `Host` against the allowlist (403)
1. the token in `Authorization: Bearer`, with a constant-time comparison (401)
1. the path `/mcp` (404)
1. the method `POST` (405)

A rejection logs `http.rejected` with the status only. `Host` is compared without
its port. The allowlist accepts one host in several spellings, and a malformed
entry stops the server at startup.

Every request gets a new MCP server, but all requests share one browser session
and one cursor store. This has three effects:

- Concurrent clients share one session refresh.
- A cursor works from any client, and all clients share the limit of 128 cursors.
- Every session renewal expires every cursor, and so does an authentication failure in
  any request.

A client that disconnects cancels its request. Every response carries
`Connection: close` and ends its connection. A client once left half-closed
connections open and used up the file descriptors of the relay in front of the
server.

## Browser session

The first call reads cookies over CDP from an open page in the browser's default
context. Only cookies that apply to `https://www.youtube.com/` enter the YouTube.js
session, and they stay in memory. The server uses no cookie file, browser profile
or disk cache, and runs no JavaScript in a page.

A session lasts at most five minutes. If YouTube refuses a read for lack of
authentication, the server reads the cookies again once. It needs exactly one
stable channel ID to identify the account, and fails without one.

`YOUTUBE_CDP_URL` accepts only an HTTP or HTTPS origin, without credentials, path,
query or fragment. No tool can change it. The server rejects redirects during CDP
discovery and checks the WebSocket address that it is given.

### What a request can reach

Every authenticated request names the routes that it may reach, and the server
compares the whole path against them. A read may reach only `browse`. A write may
reach only its own route. A move and a bell change first read through `browse`.
A request to any other path never leaves the process.

### What this does not protect

CDP and Google cookies can do much more than these tools. Turning tools off does
not reduce that. JavaScript cannot guarantee that a secret is erased from memory,
so restrict access to the process memory and to core dumps.

## Logging

The server writes one JSON object per line to stderr. `YOUTUBE_LOG_LEVEL` selects
`error`, `warn`, `info` (the default) or `debug`. Each record has
`schema_version: 1`, a UTC `timestamp`, a `level` and a fixed `event`.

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

Records hold only generated correlation IDs, fixed names, limits, counts,
durations, cache states, error codes, HTTP statuses and key names from YouTube's
answers. They never hold cookies, tokens, CDP addresses, IDs, titles, search or
filter text, cursors, or raw requests and responses. They hold no hashes of these
either. Do not turn on YouTube.js's own logging, because it can print session data.

This is not a complete audit log. At most 256 records or 256 KiB wait to be
written. Beyond that the server drops new records and later reports the number in
`logs.dropped`. If stderr breaks, logging stops and the server keeps running.
Shutdown waits for the log at most one second. Collecting and keeping the log is
up to the operator.

### Timing

The duration in `request.end` starts after the input is validated. It ends when
the result or error is known, so it leaves out transport and startup. At `debug`,
these stages are timed too:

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

A stage includes the stages inside it, so do not add durations up. Requests that
wait for the same sign-in point to it with one `refresh_id`. `auth_cache` is
`hit`, `miss`, `shared` or `mixed`. `page_cache` is `miss`, `buffer`, `replay` or
`shared`, and is absent if the call did not get that far.

### After `WRITE_OUTCOME_UNKNOWN`

Look for `upstream.write` at `debug`:

- A 2xx status means that the answer lacked the confirmation. The key names show what
  it held instead.
- A 5xx status, or none, means that YouTube or the connection failed.
- After a timeout or a cancelled call there is no such record. `request.end` shows
  `timeout` or `cancelled`.

Only
plain camelCase words are logged, so an ID that YouTube uses as a key is left out.
