# PIM MCP

MCP server for one Stalwart account, written in TypeScript for Node.js. It reads
the account's mail, calendars, tasks, contacts, vacation reply and Sieve filters over
JMAP, and changes them with the tools that the operator allows. It signs in with
a password issued for it alone, which the account's owner can revoke without
touching any other client. The server speaks MCP over stdio or authenticated
HTTP.

- Without configuration, the server offers only the tools that read.
  `PIM_TOOLS` replaces that default with the tools it names, one by one.
- The password can do whatever the account can, so the list of allowed tools is
  the only restriction this server adds.
- [DESIGN.md](DESIGN.md) describes the scope, the rules of the tools and what is
  left out.
- [docs/upstream.md](docs/upstream.md) records the Stalwart behaviour the server depends
  on, including where Stalwart 0.15 departs from the JMAP specifications.
- [docs/development.md](docs/development.md) covers the development shell, the protocol
  tests, the NixOS VM test against a real Stalwart, and live checks.

## Configuration

| Variable | Default | Meaning |
| ------------------------ | ------------------------------- | --------------------------------------------------------- |
| `PIM_SERVER_URL` | required | Origin of the Stalwart HTTP listener, such as `https://mail.example.org` |
| `PIM_USERNAME` | required | Login name of the account |
| `PIM_PASSWORD_FILE` | required | File holding the server's password on one line |
| `PIM_TOOLS` | unset (every read tool) | Names of the allowed tools, see [Allowed tools](#allowed-tools) |
| `PIM_TIME_ZONE` | unset | Time zone in which the person lives, such as `Asia/Seoul`. Tools use it when a call gives no `time_zone` |
| `PIM_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` |
| `PIM_TRANSPORT` | `stdio` | `stdio` or `http` |
| `PIM_HTTP_PORT` | required for HTTP | TCP port, 1–65535 |
| `PIM_HTTP_TOKEN_FILE` | required for HTTP | File holding the bearer token on one line |
| `PIM_HTTP_HOST` | `127.0.0.1` | Listen address |
| `PIM_HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1` | Comma-separated hostnames accepted in `Host` |

`PIM_SERVER_URL` must be a bare HTTPS origin; plain HTTP is accepted only for
`localhost`, `127.0.0.1` and `[::1]`. The login name may not contain a colon
or control characters.

Any invalid value logs `config.invalid` with a fixed code (`INVALID_LOG_LEVEL`,
`INVALID_SERVER`, `INVALID_ACCOUNT`, `INVALID_TRANSPORT`, `INVALID_HTTP_CONFIG`, `INVALID_TOOLS`,
`INVALID_TIME_ZONE`)
and exits 1 before serving. The flakelet module exposes the same settings as
`serverUrl`, `username`, `passwordFile`, `listenAddress`, `port`,
`allowedHosts`, `tokenFile`, `logLevel`, `tools` and `timeZone`; it loads both files with
systemd's `LoadCredential=`.

## Signing in

The server sends the login name and password with HTTP Basic authentication
on every request; the password stays in memory and is never logged. Issue a
password for this server alone, so that revoking it cuts off this server and
nothing else. With Stalwart's directory in Kanidm:

1. Kanidm application passwords authenticate LDAP binds whose DN names the
   application. Create an application linked to the group allowed to use mail,
   and have Stalwart bind through it (template
   `spn={username}@<kanidm domain>,app=<application>,<base DN>`). Mail then
   accepts only application passwords, issued per client.
1. As the account's owner, issue a password for the application labelled for
   this server, and put it in `PIM_PASSWORD_FILE`.
1. To revoke the server's access, the owner deletes that password in Kanidm and
   the operator then restarts Stalwart. Without the restart, Stalwart 0.15.5 may
   keep accepting the deleted password for HTTP requests. When an hour or more
   has passed since Stalwart last checked a password with Kanidm
   (`oauth.expiry.token`, `1h` by default), it accepts that password from its
   cache and does not ask Kanidm again. See
   [docs/upstream.md](docs/upstream.md#authentication).

Stalwart's own application passwords do not work with an LDAP directory that
checks passwords by binding: Stalwart passes the password to the directory and
never consults the ones it stores (see [docs/upstream.md](docs/upstream.md)).

When Stalwart refuses the password, the call returns `AUTH_REQUIRED`, the
server logs `auth.rejected` and sends nothing more until it restarts: Stalwart
bans an address after repeated failed sign-ins (100 a day by default), and a
new password only arrives with a restart. To restore access, write a new
password to the file and restart the server.

## Run over stdio

From `mcp_servers/pim`, with `PIM_SERVER_URL`, `PIM_USERNAME` and
`PIM_PASSWORD_FILE` set, run `node src/index.ts`.
Configure an MCP client with command `node`, argument `src/index.ts`, and
the absolute path of `mcp_servers/pim` as working directory. Stdout carries only
MCP messages; diagnostics go to stderr. Tool discovery sends nothing to
Stalwart.

## Run over HTTP

```sh
PIM_TRANSPORT=http \
PIM_HTTP_PORT=8766 \
PIM_HTTP_TOKEN_FILE=/run/credentials/pim-mcp/token \
PIM_SERVER_URL=https://mail.example.org \
PIM_USERNAME=user \
PIM_PASSWORD_FILE=/run/credentials/pim-mcp/password \
node src/index.ts
```

The server answers stateless Streamable HTTP at `/mcp`, with the same checks as
the YouTube server: `Host` against the allowlist (403), `Authorization: Bearer`
in constant time (401), path (404) and method `POST` (405). The token must be at
least 32 visible ASCII characters; generate it with `openssl rand -hex 32`. Every
response carries `Connection: close`. Keep the listener on loopback and put TLS
in front.

## Read tools

| Tool | Returns | Required input |
| ------------------------ | ----------------------------------------------------- | -------------- |
| `pim_list_mailboxes` | Mailboxes with role, parent and counts | None |
| `pim_search_emails` | Email summaries, newest received first unless `sort` and `order` say otherwise | None |
| `pim_get_email` | One email: headers, readable body, attachment metadata, and its HTML on request | `email_id` |
| `pim_get_attachment` | The contents of one attachment, as text or base64 | `email_id`, `blob_id` |
| `pim_get_thread` | A conversation's summaries, oldest first | `thread_id` |
| `pim_list_identities` | Addresses the account may send as | None |
| `pim_list_calendars` | Calendars and the default one | None |
| `pim_search_events` | Event occurrences in a time range | `after`, `before`, and `time_zone` without `PIM_TIME_ZONE` |
| `pim_get_event` | One event with description, recurrence rule, reminders, organizer and participants | `event_id` |
| `pim_list_tasks` | Tasks by due date or progress | None |
| `pim_get_task` | One task with description, recurrence rule and reminders | `task_id` |
| `pim_list_address_books` | Address books and the default one | None |
| `pim_search_contacts` | Contact summaries, newest created first unless `sort` and `order` say otherwise | None |
| `pim_get_contact` | One contact with titles, notes, addresses, birthday, the members of a group, and the whole JSContact card | `contact_id` |
| `pim_get_vacation` | Vacation reply state, dates, subject, text and HTML body | None |
| `pim_list_sieve_scripts` | Sieve scripts, which one is active and which one belongs to the vacation reply | None |
| `pim_get_sieve_script` | One script with its source | `script_id` |
| `pim_validate_sieve_script` | Whether Stalwart accepts a Sieve source, and its error | `content` |

IDs are opaque JMAP IDs from earlier results. Search tools take `limit` and
`cursor`; keep the other inputs unchanged when passing `next_cursor`. A cursor
is the next position bound to the inputs, not a snapshot.

- Email summaries carry `flags` (`seen`, `flagged`, `answered`, `draft`,
  `send_unfinished`), `tags` and other `keywords`. `send_unfinished` marks a
  draft that this server began to send without a confirmed end, stored as the
  keyword `$pim-sending`. `pim_search_emails` filters by `mailbox_id`,
  `not_in_mailbox_id`, `text`, `from`, `to`, `cc`, `bcc`, `subject`, `body`,
  `after`, `before`, `min_size`, `max_size`, `tag`, `keyword`, `unread` and
  `flagged`. A mailbox that does not exist is `NOT_FOUND`. The result field
  `has_attachment` is not a filter, because Stalwart 0.15 does not find a PDF by
  it.
- `sort` takes `received`, `sent`, `size`, `from`, `to` or `subject`, and
  `order` takes `desc`, the default, or `asc`. Equal emails are newest received
  first. Emails without the sorted value, such as a sent date, come first in
  `desc` and last in `asc`. `from` and `to` compare all the people in the field,
  not only the first one.
- Text filters on emails match whole words, and English words also in another
  form, such as `invoices` for `invoice`. An email address matches only in full.
- `text`, `subject` and `body` ignore common English words, such as `it`, beside
  another word. `IT audit` therefore finds every audit. Alone, such a word finds
  only mail that is not in English. `text` also finds mail that has the word in
  the name or address of a person, in any language.
- `text` and `body` see the first 650,000 bytes of a body. A search does not say
  that a word after them was missed.
- No filter finds the words of a part in brackets at the start of a subject,
  such as `[Notice]`. `sort` by `subject` leaves that part out too, as it does
  `Re:` and `Fwd:`.
- **Tags** are Bulwark webmail labels, stored as the keyword `$label:<id>`. Only
  the ID is shown; tag names and colours live in Bulwark's own settings.
- `pim_get_email` returns the whole text of the body. An HTML-only body is converted to
  plain text. A tab separates the columns of a table, also for a cell over several
  columns. A cell over several rows is only in its first one, so the later rows miss a
  column. A table inside a cell shifts the columns after it, and `include_html` shows the
  structure. A picture becomes its `alt` text in brackets. Attachments are listed with
  their `blob_id`. A paragraph that the sender split over several lines with
  `format=flowed` is one line. `include_html` adds the HTML as it is stored in
  `body.html`, or null when there is none. It is off by default, because HTML is often
  many times longer than its text. `undecoded` says that Stalwart could not read the
  charset or the encoding of a part. The signs U+FFFD in it stand for letters that are
  missing and are no content. HTML that names a charset other than UTF-8 while its header
  names none counts too, because Stalwart can show wrong letters for it.
- Nothing that a tool reads is cut. Claude Code, Hermes and Pi move a long result into
  a file, and the model reads on from there. For a client that does not,
  `max_body_bytes` cuts each part of the body, so an email with several can return
  more than that, and `truncated` says that one was cut. A result above 16 MiB is
  refused with `RESULT_TOO_LARGE`, because Claude Code takes no larger HTTP response.
  A result is in the response twice, as an object and as text, so a body can have about
  8 million characters.
- `pim_get_attachment` returns a `text/*` attachment in `text`, decoded with its
  charset. Every other attachment is in `base64`, and so is a text whose bytes do not
  fit its charset. A text without a charset, or with `us-ascii`, is read as UTF-8. An
  attachment of more than 6,000,000 bytes, or of more than `max_bytes` when the call
  gives it, is refused with `ATTACHMENT_TOO_LARGE` and never cut. `size` counts the
  bytes of the file, while `pim_get_email` counts a text in UTF-8.
- `pim_search_events` needs both ends of a range at most 365 days apart and
  lists each occurrence of a recurring event with its own `event_id`; the
  series is `base_event_id`. The server works out `utc_start` and `utc_end`.
  Events that do not recur have a `base_event_id` there too, and either ID works
  in every event tool.
- `time_zone` in `pim_search_events` is the time zone in which the person lives. An
  all-day event has none of its own, so this zone says when its day begins and ends.
  Without it, `PIM_TIME_ZONE` counts, and the description of the tool names that zone. A
  call is refused when neither is there, because the offset in `after` does not say
  where the person is. Give the input when the person is elsewhere.
- An all-day event has `all_day` true and `time_zone` null, starts at `T00:00:00` and
  lasts whole days. `utc_start` is its midnight in the given zone, and null in
  `pim_get_event`, which takes no zone.
- An event whose calendar file has no end is found until 23:59:59.
- `text` in `pim_search_events` matches a series as a whole. An occurrence is also
  listed when only another date of its series has the words.
- Stalwart searches a wider range than the one asked for, and it stores tasks beside
  events. The server leaves out what is outside the range, and the tasks. A page of
  `pim_search_events` can therefore hold fewer events than `limit`, or none, and
  `total` is the number before that. Follow `next_cursor` to the end. Each page is
  sorted by start, but the pages can overlap by some hours.
- `pim_list_tasks` lists every task, also undated and completed ones. It filters by
  `calendar_id`, `progress`, `due_after` and `due_before`, and sorts by `due` or
  `progress`. The two limits need the time zone of the person, from `time_zone` or
  `PIM_TIME_ZONE`, because a due that is a date begins at midnight there. Without both,
  dates are sorted as if in UTC. `due` is a date, or a local time in `time_zone`, with
  `utc_due` beside it. The server reads all calendar entries for each call, at most 500
  in a request, and stops after 5000. `complete: false` says that tasks can be missing.
- Contact search matches whole words; name search covers given names, middle
  names and surnames, not display names. `kind` `group` lists the group cards.
  `sort` takes `created` or `updated`, and `order` takes `desc`, the default, or
  `asc`.
- The members of a group carry `uid`, `contact_ids` and `names`. `contact_ids`
  holds every contact with that UID, because copies in different address books
  can differ. It misses a contact that Stalwart has not indexed yet, and it is
  empty when no contact has that UID. `names` holds the different names on those
  contacts. Groups that Apple clients store in their own form show no `kind` and
  no members.
- `birthday` is a date. When a card holds a moment of birth, `birthday` is null
  and `born_at` is that moment in UTC. The local day can be the one before or
  after. Any change of such a contact, also a move, makes Stalwart store the
  moment in UTC, so a phone that wrote an offset can then show the other day.
- A birthday in another calendar, such as the lunar one, is in
  `birthday_other_calendar` with `calendar` and `date`, and `birthday` is null.

## Allowed tools

`PIM_TOOLS` is a comma-separated list of tool names. Set, it allows exactly
those tools, so name the read tools you need as well. A tool that is not allowed
is neither listed nor callable. An unknown, empty or repeated name refuses to
start with `INVALID_TOOLS`.

Unset or empty, it allows every tool with the effect `read`, including those
that a later version adds. With the setting, an update adds no tool.

Each tool has one effect, whatever its input:

| Effect | Means |
| --------- | --------------------------------------------------------------- |
| `read` | Changes nothing |
| `change` | Changes the account and sends nothing. Deletes nothing for good, except that Stalwart later deletes mail moved to Trash or Junk, after 30 days by default |
| `destroy` | Deletes something for good |
| `send` | Mail can reach other people, now or later |

MCP clients see `read` as `readOnlyHint` and `destroy` as `destructiveHint`. The
tools under [Read tools](#read-tools) have the effect `read`. The others are:

| Write tool | Effect | Notes |
| ---------- | ------ | ----- |
| `pim_set_email_flags` | `change` | Seen, flagged, add or remove tags |
| `pim_move_emails` | `change` | Into or out of Junk, it teaches the spam filter |
| `pim_add_emails_to_mailbox` | `change` | Never Trash or Junk |
| `pim_remove_emails_from_mailbox` | `change` | Out of Junk, it teaches the spam filter |
| `pim_create_mailbox` | `change` | |
| `pim_update_mailbox` | `change` | |
| `pim_delete_mailbox` | `destroy` | Empty mailboxes only |
| `pim_report_spam` | `change` | Moves to Junk, marks as spam and teaches the spam filter |
| `pim_report_not_spam` | `change` | Moves from Junk or Trash to the Inbox, marks as not spam and teaches the spam filter |
| `pim_trash_emails` | `change` | Teaches the spam filter nothing |
| `pim_destroy_emails` | `destroy` | Only mail solely in Trash or Junk. Stalwart keeps a copy of mail that taught the spam filter |
| `pim_create_draft` | `change` | Text, HTML, attachments, replies and forwards |
| `pim_update_draft` | `change` | Changes only what the call names, also single words. Refuses a draft with parts or headers that it would lose |
| `pim_delete_draft` | `destroy` | |
| `pim_send_draft` | `send` | Refuses a draft whose earlier send has no confirmed end |
| `pim_send_email` | `send` | Text, HTML, attachments, replies and forwards |
| `pim_save_sieve_script` | `change` | Activates nothing and refuses to overwrite the active script |
| `pim_activate_sieve_script` | `send` | A script can forward mail |
| `pim_delete_sieve_script` | `destroy` | Never the active script |
| `pim_set_vacation` | `send` | Stops the active Sieve script |
| `pim_create_calendar` | `change` | |
| `pim_update_calendar` | `change` | Name and colour. A phone keeps a colour of its own |
| `pim_create_event` | `change` | Reminders appear on the screen, never as mail |
| `pim_update_event` | `change` | Never moves an event that has a reminder by email |
| `pim_delete_event` | `destroy` | |
| `pim_create_task` | `change` | |
| `pim_update_task` | `change` | Also opens a completed task again |
| `pim_complete_task` | `change` | |
| `pim_delete_task` | `destroy` | |
| `pim_create_address_book` | `change` | |
| `pim_update_address_book` | `change` | Name only |
| `pim_create_contact` | `change` | |
| `pim_update_contact` | `change` | Changes single entries of a field and keeps the others |
| `pim_move_contact` | `change` | From one address book to another |
| `pim_delete_contact` | `destroy` | |
| `pim_create_contact_group` | `change` | |
| `pim_add_contacts_to_group` | `change` | |
| `pim_remove_contacts_from_group` | `change` | The contacts themselves stay |

An active Sieve script can include other scripts by name. Saving or deleting one
of those changes at once how mail is filtered. While the active script contains
the word `include`, even in a comment or a string, `pim_save_sieve_script` and
`pim_delete_sieve_script` therefore change nothing.

### How a write behaves

Each tool's description states its own caveats, because some clients (Hermes)
pass only descriptions and error messages to the model.

- **Sent once.** The server never repeats a write that Stalwart may have run. A
  request that Stalwart refuses because too many run at once did not run, so the
  server waits and sends it again until the call times out.
  After a 401, the call fails with `AUTH_REQUIRED` and nothing was changed,
  because Stalwart checks the password before it runs anything.
- **Confirmed by Stalwart's answer.** A change counts only when the `/set`
  answer lists it as created, updated or destroyed. A refusal maps to a fixed
  code; an answer that neither confirms nor refuses, a 5xx, a dropped
  connection, a timeout or a cancellation after sending is
  `WRITE_OUTCOME_UNKNOWN`: read the target before trying again. Batch tools
  return the confirmed IDs and `failed` entries with codes; a batch where
  nothing was confirmed is an error.
- **Only what the call names.** Stalwart can take the ID of a thread for an email,
  and an ID that nobody has for a mailbox. Every tool that takes the ID of an
  email or a mailbox first makes sure that the ID is real, also the original of a
  reply or a forward and the source of an attachment. See [docs/upstream.md](docs/upstream.md#ids).
- **Drafts are not mail.** The draft tools create, replace and delete only
  messages with `$draft` in the Drafts mailbox (`NOT_A_DRAFT` otherwise) and
  never reach `EmailSubmission`. A reply (`reply_to_email_id`) threads under the
  original.
- **HTML and attachments.** `pim_create_draft`, `pim_update_draft` and
  `pim_send_email` take
  `html_body` beside the required `text_body`, and up to 20 `attachments`. An
  attachment is a part of an email of the account (`email_id` and `blob_id` from
  `pim_get_email`) or a new file (`name`, `type`, and `text` or `base64`). New files
  are at most 200,000 bytes together. An attached email, with a type such as
  `message/rfc822`, becomes an `application/octet-stream` whose name ends in `.eml`,
  because Stalwart would write it in an encoding that receivers cannot read. A part
  of an email is copied inside Stalwart with its name, type, charset, disposition and
  content ID. An inline text becomes an attachment. Stalwart limits one email to 50 MB
  by default and refuses a larger one with `INVALID_REQUEST`.
- **A changed draft is a new email.** Emails are immutable in JMAP, so
  `pim_update_draft` stores a new draft and then deletes the old one; use the
  returned ID. Everything that the call does not name stays: sender, recipients,
  subject, text, HTML, attachments, thread headers, mailboxes and keywords.
  `attachments` replaces the whole list,
  so it repeats the parts to keep with the `email_id` of the draft itself. A draft
  with an attached email is refused with `ATTACHMENTS_REQUIRED` unless the call gives
  `attachments`, because the email gets another type and name.
- **Changing a draft with HTML.** Bulwark stores a draft as HTML unless its composer
  is set to plain text. A call that gives `text_body` then has to give `html_body` too,
  or `null` to remove the HTML, and is refused with `HTML_BODY_REQUIRED` otherwise. A new
  `html_body` alone leaves the text as it is.
- **Changing a few words of a draft.** `edits` is a list of up to 50 `{ old, new }`, in
  place of `text_body` and `html_body`. Each replaces `old`, which must be there exactly
  once, in the text and in the HTML, where both are escaped. A line break in `new`
  becomes `<br>` there. Formatting, signature and pictures stay. When formatting
  splits the words, `in` names one body, `text` or `html`, and the strings for `html`
  are raw HTML, as `include_html` of `pim_get_email` shows it. When one edit does not
  fit, the call is refused with `EDIT_REFUSED` and changes nothing.
- **Drafts that are not changed.** A draft is refused with `DRAFT_CONTENT_REFUSED`
  when it has parts other than one text, one HTML version and attachments, a named
  group of addresses, several headers of one name, or a header that the tool would
  lose, such as `Reply-To`, `X-Priority` or the description of an attachment.
  So is one whose HTML has another parameter than its charset, and one with a body to
  keep whose encoding or charset Stalwart cannot read.
- **A header is one line.** A subject or a name with a line break or another control
  character is refused. In what a new email takes from a stored one, such as the subject,
  a file name or a location, each run of them becomes one space.
- **Line breaks of Thunderbird drafts.** Thunderbird marks its text as `format=flowed`,
  where a line that ends in a space goes on in the next one. The new text has no such
  mark. A text that stays gets each paragraph as one line, as `pim_get_email` shows it,
  and `edits` finds its words there. Each line break in `text_body` stays one.
- **Sending** submits the message and, once Stalwart accepts it, files it in
  Sent without `$draft`. It cannot be recalled. The result lists `recipients`
  with `email` and `status`: `queued`, or `refused` with the server's
  `smtp_reply`. An address without a reply was dropped as invalid. Queued is not
  delivered, because another mail server can still refuse the message later.
  When every recipient is refused, the message goes back to Drafts and the call
  fails with `RECIPIENTS_REFUSED`.
- **A draft is sent once.** `pim_send_draft` first adds the keyword
  `$pim-sending` to the draft, and only the call that added it submits. When
  several calls or processes of this server send one draft at the same moment, one
  sends it and the others change nothing. Submitting removes the keyword, and so
  does a confirmed refusal. When a call ends without a known outcome, the email is
  either in Sent, or it stays a draft with the mark and is refused with
  `SEND_UNFINISHED` until `pim_update_draft` replaces it. Other
  clients do not know the keyword and can still send the draft.
- **Reply to all.** With `reply_to_email_id` and `reply_all`, `pim_create_draft` and
  `pim_send_email` answer the addresses in `Reply-To`, or else the sender, together
  with everybody in To, and copy everybody in Cc. `to` may be left out then and only
  then. The identities of the account are left out, and each address is there once,
  whatever its case. People in `to`, `cc` and `bcc` are added and stay in the field
  that the call gives. A reply to an email in Sent goes to its To and Cc again, and
  never to its `Reply-To` or Bcc. In any other mailbox, `Reply-To` counts also when the
  sender is an address of the account, as in mail from a contact form. When nobody is left, the call is refused with
  `NOBODY_TO_ANSWER`. An address of the account that is no identity counts as another
  person.
- **Forward.** With `forward_email_id`, the same two tools write a new email with the
  subject `Fwd: <subject>`. Below the text of the call comes the original with its
  sender, date, subject, To and Cc and its whole text, never its Bcc. Its attachments go
  along inside Stalwart, also those without a name, and do not count against the 20 of
  `attachments`. When the original has HTML, the forward has an HTML version too. It
  starts with `html_body`, or else with the escaped `text_body`, and the HTML of the
  original stands below the same header lines in a `<div>`. Only the tags of the
  document around it, its title and its `meta` tags are left out. A picture that this
  HTML shows with `cid:` keeps its content ID and its disposition, and the other
  attachments are plain ones. An original without HTML is quoted as preformatted text
  below `html_body`. When it has only HTML, the text of the forward is that HTML
  converted to text. A body part that Stalwart could not read (`undecoded`) also goes
  along as a file with its stored bytes, such as `original.html`, because the quote lacks
  its letters. Stalwart limits one email to 50 MB by default. The quote is also
  part of the request, as text and as HTML, and Stalwart takes requests of up to 10 MB
  by default. A larger one fails with `WRITE_REJECTED` and changes nothing. A call gives
  either `reply_to_email_id` or `forward_email_id`.
- **The original is marked.** After a reply or a forward is sent, its original gets
  `$answered` or `$forwarded`. `pim_get_email` shows them as `flags.answered` and
  among the `keywords`. The result holds `original` with a `status`: `marked` with
  the `email_ids`, `not_found`, or `failed` with a `reason`. The email was sent in
  each case. For a draft that is sent later, the server looks in the thread of the
  draft for the Message-ID in its `In-Reply-To`, or without one for the last in its
  `References`, and marks each copy. A draft of another client with `References`
  alone counts as a forward, and a forward that Bulwark drafts names no original. It
  does not find an original that was deleted, that has no Message-ID, or whose
  subject the draft does not keep, because Stalwart then puts the draft into another
  thread. When the call ends with an error, the original is not marked, also when
  the email was sent.
- **No invitations.** Over JMAP, Stalwart sends invitations only when a write
  asks for them, and every event write of this server asks it not to. Events
  with participants are left alone, because a change that the participants never
  hear of leaves them with an old copy. No tool accepts participants, and a
  write to an event that has them is refused with `PARTICIPANTS_REFUSED` before
  anything is sent.
- **A new event or task needs a second step.** Stalwart 0.15 stores an entry from
  JMAP in a file that some CalDAV queries return empty. `pim_create_event` and
  `pim_create_task` complete the file over CalDAV with the same password, so the
  reverse proxy has to pass `/dav/` too. When this step fails, the entry is stored and
  the result has `incomplete_file: true`. Do not create it again. Entries that another
  JMAP client made, such as a webmail client, stay empty in those queries. See
  [docs/upstream.md](docs/upstream.md#calendars-and-scheduling).
- **Whole events only.** A single occurrence of a recurring event is not changed
  (`OCCURRENCE_REFUSED`). Its `base_event_id` changes or deletes the series. A
  series in which single dates were cancelled, changed or added keeps its start,
  its time zone, `all_day` and its rule (`EXCEPTIONS_REFUSED`), because Stalwart
  would leave those dates at the old time. For an all-day series, only the
  calendar file shows such a date and its participants. Every change and every
  deletion of such a series therefore first reads the file over CalDAV with the
  same password, and the reverse proxy has to pass `/dav/` too. The call is
  refused with `EXCEPTIONS_REFUSED` when that fails, and with
  `PARTICIPANTS_REFUSED` when one date has participants. When several calendars
  hold a file with the same UID, a sign in one of them is enough.
- **Every event has a length.** A duration of zero is refused. Stalwart leaves the
  end out of the calendar file, and other clients can then show the event until the end
  of its day.
- **Time zones.** `time_zone` is a region and a city, such as `Asia/Seoul`, or
  `Etc/UTC`. Offsets and abbreviations are refused, because Stalwart drops them. An
  older name of the same zone can come back, such as `Asia/Calcutta` for `Asia/Kolkata`.
  A new event, and a new time for the due of a task, is in `PIM_TIME_ZONE` when the call
  gives no `time_zone`. A change of an event without it keeps the zone of the event.
- **Recurring events.** `recurrence` takes `frequency` (`daily`, `weekly`,
  `monthly`, `yearly`), `interval`, `by_day` (`mo`, and for `monthly` also `1mo`
  to `5mo` and `-1mo` to `-4mo`), `by_month_day` (`15`, or `-1` for the last day),
  and `count` or `until`. `until` is the last date and counts. The start has to be
  on a day that the rule names. The rule is stored with a count, and the result
  returns it as `dates`, with `last_date`. `unconfirmed_dates: true` says that a
  search after the write did not find the last date.
- **Series without an end.** Without `count` and `until`, a series gets every date
  that Stalwart can show: at most 3000, and none later than 130 years after the
  start. That is about 8 years of daily dates and 57 years of weekly ones. Other
  clients show the same end.
- **Changing a series.** In `pim_update_event`, `recurrence` replaces the whole
  rule and the result returns the old one as `replaced_recurrence_rule`; `null`
  leaves only the first date. A new `start`, `time_zone` or `all_day` needs a new
  rule in the same call (`RECURRENCE_REFUSED`), unless the stored rule has a count
  and fits. An event that ends in another time zone than it starts in, such as a
  flight, takes no rule, because Stalwart would end its later dates at a wrong time.
- **Nights when the clocks change.** An event cannot start or end at a local time
  that comes twice or never in its `time_zone`, because Stalwart would lose it.
  `pim_create_event` names the rule, and `pim_update_event` fails with
  `TIME_REFUSED`. Give the time in UTC with the time zone `Etc/UTC`. For a series,
  the error is `CLOCK_CHANGE_REFUSED`, because UTC would move its other dates. A
  change is also refused when it would make Stalwart lose the end that another client
  stored.
- **Reminders on the screen.** `reminders` lists minutes before the start, up to
  four weeks, and `0` is the start itself. A phone or a calendar app shows them.
  In `pim_update_event`, the list replaces the reminders of this kind. The others,
  such as one with a sound, at a fixed time, before the end or with a repetition,
  stay, and the result returns them as `other_reminders`.
- **Tasks.** `due` is a date (`2030-03-08`), or a local time in `time_zone`. A start
  that is equal to the due, as phones store it, moves with it. With another start, only
  a later due in the same form and time zone is taken (`START_REFUSED`). A due that a
  phone stored as a start and a duration is shown and stays. When a due comes twice and
  Stalwart would drop it, every change needs a new one (`DUE_REFUSED`). Only the app
  that wrote such a task can change it when it repeats or has a reminder by email.
  `pim_complete_task` sets the progress, 100 percent and the time, and `pim_update_task`
  with `progress` removes the last two. A task that repeats keeps its due and its
  progress (`REPEATING_TASK_REFUSED`). Tasks with participants and single occurrences
  are refused like events, and the calendar file of a task that repeats by date is read
  like that of an all-day series.
- **Reminders by email.** Stalwart sends these as mail, and only other clients set
  them. `pim_get_event` shows them with the action `email`. An event that has one
  keeps its start, duration, time zone, `all_day`, rule and reminders
  (`EMAIL_REMINDER_REFUSED`), because Stalwart would send the mail at the new time.
  A task that has one keeps its due, and its progress too when it has no date.
- **Checked before sending.** `pim_destroy_emails` reads every email first and
  refuses the whole batch with `NOT_IN_TRASH` unless each is solely in Trash or
  Junk. `pim_delete_mailbox` never deletes the mail in it.
- **Reports teach the spam filter.** `pim_report_spam` and `pim_report_not_spam`
  move an email and set its spam marks, `$junk` and `$notjunk`, in one change. The
  filter learns when Stalwart trains it, twice a day by default and only once the
  whole server has 100 emails of each kind. Stalwart 0.15 misses a report that
  follows a training on the same day (UTC), see
  [docs/upstream.md](docs/upstream.md#spam-filter).
- **What teaches the filter is kept.** For training, Stalwart keeps a copy of each
  email that a report, or a move into or out of Junk, taught the filter. The copy
  stays for 180 days by default (`spam-filter.classifier.samples.hold-for`), also
  after `pim_destroy_emails` or the deletion of old mail in Junk.
- **The active Sieve script stays.** `pim_save_sieve_script` reads the script it
  is to replace first and refuses with `SCRIPT_ACTIVE` when that one is active.
- **One script filters mail, and the vacation reply is one.** Turning the reply
  on stops the active filter, and activating a filter stops the reply. The
  results of `pim_set_vacation` and `pim_activate_sieve_script` hold the ID of
  the script that stopped in `stopped_script_id`. Turning the reply off does not
  bring the filter back. The Sieve tools refuse the reply's own script with
  `VACATION_SCRIPT`.
- **A reply that is on has a text.** `pim_set_vacation` reads the reply first
  and refuses with `VACATION_TEXT_REQUIRED` when it would be on without one. An
  HTML body from another client counts as text. A new `text_body` removes it,
  and `html_body_removed` says so.
- **Checked against the current data.** When mail, the reply or the scripts change
  between the check and the write, `pim_destroy_emails`, `pim_delete_draft`,
  `pim_update_draft`, `pim_send_draft`, `pim_set_vacation`, `pim_save_sieve_script` and
  `pim_delete_sieve_script` change nothing and check once more. A second change
  returns `STATE_CHANGED`. New mail counts as a change of the mail. Stalwart 0.15
  offers no such check for events and contacts. The server therefore makes its own
  changes of contacts, and of the due and the progress of tasks, one after the other, and
  all of them stay. A phone that changes the same contact or task between the check and
  the write can still lose its change.
- **A contact keeps what the call does not name.** `pim_update_contact` takes
  changes, not new lists. `{ "value": "new@example.org" }` adds an email,
  `{ "replaces": "old@example.org", "value": "new@example.org" }` changes one and
  keeps its types and label, and `{ "replaces": "old@example.org", "value": null }`
  removes it. Phones, organizations, titles, notes and addresses work the same
  way. The tool is not idempotent: repeating a call that swaps two values swaps
  them back.
- **Read-back.** Sieve activation and the vacation reply are confirmed by
  reading them in the same request. Text searches read Stalwart's search index,
  which a new email, event or contact reaches a moment after it is written.

## Errors

Failures return `isError: true` with a text block holding JSON
`{ "code", "message" }`. Raw upstream errors are never returned, except the SMTP
reply for a refused recipient. Requests running past 30 seconds return `TIMEOUT`
(writes: `WRITE_OUTCOME_UNKNOWN` once sent). When only the steps after a confirmed
write run out of time, the call returns its result, which names what those steps did
not do. An input that breaks a rule of the
tool is refused before anything is sent, with a plain text that names the rule
instead of the JSON.

`ATTACHMENT_TOO_LARGE` has the `size` of the attachment and the highest `limit` for
`max_bytes` in `details`. `WRITE_REJECTED` has the `size` of the request in `details`
when Stalwart refused it as too large.

The sending tools and `pim_update_draft` add `details` when they know how far
the call came: `applied` lists the steps that applied, `stopped_at` names the
step that failed or whose outcome is unknown, `reason` is the code of a known
failure, and `email_id`,
`old_email_id`, `submission_id` and `recipients` follow where they exist. The
steps are `store_draft`, `claim_draft`, `submit`, `file_in_sent`,
`check_recipients`, `return_to_drafts`, `release_draft` and `delete_old_draft`.
`claim_draft` adds the keyword `$pim-sending` and `release_draft` removes it after
nothing was submitted, so an error that stopped at one of them sent no mail. The
draft may still have the keyword. After a failed `delete_old_draft`,
`email_id` is the new draft and `old_email_id` the old one. When `applied` lists
`submit`, send again only to recipients that `details` lists as refused.

| Code | Meaning and what to do |
| ----------------------- | --------------------------------------------------------------------------- |
| `AUTH_REQUIRED` | Stalwart refused the password, which may be revoked. Issue a new one and restart. |
| `NOT_FOUND` | The item does not exist, this account cannot see it, or the ID belongs to another kind of item. An email gets a new ID when Stalwart joins two conversations, so search again. |
| `NOT_AN_ATTACHMENT` | The email has no attachment with this `blob_id`. Take it from `pim_get_email` for the same email. Nothing was changed. |
| `ATTACHMENT_TOO_LARGE` | The attachment is larger than `max_bytes`, or than this server returns, and nothing of it is returned. Call again with at least `details.size`, unless that is above `details.limit`. |
| `INVALID_REQUEST` | Stalwart rejected the input. |
| `RESULT_TOO_LARGE` | The result of a read would make a response above 16 MiB, and nothing of it is returned. `details` has the `size` and the `limit` in bytes. For `pim_get_email`, leave `include_html` out or give `max_body_bytes`. |
| `CURSOR_INVALID` | The cursor does not belong to these inputs. Start without a cursor. |
| `PARTICIPANTS_REFUSED` | The event or task has participants, and this server does not change such entries. Nothing was changed. |
| `OCCURRENCE_REFUSED` | The ID names one occurrence of a recurring event or task. Pass the `base_event_id`, or the `task_id` from `pim_get_task`, for the whole series. Nothing was changed. |
| `ALL_DAY_REFUSED` | The event is all-day, or would become so, but its start is not midnight, its duration is missing or not whole days, or the call gives a `time_zone`. Nothing was changed. |
| `TIME_REFUSED` | The event would start or end at a local time that comes twice or never because the clocks change, or its file has a start or an end that Stalwart cannot read or would lose with the change. Give the time in UTC, or `start`, `duration` and `time_zone` in one call when the event shows no start or no duration. Nothing was changed. |
| `LOCATION_REFUSED` | The event has several locations, or one with more than a name, which a new one would drop. Nothing was changed. |
| `EXCEPTIONS_REFUSED` | Single dates of the series were cancelled, changed or added, and would not move with it, or the calendar file of an all-day series could not be read. Leave `start`, `time_zone`, `all_day` and `recurrence` out. Nothing was changed. |
| `RECURRENCE_REFUSED` | The start and the rule of the series would not fit each other, the stored rule does not move or take a new duration, or the event ends in another time zone than it starts in. In the first two cases, give `recurrence` in the same call. Nothing was changed. |
| `RECURRENCE_TOO_LONG` | The series would have more than 3000 dates, or one later than 130 years after the start. Nothing was changed. |
| `CLOCK_CHANGE_REFUSED` | One date of the series would start or end at a local time that a clock change skips or repeats. `details.date` names it. Nothing was changed. |
| `EMAIL_REMINDER_REFUSED` | The event or task has a reminder by email, which Stalwart would send at another time after the change. Nothing was changed. |
| `REPEATING_TASK_REFUSED` | The task repeats, so its due and its progress stay. Nothing was changed. |
| `DUE_REFUSED` | The due of the task is at a local time that comes twice, and Stalwart would drop it with any change. Give another due with `pim_update_task`. A task that repeats or has a reminder by email changes only in the app that wrote it. Nothing was changed. |
| `START_REFUSED` | The task has a start or a duration of its own, which the new due would contradict. A due that is a start plus a duration changes only in the app that wrote it. Nothing was changed. |
| `CONTACT_ENTRY_REFUSED` | `replaces` equals no value of the field, or several, or the new value is already there. Read the contact again. Nothing was changed. |
| `CONTACT_NAME_REFUSED` | The display name is not just the parts of the name, or nothing would be left of it. Pass `name` too. Nothing was changed. |
| `CONTACT_VALUE_REPEATED` | The card also holds the value as a translation or as a second display name, or a postal label on a line of its own (`LABEL`) can belong to the address. The old value would stay there. Change it in another client. Nothing was changed. |
| `BIRTHDAY_REFUSED` | The card has several birthdays, one in words, one stored as a moment, one in another calendar, or one with a birthplace that would be lost. Nothing was changed. |
| `NOT_IN_ADDRESS_BOOK` | The contact is not in the address book it is to leave. Nothing was changed. |
| `CONTACT_UID_TAKEN` | The target address book holds a copy of the contact with the same UID. Nothing was changed. |
| `CONTACT_UID_MISSING` | A contact without a UID cannot be a member of a group. Nothing was changed. |
| `NOT_A_GROUP` | The contact is not a group card. Nothing was changed. |
| `NOT_A_DRAFT` | The email is not a draft in Drafts. Nothing was changed. |
| `IDENTITY_REQUIRED` | No identity has the From address of the draft. Pass `identity_id`, whose address the mail servers then see and to which bounces go. Nothing was changed. |
| `DRAFT_CONTENT_REFUSED` | The draft has several headers of one name, a named group of addresses, a header that the tool would lose, parts other than one text, one HTML version of it and attachments, or a body to keep that Stalwart cannot read. Nothing was changed. |
| `EDIT_REFUSED` | The `old` of an edit is not exactly once in a body. `details` has the place of the `edit` in the list, counted from 0, the `body`, and how often it was `found`. Nothing was changed. |
| `HTML_BODY_REQUIRED` | The draft has an HTML body, which would still show the old text. Beside `text_body`, pass `html_body`, or `null` to remove the HTML, or pass `edits` instead. Nothing was changed. |
| `NOBODY_TO_ANSWER` | The email to answer names nobody but the account. Pass `to`. Nothing was changed. |
| `ATTACHMENTS_REQUIRED` | The draft has an attached email, which the new draft can only hold as a file with a name in `.eml`. Pass `attachments` as the whole list. Nothing was changed. |
| `SEND_UNFINISHED` | Another call is sending the draft, or an earlier send of it has no confirmed end. Look in Sent and ask the owner. `pim_update_draft` makes a new draft that can be sent. Nothing was changed. |
| `NOT_IN_TRASH` | An email to destroy is not solely in Trash or Junk. Nothing was changed. |
| `TRASH_REFUSED` | Mail is not filed in Trash or Junk while it stays elsewhere, because Stalwart later deletes it everywhere. Nothing was changed. |
| `MAILBOX_NOT_EMPTY` | The mailbox holds mail or child mailboxes. Nothing was changed. |
| `SCRIPT_ACTIVE` | The Sieve script to replace is active. Save a new one and activate it. Nothing was changed. |
| `SCRIPT_INCLUDES` | The active Sieve script may include others, so no script is saved or deleted. Remove its `include` or deactivate it first. Nothing was changed. |
| `VACATION_SCRIPT` | The Sieve script belongs to the vacation reply. Use `pim_set_vacation`. Nothing was changed. |
| `VACATION_TEXT_REQUIRED` | The vacation reply cannot be on without a text. Pass `text_body`. Nothing was changed. |
| `STATE_CHANGED` | The data that the tool checks changed twice during the call, through another client or new mail. Nothing was changed. Call again. |
| `RECIPIENTS_REFUSED` | Stalwart refused every recipient. Nobody gets the message, which is in Drafts. |
| `PARTLY_APPLIED` | Some steps applied before a later one failed. Read `details` and do not repeat the call. |
| `WRITE_REJECTED` | Stalwart refused the change. With `details.size`, the request had more bytes than Stalwart takes in one, 10 MB by default. Nothing was changed. |
| `RATE_LIMITED` | Stalwart rate limited the request. Wait. |
| `UPSTREAM_CHANGED` | Stalwart answered in a shape this server does not support. |
| `UPSTREAM_UNAVAILABLE` | Stalwart or the network failed, or the request was cancelled before sending. |
| `TIMEOUT` | The call took longer than 30 seconds. Nothing was changed. |
| `WRITE_OUTCOME_UNKNOWN` | A sent write may or may not have applied. Read the target before retrying. |

## Logging

Records are JSONL on stderr with `schema_version: 1`, UTC `timestamp`, `level`
and a fixed `event`. Fields are limited to fixed names, counts, durations, HTTP
statuses, safe codes and JMAP method names. Passwords, tokens, account names,
addresses, IDs, subjects and bodies have no field and are never logged.

| Event | Level | Content |
| -------------------- | ---------- | ------------------------------------------------------------ |
| `server.start` | info | names of the allowed tools |
| `server.stop` | info | `SIGINT`, `SIGTERM` or `transport_closed` |
| `server.fatal` | error | fixed code `PROCESS_FAILURE` |
| `config.invalid` | error | configuration code |
| `http.rejected` | warn | HTTP status |
| `auth.rejected` | error | none; Stalwart refused the password |
| `request.end` | info, warn | tool, outcome, safe code, returned count, duration |
| `upstream.write` | debug | JMAP methods of a sent write or `CalDAV/put`, whether it was answered, HTTP status |
| `logs.dropped` | warn | records lost to backpressure |

## Verification status

[docs/verification.md](docs/verification.md) records each run. Every tool has been checked
against a real Stalwart 0.15.5 in the NixOS VM test.
