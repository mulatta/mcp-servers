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
- The session lists `maxExpandedQueryDuration` `P52W1D` for calendars, and
  `pim_search_events` keeps to those 365 days. Stalwart 0.15.5 itself does not
  enforce the limit, see the table below.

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
| Contact name and text search use name components only, not `name.full`, and match whole words | Contacts are written with given-name and surname components | 1.0.0 also searches the display name. Whole words: not checked |
| Identities are created on first `Identity/get` only for addresses that pass `sanitize_email`, which checks the public suffix list | Test accounts use a reserved domain with a real suffix (`example.org`) | 0.16.6 also accepts reserved domains such as `.test`. Other unknown suffixes are still refused in 1.3.2 |
| A delivered message whose Message-ID the account already holds is skipped as a duplicate, unless the copy is in the first mailbox of this delivery or in Junk (the exception: source only) | Mail sent to the account itself never reaches its Inbox; tests send to a second account | 0.16.0, which skips only when the copy is in one of these two |
| On PostgreSQL, `ContactCard/query` with a sort and without a filter returns no contact | `pim_search_contacts` then sends a filter that every contact matches, `NOT` with `createdBefore` 1970 | Not checked |
| Text search reads the search index, written shortly after an object | Tests poll; descriptions warn that new items appear in text searches after a moment | Not in 1.3.2, by design |
| On PostgreSQL, `Email/query` compares `text`, `subject` and `body` in the one language that Stalwart detects in the query. The words of an email are stored in the language detected there. `invoice` is reduced to a stem in English and kept in the other languages, so an English query misses it in a Korean email. A prefix such as `en:` or `ko:` names the language of the query (`crates/nlp/src/language/mod.rs`) | `pim_search_emails` looks for the words in English and in Korean, which stands for every language without stems. This covers all mail while `store.<id>.languages` of the PostgreSQL store is unset, which means English only | Not checked |
| On PostgreSQL, `Email/query` compares `minSize` and `maxSize` as 32-bit numbers. `minSize` of 3000000000 becomes negative and finds all mail | `pim_search_emails` refuses more than 2147483647 bytes | Not checked |
| `Email/query` with `inMailboxOtherThan` leaves out an email that is in the named mailbox and in another one too, while RFC 8621 keeps it | `not_in_mailbox_id` sends `NOT` with `inMailbox`, which means the same everywhere | Not checked |
| `Email/query` finds a message by `hasAttachment` only when Stalwart indexed the text of an attachment, so it misses a PDF or an image (the image: source only, `crates/email/src/message/index/search.rs`). `Email/get` reports `hasAttachment` correctly | `pim_search_emails` has no such filter | 0.16.0 |
| `CalendarEvent/set`, `ContactCard/set` and `EmailSubmission/set` ignore `ifInState` without an error (submissions: source only, `crates/jmap/src/submission/set.rs`) | A change between the check of an event and the write goes unnoticed | 0.16.14 for events and contacts, 1.2.0 for submissions |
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
- `Email/set` compares `ifInState` once, before it reads the emails to delete
  (`crates/jmap/src/email/set.rs`), so a change after that moment goes
  unnoticed.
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
- Stalwart puts an email into a thread when a message ID and the subject without
  its `Re:` match (`crates/email/src/message/ingest.rs`). A reply draft whose
  subject changes therefore leaves its thread, and a draft that is not a reply
  gets a new thread ID with each change.

## Calendars and scheduling

- `CalendarEvent/set` takes `sendSchedulingMessages`, default `false` over JMAP
  (`crates/jmap/src/calendar_event/set.rs`), and sends iTIP only when it is true
  and the event has participants. This server always sends `false` and refuses
  events with participants regardless, since other clients (CalDAV) may still
  schedule.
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
  no `duration`. `pim_update_event` counts that as no length.
- An occurrence has no `recurrenceRule` or `recurrenceOverrides`. Only the stored
  event has them.
- `CalendarEvent/set` with a new `start` or `timeZone` for a series leaves the
  keys of its `recurrenceOverrides` as they are. A date that was cancelled then
  comes back at the new time. The VM test shows this for `start`, the source for
  both.
- An all-day event from another client (`DTSTART;VALUE=DATE`) loses
  `showWithoutTime` in an expanded query, and `timeZone` reads `Etc/UTC` instead
  of null. `pim_search_events` therefore reports it with `all_day` false. After
  a JMAP update the stored event reads the same way, although its calendar file
  keeps the date.
- Not handled, read in the source only. Any JMAP change of an event writes its
  calendar file anew, and calcard 0.3.2 then drops an added date (`RDATE`) whose
  local time occurs twice because daylight saving time ends. A date added as a
  period (`RDATE;VALUE=PERIOD`) is not in `recurrenceOverrides`, so it does not
  stop a move of the series. A parameter of the location, such as `ALTREP`, is
  not in `locations`, so a new location drops it.
- Not handled, read in the source only. Moving an event also moves the email
  alarms that are relative to it (`ACTION:EMAIL`), which another client has set, and Stalwart sends them
  at the new time (`crates/services/src/task_manager/alarm.rs`).
- Tasks are calendar entries with `@type` `Task`. `CalendarEvent/query` returns
  them among the events and cannot filter by type.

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
  `pim_validate_sieve_script` uploads one blob per call.
