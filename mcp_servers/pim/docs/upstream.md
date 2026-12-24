# Upstream boundaries

Behaviour of Stalwart that this server depends on. Source statements were
checked against Stalwart 0.15.5 (`stalwart_0_15` in the pinned nixpkgs);
behaviour statements come from the NixOS VM test, which runs that version with
PostgreSQL storage and a Kanidm 1.12 LDAP directory that binds through a Kanidm
application.

## Authentication

- HTTP accepts `Basic` (password or app password), `Bearer` OAuth tokens, and
  `Bearer api_…` API keys for the management API only
  (`crates/http/src/auth/authenticate.rs`). This server uses Basic.
- With an LDAP directory and `bind.auth.method = "template"`, Stalwart checks a
  password only by binding to the directory as the person with it
  (`crates/directory/src/backend/ldap/lookup.rs`). It never consults the
  application passwords it stores itself: the VM test created one through
  `/api/account/auth`, saw it listed, and was refused when signing in with it.
  In that test, the refused bind also locked the person's Unix password for a
  while, which is Kanidm's lockout after a failed bind.
- Kanidm application passwords (Kanidm 1.12) authenticate binds whose DN names
  the application (`spn=<person>,app=<application>,<base DN>`); such a bind
  accepts only that application's passwords. Only the person may issue or
  delete them (`idm_acp_self_write`), and the person needs a privileged
  session for it. Stalwart has one bind template, so every password sign-in to
  mail goes through the application.
- Stalwart 0.15.5 can accept a password after it was deleted in the directory.
  It caches each successful HTTP sign-in, but the check of the entry's age is
  the wrong way round (`crates/http/src/auth/authenticate.rs`). While the entry
  is younger than `oauth.expiry.token` (default `1h`), Stalwart drops it and
  asks the directory again. Once the entry is older, Stalwart accepts the
  password without asking and never renews the entry.
  - A deleted password that is used before its entry expires is refused, and it
    stays refused because the entry is gone. The VM test shows this, and that
    the account's other application passwords keep working.
  - A deleted password whose entry had expired is still accepted. The VM test
    shows this, and that a restart of Stalwart ends it. In the source, Stalwart
    also drops the entry when its cache is full or when it reloads the account.
  - 0.16.0 corrects the comparison (source only). It then trusts an entry that
    is younger than `oauth.expiry.token`, so a deleted password can work for up
    to that long.
- Failed sign-ins count toward `server.auto-ban.auth.rate` (default `100/1d`)
  per address (`crates/common/src/listener/blocked.rs`), so the server stops
  sending a refused password.
- OAuth (not used): tokens are signed, not stored, and nothing lists or revokes
  them one by one; refresh grants do not check the client's registration.
  Without a fixed `oauth.key`, and with `oauth.*` in `config.local-keys`,
  Stalwart generates a new signing key at every start and every token stops
  working.

## Session

- `GET /jmap/session` reports `apiUrl` from `http.url`. The server sends its
  password only to an `apiUrl` on the configured origin and refuses anything else
  with `UPSTREAM_CHANGED`, so `http.url` must match `PIM_SERVER_URL`.
- Stalwart runs at most `jmap.protocol.request.max-concurrent` requests of one
  account at the same time, 4 by default, counted over all its clients. It refuses
  another one with HTTP 400 and the problem `urn:ietf:params:jmap:error:limit`
  with the limit `maxConcurrentRequests`, before it runs any method
  (`crates/common/src/auth/rate_limit.rs`). The VM showed this answer. The server
  waits 200 ms and sends the request again.
- A request of more than `jmap.protocol.request.max-size` bytes, 10,000,000 by
  default, gets the same problem with the limit `maxSizeRequest`, also before any
  method runs (`crates/jmap-proto/src/request/parser.rs`). The VM showed this answer.
  The server reports it as `WRITE_REJECTED` with the size.
- The session lists `maxExpandedQueryDuration` `P52W1D` for calendars, and
  `pim_search_events` keeps to those 365 days. Stalwart 0.15.5 itself does not
  enforce the limit, see the table below.
- This server relies on the defaults of `jmap.protocol.get.max-objects` and
  `jmap.protocol.set.max-objects`, 500 each (source only,
  `crates/common/src/config/jmap/settings.rs`). Below 100, Stalwart refuses some
  calls with `INVALID_REQUEST`. A list without IDs, such as the one of calendars
  or address books, stops at the first limit without saying so.

## Where Stalwart 0.15 departs from the specifications

The VM test found each of these, except where a row says "source only", and a
protocol test covers the effect on this server.

**Fixed in** is the first release whose source no longer has the behaviour. It
comes from reading the release tags up to 1.3.2, not from running them. The
sections after the table describe 0.15.5, and later releases were not checked for
them.

