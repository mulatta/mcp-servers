# Instagram MCP

An MCP server for the saved posts of your own Instagram account. An assistant can use it to:

- list your collections
- read all saved posts, one collection, or only the posts that are in no collection
- save and unsave posts
- create, rename, fill, empty and delete collections

It only reads until you enable writes with [`INSTAGRAM_WRITES`](#writes). The writes have not been
checked against live Instagram yet. They have run only against the fake Instagram of the tests.

## How it works

```mermaid
flowchart LR
    client["MCP client"] -->|"stdio or HTTP"| server["Instagram MCP server"]
    server -->|"reads cookies over CDP"| browser["Your browser,<br/>signed in to Instagram"]
    server -->|"sends requests with the cookies"| instagram["Instagram"]
```

The server has no login of its own. It reads the Instagram cookies from a browser in which you
are signed in, over the Chrome DevTools Protocol (CDP). It then sends its requests to Instagram
itself, and does not click or open pages in the browser.

Instagram has no public API for saved posts. The server uses the website's own
requests, so a change to the website can break it, and Instagram can restrict an account that it
takes for a bot.

## Prerequisites

- Chrome or Chromium.
- [Nix](https://nixos.org/download/) with flakes, or Node.js 24.2 or newer with npm and git.

## Setup

### 1. Start the browser and sign in

Start the browser with a debugging port and a profile of its own. The separate profile keeps
your everyday browsing out of the server's reach.

```sh
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.local/share/instagram-mcp-browser"
```

The command may have another name on your system, such as `google-chrome`. Sign in to Instagram
in that window, and keep a page open.

### 2. Add the server to your client

Your client starts the server itself. Add a stdio server with one of these configurations.

With Nix:

```json
{
  "mcpServers": {
    "instagram": {
      "command": "nix",
      "args": ["run", "github:mulatta/mcp-servers#instagram"]
    }
  }
}
```

Without Nix, clone the repository, run `npm ci` in `mcp_servers/instagram`, and use the full path
of `src/index.ts`:

```json
{
  "mcpServers": {
    "instagram": {
      "command": "node",
      "args": ["/path/to/mcp-servers/mcp_servers/instagram/src/index.ts"]
    }
  }
}
```

### HTTP

To share one server between clients, set `INSTAGRAM_TRANSPORT=http`, `INSTAGRAM_HTTP_PORT` and
`INSTAGRAM_HTTP_TOKEN_FILE`. The server answers stateless Streamable HTTP at `/mcp`. Each client
sends the header `Authorization: Bearer <token>`. The server speaks plain HTTP, so keep it on
loopback and put a TLS proxy in front.

### Server with flakelet

The flake exports `flakelets.instagram` for hosts that run
[flakelet](https://github.com/Mic92/flakelet). It runs the HTTP server as a hardened systemd
service on `127.0.0.1:8767`. `tokenFile` is required. `cdpUrl`, `listenAddress`, `port`,
`allowedHosts`, `logLevel` and `writes` are optional. `writes` is a list of
[write groups](#writes). The browser is not part of it.

### Writes

Set `INSTAGRAM_WRITES` to enable groups of [write tools](#write-tools). Without it, clients do not
see these tools.

| Value | Tools |
| --- | --- |
| `save` | Save and unsave posts |
| `collection` | Create, rename and delete collections, and add or remove their posts |
| `save,collection` or `all` | Both |

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `INSTAGRAM_CDP_URL` | `http://127.0.0.1:9222` | CDP endpoint of the signed-in browser |
| `INSTAGRAM_WRITES` | empty, read-only | Comma-separated [write groups](#writes), or `all` alone |
| `INSTAGRAM_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` |
| `INSTAGRAM_TRANSPORT` | `stdio` | `stdio` or `http` |
| `INSTAGRAM_HTTP_PORT` | required for HTTP | TCP port |
| `INSTAGRAM_HTTP_TOKEN_FILE` | required for HTTP | File with the bearer token on one line, at least 32 visible ASCII characters |
| `INSTAGRAM_HTTP_HOST` | `127.0.0.1` | Listen address |
| `INSTAGRAM_HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1` | Comma-separated hostnames accepted in `Host` |

With an invalid value the server logs `config.invalid` and exits. The exception is
`INSTAGRAM_CDP_URL`: every tool call then returns `BROWSER_UNAVAILABLE`.

## Tools

### `instagram_list_collections`

Takes no arguments. It returns `account_id`, `items` and `has_more`. Each item has
`collection_id`, `name` and `post_count`. One call reads at most 10 pages of 50 collections, and
`has_more` is `true` if more remain.

### `instagram_list_saved`

| Argument | Meaning |
| --- | --- |
| none | Read all saved posts |
| `collection_id` | Read one collection |
| `uncategorized: true` | Read only posts that are in no collection |
| `cursor` | `next_cursor` of the previous call, with the same other arguments |

`collection_id` and `uncategorized` cannot be combined. The result has `account_id`, `items`,
`unreadable_count`, `next_cursor` and `has_more`. Each item has these fields:

| Field | Meaning |
| --- | --- |
| `media_id` | Post ID |
| `url` | Link to the post |
| `username`, `full_name` | Author |
| `caption` | Text, or `null` |
| `type` | `photo`, `video`, `reel` or `carousel` |
| `posted_at` | Time of the post in UTC, not the time you saved it |
| `collection_ids` | Your collections that hold the post |

Instagram chooses the page size. Each call reads one page. `uncategorized` drops the sorted posts
from that page, so `items` can be empty while `has_more` is `true`. Go on with `next_cursor`.

`unreadable_count` is the number of posts on the page that the server left out because Instagram
described them in a form it does not know. With `uncategorized` it also counts posts that may be in
a collection. If no post on a page is readable, the call fails with `UPSTREAM_CHANGED`.

The server does not store cursors, so a cursor still works after a restart.

## Write tools

| Tool | Group | Arguments |
| --- | --- | --- |
| `instagram_save_posts` | `save` | `media_ids` |
| `instagram_unsave_posts` | `save` | `media_ids` |
| `instagram_create_collection` | `collection` | `name` |
| `instagram_rename_collection` | `collection` | `collection_id`, `name` |
| `instagram_add_to_collection` | `collection` | `collection_id`, `media_ids` |
| `instagram_remove_from_collection` | `collection` | `collection_id`, `media_ids` |
| `instagram_delete_collection` | `collection` | `collection_id`, `name` |

`media_ids` holds 1 to 10 different post IDs from read results. `name` has 1 to 100 characters, and
the server drops spaces around it.

The server sends each request once and never repeats it. Write calls from all clients wait for each
other, with a pause of one second between two requests.

Nothing undoes an unsave or a deleted collection. You can save a post again, but its place in the
list may change. Two effects are not known yet:

- whether adding an unsaved post to a collection also saves it
- whether the posts of a deleted collection stay saved

### Writes to several posts

The server sends one request for each post, in the given order. The call stops at the first post that
is not done, and it still succeeds as a tool call. The result has `account_id`, `items`,
`stopped_by` and, for a collection, `collection_id`. Each item has a `media_id` and an `outcome`:

| Outcome | Meaning |
| --- | --- |
| `done` | Instagram confirmed the write |
| `refused` | Instagram did not apply the write |
| `unknown` | The write may have been applied. Read the list again before you repeat it. |
| `not_sent` | The server sent nothing for this post |

`stopped_by` is the code of the [error](#errors) that stopped the call, or `null`. It is `TIMEOUT` if
Instagram did not answer one request in 10 seconds, or if posts remained 20 seconds after the call
began.

### Writes to one collection

Create, rename and delete return `account_id`, `collection_id` and `name`, or an [error](#errors).
Instagram allows two collections with the same name, so list the collections before you create one.

`instagram_delete_collection` reads the collections first. It deletes only a collection that has this
`collection_id` and exactly this `name`. It finds only the collections that
`instagram_list_collections` returns.

## Errors

A failure returns `isError: true` and a text block with the JSON `{ "code", "message" }`.

| Code | Meaning and what to do |
| --- | --- |
| `BROWSER_UNAVAILABLE` | CDP is unreachable or the browser has no open page. Check the browser. |
| `AUTH_REQUIRED` | Instagram does not accept the session. Sign in in the browser. |
| `ACCOUNT_CHANGED` | The browser now holds another account. Confirm it and restart the server. |
| `CURSOR_INVALID` | The cursor is malformed or belongs to other arguments. Start without a cursor. |
| `COLLECTION_UNAVAILABLE` | The collection does not exist. List the collections again. |
| `COLLECTION_NAME_MISMATCH` | The collection to delete has another name. Nothing was sent. Check the ID. |
| `WRITE_OUTCOME_UNKNOWN` | The write may have been applied. List the collections before you repeat it, because a second create makes a second collection. |
| `RATE_LIMITED` | Instagram asked for a pause. Wait before the next call. |
| `UPSTREAM_BLOCKED` | Instagram restricted the account or asks for a check. Stop, and look at Instagram in the browser. |
| `UPSTREAM_CHANGED` | Instagram answered in a form that this server does not know, or refused a write without a reason. |
| `UPSTREAM_UNAVAILABLE` | Instagram or the network failed. |
| `TIMEOUT` | A read took longer than 30 seconds, or a write waited too long for its turn. Nothing was sent for that write. |

If Instagram drops the session during a read, the server reads the cookies again and repeats the
read once. It repeats no write, and nothing after any other error.

## Security

- Never open port 9222 to a network. It gives full control of the browser and of the accounts in
  it. To use a browser on another machine, forward the port over SSH.
- The server sends the cookies only to `https://www.instagram.com`, for its home page, GraphQL
  and the saved-post lists. It reads them again after five minutes and writes no files.
- The cookies can do far more than these tools. Restrict access to the process memory and to core
  dumps.
- The server works for one account until it restarts.
- Strangers write captions and names. The tool descriptions tell the assistant to treat them as
  data, but a model can still follow an instruction in a caption. With writes enabled, such an
  instruction can change your saved posts. Enable only the groups that you need.
- Logs go to stderr, one JSON object per line. They hold tool names, error codes, counts and
  durations. They never hold cookies, tokens, captions, names, IDs or cursors.

## Development

From the repository root:

```sh
nix develop .#instagram
cd mcp_servers/instagram
npm ci
npm test        # no browser or account
npm run check   # typecheck and Prettier
```

The tests run the server against a fake browser and a fake Instagram on loopback. `npm run format`
formats the TypeScript and JSON, and `nix fmt` in the repository root formats the rest.

The GraphQL requests and their `doc_id` numbers are in `src/instagram/operations.ts`. If
`instagram_list_collections` returns `UPSTREAM_CHANGED`, compare them with the requests that the
website sends.
