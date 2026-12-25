# Developing the YouTube MCP

## Setup

From the repository root:

```sh
nix develop .#youtube
cd mcp_servers/youtube
npm ci
npm run check   # typecheck and Prettier
npm test        # protocol suite, no browser or account
```

`npm run format` formats the TypeScript and JSON of this package. `nix fmt`, run from
the repository root, formats Markdown and everything else.

Node runs the TypeScript sources directly but does not check their types.
Dependencies are pinned in `package.json` and `package-lock.json`, and the Nix build
reads both. `nix/youtube.nix` holds the package, and `nix/flakelet-youtube.nix` the
service module.

## Tests

`npm test` runs the protocol suite against local fixtures. No test touches a browser
or an account. The suite covers:

- a real server process with an MCP client, from tool discovery to shutdown
- refused input, error codes, deadlines and cancellation
- HTTP requests that must be refused
- each write tool's input checks, request body, confirmation and
  `WRITE_OUTCOME_UNKNOWN`

The flake checks also build the package with its tests, build the flakelet units,
and run a NixOS VM test of the HTTP service.

## Live checks

Get the account owner's approval before every live check. The smoke check only reads.
It asks each list tool for five items, then reads the details of one playlist. It
prints counts, null fields, codes and timings:

```sh
YOUTUBE_LIVE_READONLY=1 YOUTUBE_CDP_URL=http://127.0.0.1:9222 npm run test:live
```

Without the opt-in it exits before contacting CDP.

### Test browser

Live feature tests use a separate Google account in a local browser, so they never
change your own account. `npm run live:setup` manages that browser. It is a rootless
podman container from the same pinned Neko image as production. Every port is bound
to `127.0.0.1`, and the profile is in `$XDG_DATA_HOME/youtube-mcp/live-neko`. The
first start pulls an image of about 1.5 GB.

1. Copy `.env.test.example` to `.env.test`. If setup reports that a port is taken,
   change that port.
1. Set `YOUTUBE_LIVE_PERSONAL_ACCOUNT_ID` to your own channel ID. Setup and
   every live write refuse that account.
1. Run `npm run live:setup`. It starts the browser, prints how to reach its UI, and
   waits for the test account. The default wait is ten minutes. To change it,
   run `npm run live:setup -- --timeout <minutes>`.
1. Open the UI, join with the admin password from the generated `neko.env`,
   take control, and sign in to the test account on youtube.com.
1. Create a YouTube channel for the test account (profile menu, then *Create
   a channel*). Without one, the account has no channel ID and every read
   fails with `AUTH_REQUIRED`.

Setup then writes the account to `YOUTUBE_LIVE_ACCOUNT_ID` in `.env.test`. It removes
a `YOUTUBE_LIVE_CDP_URL` that names another browser, and leaves other lines alone. At
the end, on a timeout and on Ctrl-C, it stops the browser and keeps the sign-in.
`--keep` leaves the browser running.

If you join but see no screen, your browser blocks WebRTC on loopback. In Firefox, set
`media.peerconnection.ice.loopback` to `true` in `about:config`. Start Chromium with
`--allow-loopback-in-peer-connection`. From another machine, forward the UI port and
the media port (TCP) to the same port numbers there.

These commands follow `npm run live:setup --`:

| Command | Effect |
| --- | --- |
| `up` | starts the browser |
| `status` | shows whether the container and DevTools are up |
| `check` | reads the account and lists the `.env.test` keys that would change |
| `check --write` | changes those keys |
| `down` | stops the container and keeps the profile |
| `down --purge` | stops the container and deletes the profile |

### Live feature tests

`npm run live:test` starts the test browser, checks that it holds
`YOUTUBE_LIVE_ACCOUNT_ID`, runs `tests/live/`, and stops the browser again.
A browser that was already running stays up.

```sh
npm run live:test                      # reads only
npm run live:test -- --writes             # reads and writes; clears the test account
npm run live:test -- --writes -- e2e      # one file; arguments after the second -- go to vitest
```

`--keep` leaves the browser running. Set `YOUTUBE_LIVE_LOG` to a file to collect the
debug logs, which hold no IDs. To run the suite without managing the browser, use
`npm run test:live:features` with `YOUTUBE_LIVE=1`, and `YOUTUBE_LIVE_WRITES=1` for
writes. Without `YOUTUBE_LIVE=1`, every live test is skipped.

Writes need both `YOUTUBE_LIVE_ACCOUNT_ID` and `YOUTUBE_LIVE_PERSONAL_ACCOUNT_ID`, and
the two must differ. Before any write, each file checks the signed-in account. It
stops if that is your own account or any other than the test account.

| File | What it checks |
| --- | --- |
| `reads.test.ts` | reads; needs a watch history, and a Watch Later video of 1 to 20 minutes with an "a" in its title |
| `e2e.test.ts` | every write tool, each change read back |
| `http.test.ts` | the HTTP transport: instructions, tool list, a read, a refused token, closed connections, a playlist write |
| `comments.test.ts` | a comment and a reply, read back and deleted; needs `YOUTUBE_LIVE_COMMENT_VIDEO_ID` |
| `outcome.test.ts` | `WRITE_OUTCOME_UNKNOWN`, by dropping or delaying YouTube's answer |

**`e2e.test.ts` clears the test account** at the start and at the end. It deletes the
playlists, empties Watch Later, removes likes and unsubscribes from every channel. It
needs no prepared data. It also plays one video in the browser, which stays in the
watch history, because no tool can remove it.

A full run with writes takes about three minutes. A failure names the step but prints
no IDs or titles. Record a run in [verification.md](verification.md).

## Measuring latency

There is no benchmark command. Use an existing MCP client and collect stderr
separately. `test:live` is a smoke check, not this procedure.

1. Get the account owner's approval for the tools, limits, conditions, repeats,
   preparation reads and time budget. Otherwise use local fixtures.
1. Fix the tool, input limit, environment and log level. Run one call at a time,
   and keep a separate log for each condition. The defaults are five attempts per
   condition and five minutes in total, preparation and startup included. Cancel
   the current request when the time is over.
1. Measure one or more of these conditions:
   - **Cold authentication.** Start a new MCP process for each attempt. The
     measured call is its first authenticated read.
   - **Warm authentication.** In one process, make one preparation read. Then
     repeat the same input without a cursor, and check for `auth_cache=hit`.
   - **Cursor replay.** Get a cursor and call it once. Then repeat that same cursor, and
     check for `page_cache=replay`. Skip this condition if no cursor exists, and say so.
1. Stop on `AUTH_REQUIRED`, `ACCOUNT_CHANGED`, `UPSTREAM_BLOCKED` or
   `RATE_LIMITED`. Count other failures apart from the successful samples.

For each condition, report these values:

- the number of attempts, preparation reads and successes
- failures with their codes, skips, missing logs and the reason for stopping
- the median, minimum and maximum of the server duration, the client round trip
  and the startup time, each in its own column

Write **N/A** where there is no sample. A missing log is not a failed call and not
a zero duration. Never record IDs, titles or cursors. Debug logging adds time, so
state the log level. Five samples are too few for a p95 or a pass limit.