| Behaviour | Effect on this server | Fixed in |
| --- | --- | --- |
| `Email/query` and `ContactCard/query` reject `filter: null` with `invalidArguments` | Email searches without conditions omit `filter` | 0.16.10 |
| `CalendarEvent/get` on an event read directly reports the event's own ID as `baseEventId`; every result of an expanded query has an ID of its own and reports the stored event, even when the event does not recur | `base_event_id` is null when it equals the event. A different base with a `recurrenceId` marks an occurrence | 0.16.22 reports null for an event read directly. Expanded queries: not checked |
| Recurrence expansion does not enforce the advertised `maxExpandedQueryDuration`. The limit is the number of occurrences in one query, `calendar.max-recurrence-expansions`, 3000 by default; above it the query fails with `invalidArguments` (source only) | `pim_search_events` checks the 365 days itself. A range with more than 3000 occurrences fails with `INVALID_REQUEST` | 1.0.0, which enforces the duration too |
| `SieveScript/set` resolves blob creation IDs (`#script`) but `SieveScript/validate` does not (`blobNotFound`) | Validation uploads first, then validates the returned blob ID | Not in 1.3.2 |
| The set answer does not report activation of a script that the same request neither created nor updated | Activation reads the scripts back in the same request | 1.2.0 |
| Contact name and text search use name components only, not `name.full`, and match whole words | Contacts are written with components for the given name, middle name and surname | 1.0.0 also searches the display name. Whole words: not checked |
| Identities are created on first `Identity/get` only for addresses that pass `sanitize_email`, which checks the public suffix list | Test accounts use a reserved domain with a real suffix (`example.org`) | 0.16.6 also accepts reserved domains such as `.test`. Other unknown suffixes are still refused in 1.3.2 |
| A delivered message whose Message-ID the account already holds is skipped as a duplicate, unless the copy is in the first mailbox of this delivery or in Junk (the exception: source only) | Mail sent to the account itself never reaches its Inbox; tests send to a second account | 0.16.0, which skips only when the copy is in one of these two |
| On PostgreSQL, `ContactCard/query` with a sort and without a filter returns no contact | `pim_search_contacts` then sends a filter that every contact matches, `NOT` with `createdBefore` 1970 | Not checked |
| Text search reads the search index, written shortly after an object | Tests poll; descriptions warn that new items appear in text searches after a moment | Not in 1.3.2, by design |
| On PostgreSQL, `Email/query` compares `text`, `subject` and `body` in the one language that Stalwart detects in the query. The words of an email are stored in the language detected there. `invoice` is reduced to a stem in English and kept in the other languages, so an English query misses it in a Korean email. A prefix such as `en:` or `ko:` names the language of the query (`crates/nlp/src/language/mod.rs`) | `pim_search_emails` looks for the words in English and in Korean, which stands for every language without stems. This covers all mail while `store.<id>.languages` of the PostgreSQL store is unset, which means English only | Not checked |
| On PostgreSQL, `Email/query` compares `minSize` and `maxSize` as 32-bit numbers. `minSize` of 3000000000 becomes negative and finds all mail | `pim_search_emails` refuses more than 2147483647 bytes | Not checked |
| `Email/query` with `inMailboxOtherThan` leaves out an email that is in the named mailbox and in another one too, while RFC 8621 keeps it | `not_in_mailbox_id` sends `NOT` with `inMailbox`, which means the same everywhere | Not checked |
| `Email/query` finds a message by `hasAttachment` only when Stalwart indexed the text of an attachment, so it misses a PDF or an image (the image: source only, `crates/email/src/message/index/search.rs`). `Email/get` reports `hasAttachment` correctly | `pim_search_emails` has no such filter | 0.16.0 |
| `CalendarEvent/set`, `ContactCard/set` and `EmailSubmission/set` ignore `ifInState` without an error (submissions: source only, `crates/jmap/src/submission/set.rs`) | A change between the check of an event and the write goes unnoticed | 0.16.14 for events and contacts, 1.2.0 for submissions |
| A CalDAV `calendar-query` returns `calendar-data` empty for an entry that was created over JMAP, because its file has no `VERSION` and `PRODID` (`serialize_ical` in `crates/dav/src/calendar/query.rs` skips a component without properties, together with its children) | New events and tasks are completed over CalDAV, see [below](#calendars-and-scheduling) | 0.16.14 |
| Missing calendar properties are omitted rather than null | Event schemas treat them as optional | Not in 1.3.2 |
| `VacationResponse/get` reports the singleton in `notFound` until the account first sets one; `VacationResponse/set` updates it anyway, creating it | An absent singleton reads as the reply being off | 0.16.0 |
| `VacationResponse/set` without `isEnabled` turns the reply off | `pim_set_vacation` always sends `isEnabled` | 0.16.13 |
| A reply that is turned on before it has any content is an empty script, and Stalwart stops delivering the account's mail | `pim_set_vacation` always sends the bodies and refuses to turn the reply on without one | 0.16.26, which sends a default text |
| `VacationResponse/set` refuses a subject of 512 bytes or more and a body of 2048 bytes or more (exact limits: source only, `crates/jmap/src/vacation/set.rs`) | The input schema has the same limits | Not in 1.3.2 |

## IDs

Shown by the VM test, except where the source of 0.15.5 is named.

- An ID is a number of 64 bits, written with 5 bits per character in the letters
  `a` to `z` and the digits `792013` (`crates/types/src/id.rs`). The upper 32 bits
  of an email ID are the ID of its thread. The IDs of threads and mailboxes have
  nothing there.
- Stalwart finds an object by the lower 32 bits alone and answers with the ID that
  it was given. `Email/get`, `Email/set`, `Mailbox/get`, `Mailbox/set`,
  `Thread/get` and the mailbox filters of `Email/query` all do. A thread has the
  number of its first email, so a thread ID changes that email when it is given as
  an email ID, and `Email/set` confirms the thread ID. The source of 1.3.2 still
  does this for emails and mailboxes.
- `Email/get` takes `threadId` from the ID that it was given too, so it cannot
  tell a real ID. `Email/query` answers with real IDs. Its filter `id`, a list,
  is not in RFC 8621, and the source of 1.3.2 still has it. The filter reads the
  cached mailbox and not the search index, so it finds an email that has just
  arrived. This server asks it which emails exist.
- An answer of `Email/query` stops at `jmap.protocol.query.max-results`, 5000 by
  default, and then has the field `limit` (`crates/jmap/src/api/query.rs`, source
  only). The tools take up to 100 IDs. When an operator sets the limit below the
  number of IDs in a call, this server answers `UPSTREAM_CHANGED` and changes
  nothing.
- This server tells the ID of a mailbox or a thread by its form, one that stands
  for a number below 2^32.
- A character outside the alphabet makes `Email/query` refuse the whole request
  (source only), so this server leaves such an ID out of the question.
- An email gets a new ID when Stalwart joins its thread with another one, which it
  does when an email arrives that refers to both. This server then answers
  `NOT_FOUND` for the old ID.
- Stalwart counts the numbers of emails up and never gives one again
  (`crates/email/src/message/ingest.rs`, source only). An ID that was real in the
  check cannot mean another email in the write after it.
- Stalwart finds a calendar, an address book, a contact or a Sieve script by the
  lower 32 bits too. In the ID of an occurrence, these bits are the number of the
  event, and the bits above count the occurrences. Such an ID therefore changes or
  fills the calendar that has the number of the event. IDs of the four kinds never
  have more than 32 bits, so this server refuses a longer one with `NOT_FOUND`.
- Not handled: Stalwart counts each kind of object on its own, so an ID of 32 bits
  or fewer does not tell its kind. The ID of a stored event, which is
  `base_event_id` or the `event_id` from `pim_create_event`, can be the ID of a
  calendar too.
- Not handled (source only): an email ID has the number of its thread in the
  upper bits, so it can equal the ID of an occurrence. An event tool then takes
  it.

## Search order of emails

Shown by the VM test, except where the source of 0.15.5 is named.

- PostgreSQL sorts by columns of the search index. `from` and `to` hold the names
  and addresses of all people in the field as one text, each name before its
  address, cut at 255 characters (the cut: source only). Two emails with the same
  first person are therefore ordered by the next one, not by date. To sort by the
  first person alone, this server would have to read every email that the search
  finds. `subject` is stored without its `Re:` and `Fwd:`, and without a
  part in brackets at its start. The locale of the
  database decides how letters compare, so capitals can come first
  (`crates/store/src/backend/postgres/search.rs`, source only).
- An email without the sorted header comes first in descending order and last in
  ascending order.
- Equal emails have no order of their own. Without a second property to sort by,
  a page could repeat or miss one, so this server adds the received date.
- An email that has just arrived is not in the search index yet. Until then, a
  search with a filter on a mailbox or a keyword lists it last in any order, and
  another search leaves it out (`crates/store/src/dispatch/search.rs`, source
  only).

## Words in emails

Shown by the VM test for PostgreSQL, except where the source of 0.15.5 is named.

- PostgreSQL drops common words, such as `it`, `for` and `the`
  (`tsearch_data/english.stop`), from English mail and from an English query. It
  stores all words of a Korean email.
- `pim_search_emails` asks in both languages, and one of the two is enough. In
  English, `IT audit` is only `audit`, which finds a Korean email without `IT`. No
  filter tells in which language an email was stored, so the English question
  cannot be kept to English mail. Without it, or with each word asked for on its
  own, a search for `IT audit` would miss the English mail that has both words.
  Finding too much is the smaller harm, and the tool description says so.
- `IT` alone is an empty question in English, so it finds only mail in other
  languages. `text` compares names and addresses too, and PostgreSQL keeps common
  words there. It therefore finds an English email from `IT Support`.
- Stalwart passes the first 650,000 bytes of a field to PostgreSQL and drops the
  rest without a sign (`crates/store/src/backend/postgres/search.rs`, the number:
  source only, also in 1.3.2). A later word is not found.
- Stalwart stores a subject without a part in brackets at its start, such as
  `[Notice]` (`thread_name` in mail-parser 0.11.2). Neither `subject` nor `text`
  finds the words in it, and no other filter reads the subject. The part stays
  when it is the whole subject (source only) or stands later in it.

## Tags

- A patch key of `Email/set` is a JSON pointer, and Stalwart uses only its first
  two parts (`crates/jmap/src/email/mod.rs`). `keywords/$label:work/urgent`
  therefore changes the keyword `$label:work`, without an error. This server
  writes the slash in a tag as `~1`, which the VM test covers.

## Mailboxes

- `Mailbox/get` without IDs stops at `jmap.protocol.get.max-objects`, 500 by
  default, and does not say so (`crates/jmap/src/mailbox/get.rs`, source only). An
  account holds at most `object-quota.mailbox` mailboxes, 250 by default, so this
  matters only after an operator changed one of the two. `Mailbox/query` with the
  filter `role` has no such limit, and every tool that needs the mailbox of a role
  uses it. `pim_list_mailboxes` still reads the list.

## Trash and Junk

- An email counts as deleted from the moment that one of its mailboxes is Trash
  or Junk (`crates/email/src/message/index/mod.rs`). Once `email.auto-expunge`
  has passed, 30 days by default, the daily purge of the account deletes the
  whole email, wherever else it is (`crates/email/src/message/delete.rs`). The VM
  test shortens the wait and starts the purge to show this.

## Spam filter

Shown by the VM test, except where the source of 0.15.5 is named.

- `Email/set` teaches the filter that an email is spam when it adds the mailbox
  Junk or the keyword `$junk`. It teaches the opposite when it adds `$notjunk`,
  removes `$junk`, or takes the email out of Junk while it is not in Trash. When
  a change of the mailbox and one of the keywords disagree, the mailbox decides
  (`crates/jmap/src/email/set.rs`). A change of `$junk` alone and a disagreement:
  source only.
- A change that leaves mailboxes and keywords as they are teaches nothing. An
  email that the filter put in Junk has `$junk` already
  (`crates/email/src/message/ingest.rs`, source only), so a report of it teaches
  nothing.
- Creating an email in the Inbox teaches that it is not spam, and creating one in
  Junk that it is (`crates/email/src/message/ingest.rs`, source only).
- Stalwart keeps one lesson per email and day (UTC), and the last one counts.
- With each lesson, Stalwart keeps the whole email with its attachments until
  `spam-filter.classifier.samples.hold-for` has passed, 180 days by default,
  counted from the start of that day in UTC
  (`crates/email/src/message/ingest.rs`). This holds for every change that teaches,
  not only for reports. The lesson is a link of its own to the stored message, so
  neither the deletion of the email nor the purge of unused messages removes it.
  The VM test deletes emails, starts that purge and finds only those that taught
  the filter in the database. In the source of 1.3.2 the lessons still have this
  time.
- It trains every 12 hours by default, once the whole server has 100 emails of
  each kind (`crates/common/src/config/spamfilter.rs`, source only).
- Stalwart 0.15.5 skips lessons of a day on which it has trained already, because
  the next training starts after the day of the last lesson that it used
  (`crates/spam-filter/src/modules/classifier.rs`). A report that is taken back
  after a training on the same day is therefore not unlearned. The VM test starts
  the training to show this. Later releases were not checked.

## Attachments

Shown by the VM test, except where the source of 0.15.5 is named.

- The `size` of a text attachment in `Email/get` counts the text after Stalwart
  converted it to UTF-8, not the bytes of the file. `Blob/get` gives the size of
  the file, and `pim_get_attachment` compares that one with its limit.
- `Email/get` gives the charset `us-ascii` for a text that names none. The `headers`
  of the part, which it gives when `bodyProperties` asks for them, show whether the
  part names it. The text is often UTF-8, which includes ASCII, so this server reads
  both as UTF-8.
- `Blob/get` with `length` returns at most that many bytes, and `size` stays the
  size of the whole blob. `isTruncated` is true when the blob is shorter than
  `length`, and it is missing when bytes were left out.
- `Blob/get` removes the base64 or quoted-printable encoding of a part and leaves
  its charset as it is.
- `Blob/get` reads any part of a stored email whose blob ID is well-formed, also
  one that no email lists. The blob ID contains the positions of the part
  (`crates/types/src/blob.rs`). `pim_get_attachment` therefore first looks for the
  ID among the attachments of the email.
- Not handled. When the base64 of an attachment is damaged, Stalwart returns its
  characters as they are in the email, and nothing in the answer says so. A copy of
  such an attachment holds these characters.
- `Email/set` copies a part of another email by its blob ID and writes the
  `name`, `charset`, `disposition`, `cid`, `language` and `location` that the call
  gives. Everything else of the part is lost unless the call writes it as a header
  such as `header:Content-Description:asRaw`, which this server does not do
  (`crates/jmap/src/email/set.rs`, the header: source only).
- A `text/*` part whose disposition is not `attachment` is written like a body, so
  a line feed alone becomes a carriage return and a line feed (`src/mime.rs` in
  `mail-builder` 0.4.4). This server copies every text as an `attachment`.
- `Email/set` writes every part from a blob in base64 unless its type is `text/*`
  (`src/mime.rs` in `mail-builder` 0.4.4). RFC 2046 forbids that for `message/rfc822`.
  The email parser of Python then finds no subject in the attached email.
  `Email/set` refuses a `Content-Transfer-Encoding` in the call
  (`crates/jmap/src/email/set.rs`, source only), so this server writes a `message/*`
  part as `application/octet-stream`.
- `Blob/upload` refuses an empty file (`crates/jmap/src/blob/upload.rs`, source
  only), so this server refuses it too.
- With `textBody`, `htmlBody` and `attachments`, Stalwart writes a
  `multipart/mixed` whose first part is a `multipart/alternative` with the two
  bodies. An inline picture is one of the parts after it, not in a
  `multipart/related`.
- `Email/set` refuses an email whose bodies and attachments are together larger than
  `jmap.email.max-attachment-size`, 50 MB by default, with `invalidProperties`
  (`crates/jmap/src/email/set.rs`, source only).

## Sending

Shown by the VM test, except where the source of 0.15.5 is named.

- `EmailSubmission/set` creates a submission even when every recipient is
  refused, and `onSuccessUpdateEmail` then applies as well. The
  `deliveryStatus` of the submission holds the outcome: `delivered` is `no` with
  the SMTP reply for a refused address. For an accepted one, the source gives
  `queued`, `yes` or `unknown` (`crates/jmap/src/submission/get.rs`).
- `EmailSubmission/get` accepts the creation ID (`#send`) of a submission made in
  the same request. When the submission was not created, the source answers that
  get with the error `invalidResultReference`
  (`crates/jmap-proto/src/references/resolve.rs`), so this server reads the
  refusal of the submission first.
- `onSuccessUpdateEmail` answers with a second response, an `Email/set` with the
  call ID of the submission.
- Stalwart sends to the addresses in To, Cc and Bcc in lower case, without
  spaces and once each. It leaves out an address whose domain has no public
  suffix, without an error and without an entry in `deliveryStatus`. When no
  address is left, it refuses the submission with `noRecipients`
  (`crates/jmap/src/submission/set.rs`).

## Drafts

Shown by the VM test, except where the source of 0.15.5 is named.

- `Email/get` returns the last of several headers with the same name, while a
  submission takes the addresses of all To, Cc and Bcc headers and removes only
  the last Bcc header, so the others show a hidden recipient
  (`crates/jmap/src/submission/set.rs`). This server refuses to change or send
  such a draft.
- `Email/set` writes a line break in a header value as it is, and the next line is then a
  header of its own. This holds for the subject, addresses, Message-IDs, and the type,
  disposition, content ID, language and location of a part. A submission also sends to
  the addresses of a `Bcc` header made in this way. In a name, a charset and a file
  name, Stalwart drops or encodes the break, but it writes a NUL in every one of them.
  `Email/get` decodes the headers of a received email, so its values can hold a break
  that the raw header did not show. This server puts a space in place of each run of
  line breaks and control characters.
- `header:Cc:asAddresses:all` returns one list for each Cc header, and the people of a
  named group are in it like the others. A reply to all reads the original this way.
- `Email/set` compares `ifInState` once, before it reads the emails to delete
  (`crates/jmap/src/email/set.rs`), so a change after that moment goes
  unnoticed.
- `Email/set` confirms an update that changes nothing in `updated`, and
  `newState` then equals `oldState`. A call that adds a keyword can therefore pass
  the check of the state, find the keyword of a faster call and still read as
  successful. `pim_send_draft` counts its mark only when the state changed, and
  reads the draft back in the same request.
- `Email/get` shows at most 99 different keywords of an account that are not
  system flags (`crates/email/src/cache/email.rs`, source only). Above that,
  `send_unfinished` can be missing from a draft that has the mark. Sending it is
  still refused.
- Two writes that change one email at the same moment do not both apply. The later
  one is refused with `forbidden`
  (`crates/jmap/src/email/set.rs`, source only).
- `Email/set` with an old `ifInState` fails with `stateMismatch` and changes
  nothing. The state covers all emails of the account, so new mail changes it.
  The `newState` of the answer that stored a draft fits the next `Email/set`.
- One `Email/set` that creates and destroys runs both parts, even when the create
  is refused (`crates/jmap/src/email/set.rs`).
- `headers` lists the headers of the email in their stored order, and
  `bodyStructure` holds every part. A draft that this server stored, and a plain
  one stored over JMAP by another client, have `Message-ID`, `Date`,
  `MIME-Version`, `Content-Type` and `Content-Transfer-Encoding` besides the
  fields that the client set. Stalwart adds those of the five that are missing.
- `bodyStructure` gives each part its own `headers` when `bodyProperties` asks for
  them. Without them, a parameter such as the `size` of a disposition or the
  `method` of a calendar file is not visible, and a copy of the part loses it.
- `bodyValues` holds a `format=flowed` text with its soft line breaks, a space before the
  line end, and the parameters `format` and `delsp` only show in the `headers` of the
  part. This server joins such lines, and with `delsp=yes` without the space, which is
  then not part of the text (RFC 3676).
- `bodyValues` holds a body in UTF-8, with a line feed at the end of each line. Stalwart
  removes every carriage return (`crates/jmap/src/email/body.rs`), so a body that this
  server keeps loses one that stands alone. `isEncodingProblem` reports a damaged
  encoding (source only) and no unknown charset, whose characters become U+FFFD. This
  server keeps neither.
- A draft of Bulwark 1.14.2 is a `multipart/mixed` of a `multipart/alternative` with
  text and HTML, and the attachments (`createDraft` in its `lib/jmap/client.ts`). In
  plain text mode it has the text in place of the alternative. Each attachment has a
  name and a disposition, and a picture that belongs to the HTML has a content ID. A
  picture that the person just put into the text is inside the HTML as a `data:` URL
  until the mail is sent (`components/email/email-composer.tsx`, source only).
- `Email/query` finds nothing by a `header` such as `Message-ID`, because the search
  index has no headers unless the operator turns that field on
  (`crates/email/src/message/index/search.rs`). This server therefore looks for the
  original of a reply or a forward in the thread of the sent email. `Email/get` takes at most 500 IDs by
  default, so that fails for a longer thread.
- The cache of an account keeps each keyword that is not a system flag, also after its
  last email lost it, and has room for 99 (`crates/email/src/cache/email.rs`, source
  only).
- `Email/get` without `maxBodyValueBytes` returns a text whole, whatever its size.
- Stalwart puts an email into a thread when a message ID and the subject without
  its `Re:` or `Fwd:` match (`crates/email/src/message/ingest.rs`). A reply draft whose
  subject changes therefore leaves its thread, and a draft that is not a reply
  gets a new thread ID with each change.

## Calendars and scheduling

- `CalendarEvent/set` takes `sendSchedulingMessages`, default `false` over JMAP
  (`crates/jmap/src/calendar_event/set.rs`), and sends iTIP only when it is true
  and the event has participants. This server always sends `false` and refuses
  events with participants regardless, since other clients (CalDAV) may still
  schedule.
- An event or a task that is created over JMAP has a file without `VERSION` and `PRODID`. A
  `calendar-query` returns that file empty. A `GET`, a listing with `PROPFIND` and,
  in the source, a `calendar-multiget` return it with its content. The VM test shows:
  - The property `prodId` does not help. calcard writes it into the entry as
    `JSPROP`, not into the `VCALENDAR` around it.
  - Once a client has written the two lines over CalDAV, later changes over JMAP
    keep them.
  - An entry that another JMAP client created stays empty in the query, also after a
    change over JMAP. The same holds for entries that this server created before it
    completed the file. They appear when a CalDAV client saves them, or when the
    server runs 0.16.14, which corrects the query and not the file.
- `CalendarEvent/set` refuses the IDs of an expanded query
  (`crates/jmap/src/calendar_event/set.rs`), also for an event that does not
  recur. This server reads `baseEventId` first and writes to that ID.
- Stalwart ignores a property name that it does not parse. The names are in
  calcard 0.3.2, `src/jscalendar/types.rs`, and `src/tools/event-properties.ts`
  is a copy of that list. The rule is `recurrenceRule`, not `recurrenceRules`,
  and the address of a participant is `calendarAddress`. `email` is there only
  when the calendar file has an `EMAIL` parameter, which other clients add when
  the calendar address is not a `mailto:` URI. This server then shows `email`.
- A stored event whose calendar file has no end, or an end equal to its start, has
  no `duration`. `pim_update_event` counts that as no length. A search shows an event
  without an end until 23:59:59, as calcard 0.3.2 works it out, and one with an equal
  end at its start only.
- calcard 0.3.2 does not write a duration of zero. The file then has no end either,
  and Stalwart ends that event at 23:59:59 too. `pim_search_events` has it at its start
  only, because JMAP still says `PT0S`. The tools refuse such a duration.
- An occurrence has no `recurrenceRule` or `recurrenceOverrides`. Only the stored
  event has them.
- `CalendarEvent/set` with a new `start` or `timeZone` for a series leaves the
  keys of its `recurrenceOverrides` as they are. A date that was cancelled then
  comes back at the new time. The VM test shows this for `start`, the source for
  both.
- An all-day series in which another client changed one date has that date in the
  file as `RECURRENCE-ID;VALUE=DATE`. Stalwart leaves it out of
  `recurrenceOverrides`, together with its participants. A new start or a new
  rule over JMAP then leaves the changed date behind. When the file begins with
  the changed date, JMAP shows that date in place of the series. The VM test
  shows both. This server reads the file over CalDAV before it changes or
  deletes such a series. JMAP does not say which file belongs to an event, and
  two calendars can hold the same UID, so it reads every file with that UID.
- An all-day event (`DTSTART;VALUE=DATE`) loses `showWithoutTime` in an expanded
  query, and its `timeZone` is the `timeZone` of the request, or `Etc/UTC`. After a
  JMAP update the stored event has no `showWithoutTime` either. Only
  `iCalendar/convertedProperties/start` still says that it is a date.
  `pim_search_events` therefore reads the stored events in the same request.
- Without `iCalendar/convertedProperties/start`, an all-day event that is made over
  JMAP is written as `DTSTART:20270601T000000` with `SHOW-WITHOUT-TIME:TRUE`. khal
  0.14.1 shows that as an event from 00:00 to 24:00, and the form with a date as
  all-day. This server sets the entry on creation and with `all_day` true. Stalwart then
  writes `DTSTART;VALUE=DATE:20270601` and a `DURATION` in days. The VM test shows it.
- While `iCalendar/convertedProperties` marks a `start` or a `duration` as a date, a new
  time loses its hour in the file. `pim_update_event` removes the marks with `all_day`
  false. The VM test shows it.
- Any JMAP change of an all-day series from another client writes its `UNTIL` with a
  time, `UNTIL=20270903T000000Z` for `UNTIL=20270903`, although RFC 5545 wants a date
  there, and a strict reader can refuse the rule. Not handled. The rules of this
  server have a count.
- Any JMAP change of an all-day series that has several cancelled dates on one line
  (`EXDATE;VALUE=DATE:20270602,20270603`) writes only the first of them as a date, and
  the second as `EXDATE:20270603T000000` (read in the source of calcard 0.3.2, not in
  the VM test). Not handled. Stalwart still leaves out both dates, but another client
  can show the second one again.
- When another client gives one date of an all-day series times of its own, Stalwart
  keeps the all-day date beside the changed one, and a search shows both. The VM test
  shows it.
- An expanded query and `utcStart` and `utcEnd` get these times wrong. The VM test
  shows that the server corrects them:
  - An occurrence of a series in UTC (`DTSTART:20270701T090000Z`) has no time zone for
    Stalwart, so with a `timeZone` in the request it moves to that hour there. Without
    one, an event that has no time zone counts as UTC.
  - Stalwart adds the length of an event to its local start
    (`crates/groupware/src/calendar/expand.rs`). Three hours from 00:30 in New York end
    at 04:30 on the night in March when the clocks change, and at 03:30 for Stalwart.
  - The length of a series is the difference of its two local times
    (`src/icalendar/dates.rs` in calcard 0.3.2). A flight from New York at 09:00 to Los
    Angeles at 12:00 lasts three hours instead of six on each date.
- Stalwart gets the length of a date that was changed alone right, also in another time
  zone, but `recurrenceOverrides` does not name that zone, and the shown date does not
  say that it was changed. This server takes the length of the series unless a changed
  date near the shown one lasts as long. Two dates of one series can begin at the same
  moment, and each keeps its length. The VM test shows both. A date that
  `recurrenceOverrides` leaves out has the length of the series: a period in `RDATE`,
  and a `RECURRENCE-ID` without a time in a series with times.
- calcard 0.3.2 gives the end in a file (`DTEND`) as a duration, which is the exact
  difference. From 10:00 on a Friday to 10:00 on the Monday after the clocks go
  forward is `P2DT23H`, and its days are 24 hours each. The days of a `DURATION` are
  days of the calendar. `iCalendar/convertedProperties/duration` has the name `dtend`
  for the first form only, so this server adds the duration to the start accordingly.
  Without a time zone, it is the difference of the two local times. The VM test shows
  it.
- When one date of a series with times becomes all-day, an expanded query shows it from
  midnight to midnight in UTC, without `showWithoutTime` and in the time zone of its
  `RECURRENCE-ID`. For June 2 in a series in New York, that is 20:00 on June 1. Only its
  entry in `recurrenceOverrides` says that it is all-day, and names its date. The
  `duration` there counts a `DTEND` from midnight in UTC to midnight in the zone of the
  series, `P1DT4H` for one day in New York in June. This server takes the days from
  there. The VM test shows it.
- Stalwart indexes the text of a stored event as a whole, with all its changed dates
  (`crates/groupware/src/calendar/index.rs`). A search for words that only one date has
  finds every date in the range. The VM test shows it.
- `pim_search_events` therefore sends no `timeZone`, asks for a wider range and works
  out the times itself. Its `after` is 27 hours earlier, because an end can be off by
  the 26 hours between two time zones and by the hour of a clock change. Its `before`
  is 14 hours later, because only the offset of an event without a time zone can move a
  start. Stalwart 1.0.0 refuses a range longer than `maxExpandedQueryDuration`, which
  is 365 days, so the limit of the tool has to be 41 hours shorter there.
- A `timeZone` that calcard 0.3.2 does not know is dropped without an error, and
  the entry then floats. Such are an offset (`+09:00`), an abbreviation (`PST`),
  `SystemV/PST8PDT` and a name in small letters (`asia/seoul`). Node.js accepts all
  of them. The VM test shows it for an offset.
- The VM test shows these faults of recurrence rules in 0.15.5:
  - A start on a day that `byDay` does not name is not an occurrence.
  - Stalwart writes `until` as an `UNTIL` in UTC and compares it with the local
    time of each start (`src/datecalc/rrule_iter.rs` in calcard 0.3.2). East of UTC,
    a series in the evening loses its last date. West of UTC, one in the night gets
    a date too many. Other clients read the `UNTIL` rightly, so they show other
    dates. A `count` gives the same dates everywhere, and this server writes only
    that.
  - An `until` at a local time that happens twice, or never, because the clocks
    change is dropped, and the series never ends (never: source only,
    `src/jscalendar/export/convert.rs` in calcard 0.3.2). Every JMAP change of an
    event writes its rule anew, so a change of the title drops the end too (source
    only). `pim_update_event` refuses it.
  - Stalwart keeps the first 3000 occurrences of an event
    (`calendar.max-recurrence-expansions`). A daily series without an end
    disappears from searches after about eight years.
  - Stalwart keeps the time from the first to the last occurrence as 32-bit
    seconds (`crates/groupware/src/calendar/dates.rs`), so 136 years are cut off
    as often as they fit. A search finds nothing after what remains. 3000
    yearly dates leave less than five years, dates every six months about three,
    every four months 47 and every three weeks 36. Weekly and daily dates end
    before 136 years. A series with a count that stays below 136 years is found up
    to its last date.
  - A search expands every occurrence up to its end. When one of them ends at a
    local time that is skipped or happens twice, the search shows no occurrence of
    the series (`crates/groupware/src/calendar/expand.rs`). Because this server asks
    for a wider range, the series is missing up to 14 hours earlier. An occurrence that
    starts at such a time appears at that time in UTC. `pim_update_event` checks a
    new duration on every date except cancelled ones. A rule with `byHour`,
    `byMinute` or `bySecond` has dates that this server does not work out, so it
    takes no new duration.
  - A monthly `byDay` that mixes `mo` and `1fr` has no occurrence, because both
    must hold. This server writes `mo` as `1mo` to `5mo` beside a numbered day.
  - A monthly `byDay` with `nthOfPeriod` -5 makes the rule invalid, and the event
    has no occurrence.
- A `start` at a local time that comes twice, or never, because the clocks change is
  dropped too, on creation and on a change, and the time zone goes with it. The
  answer reports success. When only the end is such a time, the start stays, but no
  search by date finds the event. The VM test shows both, and the tools refuse
  both. `pim_get_event` shows no start for an event that another client stored at
  such a time. Its calendar file keeps the start, also when its title changes over
  JMAP. Node.js and Stalwart can hold different versions of the time zone data (source
  only), so after a recent change of a zone the tools can take a time that Stalwart
  drops.
- An end that comes twice can still have one meaning in the file, such as
  `DTEND:20301103T063000Z` beside a start in New York. Any JMAP change writes it as
  `DTEND;TZID=America/New_York:20301103T013000`, which is an hour earlier for other
  clients and unreadable for Stalwart. `pim_update_event` refuses every change that
  would do so. An end given as a `DURATION` stays. The VM test shows it.
- A new start does not replace a `DTSTART` that Stalwart cannot read. The file then
  has both. The same holds for such a `DTEND`, and for one that is not later than the
  start. These lines are in `iCalendar/properties` as `dtstart` and `dtend`.
  `pim_update_event` removes them when the call gives the start, the duration and the
  time zone, or `all_day` true, and is refused otherwise. The VM test shows it.
- Not handled, read in the source only. Any JMAP change of an event writes its
  calendar file anew, and calcard 0.3.2 then drops an added date (`RDATE`) whose
  local time occurs twice because daylight saving time ends. A date added as a
  period (`RDATE;VALUE=PERIOD`) is not in `recurrenceOverrides`, so it does not
  stop a move of the series. A parameter of the location, such as `ALTREP`, is
  not in `locations`, so a new location drops it.
- Stalwart sends an alarm with `ACTION:EMAIL` as mail when it is due
  (`crates/services/src/task_manager/alarm.rs`). Moving the event moves an alarm
  that is relative to it, and the VM test receives the mail at the new time. The
  mail goes to the address in the alarm if it belongs to the account or if
  `calendar.alarms.allow-external-recipients` is on, and to the account otherwise
  (source only). `pim_update_event` therefore refuses to move such an event.
- Stalwart also mails an alarm with `ACTION:DISPLAY` whose summary or description
  contains `@email` (`crates/groupware/src/calendar/alarm.rs`). The VM test
  receives that mail too. An event title with that text sends nothing.
- When an event has several alarms and one was due, Stalwart schedules only the
  first alarm of the event for later occurrences, until the event is changed
  (source only, `next_alarm` in the same file). A change of the title can
  therefore bring back an email alarm that comes later in the calendar file.
- `alerts` holds the alarms of the event. Parts that JSCalendar has no name for,
  such as a description, `REPEAT` and `DURATION` or `ACTION:AUDIO`, are in the
  `iCalendar` property of the alert, and a patch of one alert (`alerts/<id>`)
  leaves the others as they are. The patch fails when the event has no alert yet,
  so this server then sends the whole `alerts`.
- calcard 0.3.2 does not read a duration of zero. An `offset` of `PT0S` loses the
  trigger of the alarm. This server writes that trigger as an `iCalendar`
  property, which the calendar file shows as `TRIGGER:PT0S`. An alarm of another
  client reads the same way, with `RELATED=END` as a parameter of that property.
  Stalwart itself sends no push message for it (source only).
- `useDefaultAlerts` reads true for every event here, also for one that was
  created with alerts of its own. Stalwart does not store a new value (source
  only, `crates/jmap/src/calendar_event/set.rs`).
- Stalwart stores the `color` of `Calendar/set` in the calendar's preferences and
  does not show it over CalDAV. The colour that a phone sets there is a property
  of its own, which `Calendar/get` does not return.
- Tasks are calendar entries with `@type` `Task`. `CalendarEvent/query` returns
  them among the events and cannot filter by type.
- Runs in the VM, and of calcard 0.3.2 alone, show these facts about tasks:
  - `progress` is the `STATUS` of the calendar file. `CANCELLED` has no name in
    JSCalendar and reads as `CANCELLED`. JMAP has no property for `COMPLETED`, which
    is in the `iCalendar` property of the task and stays when only the progress
    changes. This server writes it there and removes it.
  - A due can be a start and a `DURATION`. `due` is then missing.
  - A due at a local time that comes twice or never is missing too. The file keeps
    it, and the `iCalendar` property of the task shows it. The same holds for a due
    that is no date at all, such as `DUE:tomorrow`, which Stalwart stores.
  - Such a due does have a `due` when the file gives it in UTC beside a start in
    another time zone. The tools read the first of the two moments, although the file
    can mean the second. Any JMAP change then drops the due, so the tools refuse every
    change that does not set a new one.
  - Not handled: a due in the file with a zone name of Outlook, such as `Eastern Standard Time`, at a local time that comes twice or never is compared as UTC, so
    a search by date can miss it by some hours.
  - A task with `PERCENT-COMPLETE` alone has no `progress`, also at 100.
  - A due without an hour (`DUE;VALUE=DATE`) reads as midnight without a time zone.
    Only `iCalendar/convertedProperties/due` says that it is a date. While that entry
    stands, a new time loses its hour in the file. This server sets and removes it.
  - Stalwart mails an alarm with `ACTION:EMAIL` of a task too. It counts from the
    start, or else from the due, and else from `COMPLETED` (the last: source only,
    `src/icalendar/dates.rs` in calcard 0.3.2).
  - Without a filter, `CalendarEvent/query` lists the entries in the order of their
    IDs, undated tasks included.

## Calendars and address books

Shown by the VM test, except where the source is named.

- A calendar or address book that is created over JMAP gets a random address
  (source, `crates/jmap/src/calendar/set.rs`). A new name leaves the address and
  the entries as they are.
- A name has 1 to 255 bytes (the limit: source,
  `crates/jmap/src/calendar/set.rs`).
- The address book that Stalwart creates for an account is not stored as the
  default. `AddressBook/get` reports `isDefault` for it only while it is the only
  one, so with a second address book none is the default.
- An ID counts up within one account (source,
  `crates/store/src/dispatch/store.rs`), so a shared calendar can have the ID of an
  own one. `accountId` tells them apart, and this server always sends the
  account's own.

## Contacts

Shown by the VM test, except where the source is named. The conversion is in
calcard 0.3.2, `src/jscontact/import` and `src/jscontact/export`.

- Stalwart stores a vCard. `ContactCard/set` converts the whole card to
  JSContact, applies the patch and writes a new vCard, also when only
  `addressBookIds` changes. `ContactCard/get` shows the property `vCard`, which
  holds what JSContact has no place for, only when the request names it.
- An entry without `PROP-ID` gets its key from its position. Stalwart sorts the
  lines of a card first, and with more than 20 of them the keys do not follow the
  order of the card. The first change over JMAP writes the keys into the card.
- Apple clients store a custom label as a line `item1.X-ABLabel` beside
  `item1.EMAIL`. When Stalwart writes a card anew, it hands the labels of a field
  out in the order of the keys as text, where `k10` comes before `k2`, so labels
  move to other entries. The label of a removed entry moves to the next one too (calcard run alone, not in the VM test).
  The label of an address becomes a `JSPROP` line, which phones do not read. This
  server therefore sends each label back as a raw line in `vCard/properties` and
  takes it out of the entry. A label of a new entry becomes the vCard parameter
  `LABEL`. Whether phones show that one was not checked.
- Null for one entry, such as `emails/k1`, leaves an empty `EMAIL` line in the
  vCard. This server sends the whole field without the entry.
- A patch cannot add an entry to a field that the card does not have. This server
  then sends the whole field.
- `@type` in an entry becomes a `JSPROP` line of its own (calcard run alone), so this
  server leaves it out.
- A date without a year loses its day when Stalwart writes a vCard 3.0, which is
  what phones store (calcard run alone, not in the VM test). An iPhone writes a
  birthday without a year as the year 1604.
- A `LABEL` line of vCard 3.0 has no place in JSContact. It stays in
  `vCard/properties` when the address changes, with its `TYPE` as the card had it.
  This server compares that with the `contexts` of the address. An `X-ABADR` line
  in the same group as an address, such as `item1`, stays too when the address changes. Some cards
  repeat the address there, and the old one is then still in the card (calcard
  run alone); this server does not check for it. A line in another language, such as
  `ADR;ALTID=1;LANGUAGE=ko`, becomes a patch in `localizations`, and Stalwart
  writes the line again from that patch after the entry itself is gone. This
  server refuses to change such an entry.
- Stalwart keeps the `VALUE` parameter of a line in
  `vCard/convertedProperties` and writes it beside the new value. A plain number
  in a line that was `TEL;VALUE=uri` would then be an invalid URI, so this server
  removes the parameter unless the new value is a URI.
- A `BDAY` with a time becomes a UTC moment. Its offset is lost in JSContact, and
  a time without an offset counts as UTC. Any change of the card over JMAP, also
  of another field, writes the UTC moment into the vCard.
  `BDAY:1990-05-06T00:30:00+09:00` becomes `BDAY:1990-05-05T15:30:00Z`, the day
  before. `ContactCard/get` does not show the offset, so this server cannot tell
  when a change loses one. It allows the change, and the descriptions of
  `pim_update_contact` and `pim_move_contact` say so.
- A `BDAY` with `CALSCALE=CHINESE` gets the property `calendarScale` beside
  `date`, and so does an `ANNIVERSARY` (calcard run alone). When Stalwart writes
  the vCard, it reads that property only inside `date`, so any change of the
  card makes the lunar date a Gregorian one for a phone. This server therefore
  sends the four calendars that Stalwart knows, `chinese`, `islamic-civil`,
  `hebrew` and `ethiopic`, inside `date`. Not handled (calcard run alone):
  another calendar name is lost for the phone with any change, while
  `pim_get_contact` still shows it.
- Stalwart decides by a hash whether a changed card goes to the search index
  again. The hash covers the values without the names of their fields
  (`crates/groupware/src/contact/index.rs`). A value that moves from one field to
  another in one change leaves the hash as it was, so `email` does not find an
  address that moved from a note to the emails. Two changes, first the removal and
  then the addition, avoid this, and the description of `pim_update_contact` says
  so.
- Stalwart indexes the kind of a card in upper case and compares the `kind`
  filter with it as it is, so only `GROUP` finds groups.
- `ContactCard/set` checks that a UID is unique in an address book when it
  creates a card, but not when it moves one (source only,
  `crates/jmap/src/contact/set.rs`).
- `ContactCard/query` answers `inAddressBook` from the store and `uid` from the
  search index, which gets a new card a moment later. The check before a move
  therefore reads the UIDs of the whole address book. Without a sort, PostgreSQL
  promises no order, so this server reads pages sorted by `created` and starts
  again when `queryState` changes between them.
- `ContactCard/query` lowers `limit` to `jmap.protocol.query.max-results`, 5000 by
  default (source only, `crates/jmap/src/api/query.rs`). This server follows
  `total`.
- Not handled (calcard run alone):
  - An entry whose `PROP-ID` is a number with a leading zero cannot be named in a
    patch. The change fails with `INVALID_REQUEST`.
  - On a card with two `FN` lines, every write makes the other one the display
    name.
  - A birthday with a basic date and an offset in a vCard 3.0, such as
    `19900506T003000+0900`, is stored as the year 65535. A birthday with hyphens
    in a vCard 4.0 loses its day.

## Sieve scripts

Read in the source of 0.15.5, except where the VM test is named.

- `SieveScript/set` accepts new source for the active script, and it filters the
  next mail. The VM test showed the write succeeding before this server refused
  it.
- Activating a script writes only the account's active script ID
  (`crates/jmap/src/sieve/set.rs`). The state of `SieveScript` stays the same,
  so `ifInState` does not notice an activation.
- `SieveScript/get` without IDs stops at `jmap.protocol.get.max-objects`, 500 by
  default, and does not say so (`crates/jmap/src/sieve/get.rs`). An account holds
  at most `object-quota.sieve-script` scripts, 100 by default. When an operator
  sets the first below the second, this server can miss the active script and
  save or delete a script that it includes.
- The vacation reply is a script named `vacation`. `SieveScript/set` and
  ManageSieve refuse that name in any case for other scripts, and refuse new
  source for the reply's script. `SieveScript/set` does activate and delete it.
- `VacationResponse` and `SieveScript` share one state. An old `ifInState` fails
  the call with `stateMismatch`, which the VM test shows for the reply.
- An active script can include another personal script. Stalwart looks it up by
  name for each mail (`crates/email/src/sieve/ingest.rs`), so new source for the
  included script takes effect without an activation. Stalwart skips an
  included script that does not exist and goes on with the active one
  (`src/runtime/context.rs` in `sieve-rs` 0.7.1).
- The compiler accepts the command `include` only as one unbroken word, in any
  case (`src/compiler/lexer/tokenizer.rs` in `sieve-rs` 0.7.1). An included
  global script can include a personal one.
- `Blob/upload` keeps an unused blob for `jmap.protocol.upload.ttl`, one hour by
  default, and counts it toward the account's quota for temporary uploads, 1000
  files or 50 MB by default (`crates/common/src/config/jmap/settings.rs`).
  `pim_validate_sieve_script` uploads one blob per call, and the mail tools upload
  one for each new file.
