# Verification record

## 2026-12-25: VM test of events that other clients stored

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5. New checks:

- an event whose file has a start or an end that Stalwart cannot read gets one start
  and one end;
- no change writes an end that comes twice, and Stalwart writes one when another JMAP
  client changes the event.

Not tested: how phones show the changed events.

## 2026-12-25: VM test of tasks

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5. Its `jmap.protocol.get.max-objects` is 100. New checks:

- a CalDAV `calendar-query` returns new tasks with their content, and a task of
  another JMAP client empty;
- tasks of this server and of a phone are listed by due date and progress, undated
  ones included;
- a task with a percentage and no status is listed by the progress that follows from
  it;
- a due that is a start and a duration, a time that the clocks skip or repeat, or
  text that is no date is shown, and the first three are found by date;
- no change drops a due that comes twice, and Stalwart drops it when another JMAP
  client changes the task;
- completing, reopening and moving a task writes what the phone reads, and its
  other properties and its reminder stay;
- tasks with participants, a recurrence rule or a reminder by email are refused as
  documented, also when only one date of a task that repeats has a guest;
- a task with a date is due from midnight in the time zone of the person;
- 101 tasks are listed although one request reads only 100 entries.

Not tested: how phones and task apps show the result.

## 2026-12-25: VM test of new events in a calendar file

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5. New checks:

- a CalDAV `calendar-query` returns new events with their content, in the default
  calendar and in one whose name has special characters, also after a later change. It
  returns an event of another JMAP client empty;
- an event that starts or ends at a local time that comes twice or never is refused,
  and Stalwart loses such an event.

Not tested: the order in which phones ask. A `calendar-multiget` was only read in the
source.

## 2026-12-25: VM test of recurring events and reminders

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5. New checks:

- series on named weekdays, numbered weekdays and days of the month, their
  occurrences in a search, and the rule in the calendar file that a phone downloads;
- a series with `until` has the same last date in the morning, the evening and the
  night, in Asia/Seoul and in America/New_York;
- yearly, monthly, weekly and daily series without an end are found 1, 6, 30 and 60
  years later, or up to the last date that the result names;
- `mo` together with `1fr` shows every date;
- a new start that the rule does not name is refused, and Stalwart leaves such a
  start out;
- a series with a date that ends in a clock change is refused, and Stalwart hides
  such a series. A cancelled date does not count, and a rule with `BYHOUR` takes no
  new duration;
- an all-day series is a date in the calendar file, also after it moved or got a new
  rule, and a search in the morning finds its last day. A series is refused for an event
  with two time zones;
- the reminders in the calendar file. Reminders of other clients that the input
  cannot express, such as one with a repetition or at the end of the event, stay and
  are named;
- an event with a reminder by email is not moved. When another client moves it,
  the mail arrives. A reminder of this server on an event whose title contains
  `@email` sends none.

The dates that the tools work out for 3000 random rules, 2.3 million dates, equal
those of calcard 0.3.2. So do the local times that happen once, for 16 time zones in
six years between 1987 and 2087. This comparison is not part of the tests.

Not tested: how phones and calendar apps show these events and reminders.

## 2026-12-25: VM test of time zones and all-day events

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5. New checks:

- a time zone in small letters is stored in its right spelling, and an offset and an
  abbreviation are refused;
- a search at 08:00 in Seoul finds the all-day event of that day before an event at
  08:10, and ranges around midnight in Seoul, New York and Santiago hold the right
  dates, also on a night whose midnight the clocks skip. Without `time_zone`, the search
  takes the zone that the flakelet module sets;
- ranges of half an hour hold a series in UTC and one without a time zone, each seen
  from Seoul, the second date of a flight from New York to Los Angeles, and an event
  during which the clocks change, and the ranges beside them do not;
- one date of an all-day series with times of its own has its own time zone, and
  Stalwart shows the all-day date beside it;
- a date that a phone moved to three hours in New York time in a series of Seoul lasts
  three hours, and two dates of one series at the same start keep their two lengths;
- one date of a series with times that alone is all-day has the day of the person, in a
  series in UTC and in one in New York;
- an end in the file is exact over a weekend on which the clocks change, and an event
  that ends at its start is found at that moment only;
- a search for words that one date of a series has finds its other dates too;
- pages of one event hold each event of a range once, and a range of a year is
  answered;
- a duration of zero is refused, and Stalwart lets such an event last until midnight;
- an all-day event is a date in the calendar file, also after a change of its text,
  start or length. An event of another client that gets a time has that time there,
  and one with a time that becomes all-day has only a date;
- an all-day series in which a phone moved one date is not moved, and its text
  changes without a loss. Stalwart would leave the moved date behind and bring the
  old one back. It is not moved either when only a copy in another calendar has such a
  date, and neither changed nor deleted when one of its dates has a guest.

The zone rule was also compared with calcard 0.3.2 alone: it reads all 1671
accepted spellings of the names that Node.js and the time zone database have. This
comparison is not part of the tests. khal 0.14.1 shows both forms of the calendar
file as [upstream.md](upstream.md#calendars-and-scheduling) says.

Not tested: how phones show the events.

## 2026-12-25: forward an email

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. The original
had a text of 10,001 lines with an HTML version, a PDF, an inline picture with a content
ID that the HTML shows, and an attached email. The draft quoted every line in its text and
the HTML in its HTML, in a container with the style of its body. It held the three files,
and the picture kept its content ID and its disposition. After `pim_update_draft` with one
edit and `pim_send_draft`, the original had `$forwarded`. The second account received a
forward with `html_body` as a `multipart/mixed` of the `multipart/alternative` with the
two bodies and the three files. Nothing in it named the Bcc of the original. A forward
with a text of 5.2 MB and `html_body` was refused with the size of the request, and no
draft was stored.

An email whose HTML named EUC-KR only in a `meta` tag, and one with a text in an unknown
charset, were shown as `undecoded`. The second account received each of these bodies as a
file with the same bytes and the charset of its header, or none, beside the quote.

Not shown: an email above the size limit of Stalwart, and how mail clients display a
forward, also whether each shows a picture that stands in the `multipart/mixed` and not
in a `multipart/related`.

## 2026-12-25: reply to all

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. The original
named the account in other letters, a group, the sender again in Cc, and a second Cc
header. The draft had each other person once, and one of them in Bcc where the call
put them. Replies to an email with `Reply-To`, to one in the Inbox from the account
itself with a `Reply-To`, and to one in Sent went to the second account. An address in
the `Reply-To` of an email in Sent was left out. An email of the account to itself was refused.

## 2026-12-25: the original of a reply

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. A reply that
was sent at once marked the email that it answered. A reply that was a draft, was
changed by `pim_update_draft` and was then sent marked both copies of its original. A
reply with another subject reported `not_found`. `Email/query` did not find an email
by its Message-ID.

A mark that is refused or runs out of time is covered by the protocol tests with the
fake server only.

## 2026-12-25: line breaks in header values

The VM test passes with received emails that hide a line break and a further header in
the encoded subject, in names, in the Message-ID, in `References`, and in the type,
charset, file name, disposition, content ID, language and location of attachments. It
tried CR LF, a lone CR, a lone LF, a folded line with a tab, NUL, U+0085, U+2028 and a
Korean subject. No stored reply, reply to all, forward or changed draft had the further
header or a control character in any header, and a sent reply went to the named person
only. Against the commit before, the reply had the hidden `Bcc`.

## 2026-12-25: HTML and attachments in new mail

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. A draft
took seven parts of an email that another client wrote: an inline picture with a
content ID, languages and a location, a text in EUC-KR, an attached email, an
inline text whose lines end with a line feed, a picture without a disposition, and
an XML file and a text with the charset `us-ascii`. It also took two new files. Each
part read back with the same name, type, charset, disposition, content ID, language,
location and bytes, except that the inline text became an attachment and the attached
email became the file `message.eml`. The same mail was sent, and the second account
received its HTML and all nine files. The email parser of Python found the subject of
the attached email in what that account received. It found none in a
`message/rfc822` part that Stalwart had written, because that part was in base64.

Not shown: an email above the size limit of Stalwart, how mail clients display an
attached email of either type, and an account without the permission to upload.

## 2026-12-25: changing drafts of Bulwark

The same check passes with drafts in the shape that Bulwark 1.14.2 writes, stored
over JMAP. They had HTML, a PDF, a text in EUC-KR with a long Korean name, an inline
picture and an attached email. `pim_update_draft` asked for the HTML and, because of
the attached email, for the attachments. It kept the bytes and properties of each
attachment, except the type of the attached email, removed the HTML for `null`, and
took a new list of attachments. It also kept a file without a disposition. It refused
twelve drafts of other shapes and left them as they were: two Cc headers, a named
group in Cc or From, an attached text without a name, a disposition with a size, a
description of an attachment, a method in a type, HTML with a parameter other than its
charset, a picture inside the HTML, only HTML, `Reply-To` and `X-Priority`. A draft
whose text had `delsp=yes` was changed, and `pim_get_email` had shown the word that
its line break split as one.

A draft with formatting, a signature, a picture by content ID and one inside the HTML
kept both bodies and every file when only the subject changed. One edit changed a name
in the text and in the HTML, a list with an edit that did not fit changed nothing, and
one edit for each body changed words that formatting split. A text in EUC-KR stayed,
and one in an unknown charset was refused. A text with `format=flowed` got each
paragraph as one line, and an edit that left a space at the end of a line joined nothing.

The drafts came from the test and not from a running Bulwark. A change by another
client between the two requests is covered by the protocol tests with the fake
server only.

## 2026-12-25: contents of attachments

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. One email
held eleven attachments: five texts in four charsets, a text that does not fit its
charset, one with an unknown charset, an image, an empty file, an attached email and
a file of 30,000 bytes. `pim_get_attachment` returned each one byte for byte or as the
expected text, and refused it with its size when `max_bytes` was one byte lower. It
returned a file of 6,000,000 bytes whole and refused one of 6,000,001 bytes. It
refused the blob of another email and the blob of the whole email. The call that finds
the attachment deleted between its two reads is covered by the protocol tests with the
fake server only.

A separate run read the peak memory of the server from `/proc`. It rose from 108 MB to
196 MB in the first call for a file of 6,000,000 bytes, and to 300 MB with four such
calls at once after several others.

## 2026-12-25: a draft is sent once

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. Five
drafts were each sent by 16 calls of `pim_send_draft` at the same moment. For each
draft one call succeeded, Stalwart held one submission, and the second account
received one email. The other calls were refused with `SEND_UNFINISHED` or
`NOT_A_DRAFT`. Before the change, the same step made 10
submissions of one draft, and the second account received it 10 times.

The calls went to one server process. The process shares no lock between calls, so
Stalwart alone decides which one sends, but two processes were not run. An unknown
outcome, a refused removal of the mark and a change between the check of the state
and the write are covered by the protocol tests with the fake server only.

## 2026-12-25: VM test of calendars and address books

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes against
Stalwart 0.15.5, with every tool allowed by name:

- an event in a new calendar and a contact in a new address book are still there
  after a rename, for the tools and over CalDAV and CardDAV, which show the new
  names at the same addresses;
- the colour that a tool sets and the one that a phone sets over CalDAV do not
  change each other;
- a calendar and an address book that the second account shares, with the right
  to change them, are neither listed nor changed.

Not shown: how a phone or Bulwark displays a new calendar, its new name or its
colour.

## 2026-12-25: VM test of contacts

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes against
Stalwart 0.15.5, with every tool allowed by name:

- a contact stored over CardDAV as a phone writes it, with 11 emails, 10 of them
  with a custom label, keeps every label, the photo, the other organization, the
  other note and the other parts of its name when one phone number, organization,
  note and surname change, and when one email is removed. The labels were read
  over CardDAV;
- a change sent straight to Stalwart moves the labels of such a contact to other
  emails;
- a change of an address that has a `LABEL` line or a translation, and of a
  translated name, is refused. Another change of the same card keeps the
  translations. A work address changes beside a `LABEL` line of the home address,
  and the line stays;
- a phone stored as a URI becomes a plain number without `VALUE=URI`, or another
  URI with it. This was read over CardDAV;
- a birthday with a time and an offset is shown as `born_at`, not as a day.
  `1990-05-06T00:30:00+09:00` is `1990-05-05T15:30:00Z` in the vCard after a
  change of other fields;
- a new number and a new title sent at the same moment both stay, six times in a row;
- a birthday with `CALSCALE=CHINESE` is shown with its calendar and keeps it over
  CardDAV after a change of a note, which a change sent straight to Stalwart does
  not;
- an email address that moves from a note to the emails in one call is not found
  by `email`, and in two calls it is;
- a group gets, lists and loses members, also one whose contact was deleted;
- a contact moves to a second address book and is refused where a copy exists;
- 110 contacts were stored in two address books each. Moving one right after that
  is refused, for the first and the last of them. A group of 100 of them lists
  both cards of every member.

Not shown: how an iPhone displays a card after such a change, a server that
lowers `jmap.protocol.query.max-results`, which only a protocol test covers, a
contact that changes between two pages, and a change by another client between
the read and the write of a contact, which Stalwart 0.15 does not detect.

## 2026-12-25: VM test of spam reports

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes against
Stalwart 0.15.5, with every tool allowed by name. A step of its own reads in
Stalwart's log what each call taught the spam filter:

- a report of spam, and one of no spam, teach once, and repeating them teaches
  nothing;
- moving an email into Junk, out of it, and from it to Trash;
- a training uses only the last of the reports that an email had that day, and
  skips a report made after a training on the same day, which is a fault of
  Stalwart;
- after the deletion and a purge, the database still holds the emails that taught
  the filter, with an expiry 180 days after the lesson, and not the one that did
  not.

Not shown: that the trained filter then judges similar mail better. That is
Stalwart's part, and the VM has too little mail to tell.

## 2026-12-25: VM test of words, sort orders and filters

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes against
Stalwart 0.15.5 on PostgreSQL, with every tool allowed by name:

- an English word found in an English and in a Korean email;
- a common English word in a search, and a word at the end of an email of 700 KB,
  as the tool description says;
- a word in brackets at the start of an English and of a Korean subject, which no
  filter finds;
- `pim_search_emails` in each of the six orders, ascending and descending, with
  and without a mailbox, over two pages, and with each new filter alone and
  combined;
- a keyword in Korean with a space, and the order of two emails with the same
  first recipient;
- `pim_search_contacts` by both dates, ascending and descending, without a
  filter, with an address book and with a text.

The database of the VM has one locale, so the order of capitals under another
one is not shown.

## 2026-12-25: VM test of IDs

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes against
Stalwart 0.15.5, with every tool allowed by name:

- the ID of a thread given as an email, and an ID with the lower 32 bits of a
  mailbox, are `NOT_FOUND` in every tool that reads or changes mail by ID, the
  draft tools included, and as the original of a reply or a forward or the source of
  an attachment. Before the change,
  Stalwart acted on another object in each of them, or a tool did not say that
  the ID was wrong;
- an email that got a new ID, because Stalwart joined two threads, is `NOT_FOUND`
  under the old one;
- a parent mailbox that does not exist is `INVALID_REQUEST`;
- the ID of an occurrence, for which Stalwart answers with a calendar, is
  `NOT_FOUND` in every tool that takes the ID of a calendar, an address book, a
  contact or a script, and nothing changes. The event tools still take it.

Not shown: an account with more mailboxes than one answer lists, and a server
that lists fewer emails than a call names. The protocol tests cover both with the
fake server. Neither shows the ID of an email that equals the ID of an occurrence.

## 2026-12-25: whole emails

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes. An email with
a text of 4000 lines and an HTML version came back whole, the HTML as it was stored.
An email of 8.4 MB was refused with the size of its result, and was cut when the call
gave a limit.

Not shown: how a client moves a long result into a file.

## 2026-12-25: VM test of tools allowed by name and of the corrected faults

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes with
Stalwart 0.15.5 and Kanidm 1.12, with all 39 tools allowed by name. It ran after
each change of this series, with the checks that the change added:

- an active Sieve script is not overwritten;
- a deleted password whose cached sign-in expired works until Stalwart restarts,
  which is a fault of Stalwart;
- a vacation reply without a text is refused and mail still arrives, and turning
  the reply on names the filter that stops;
- mail is not filed in Trash or Junk beside another mailbox, where Stalwart
  would purge it;
- events of other clients: recurring ones, ones with participants, and tasks;
- a series with a cancelled date is not moved, because Stalwart would bring the
  date back;
- recipients that Stalwart refuses, one alone and one among others;
- a draft whose From differs from an identity in the case of its letters is sent, and
  one whose From is no identity is refused;
- drafts of other clients keep what the call does not change, or are refused, and
  Stalwart refuses an old state for mail.

The checks that Stalwart ignores an old state for events and contacts, of the
attachment filter, of a draft with the headers `User-Agent` and
`X-Bulwark-Signature`, of a tag with a slash and of a stored all-day event ran
with the last changes. The
answers of the fake server in the protocol tests were compared with answers
recorded in the VM. `npm test`: 211 tests in 12 files pass, also inside the Nix
package build.

Not shown by the VM test: a change by another client in the moment between a
check and the write after it. The protocol tests cover it with the fake server.

## 2026-12-24: Node.js instead of Bun

The server moved from Bun to Node.js 24, built with npm. `npm test`: 83 tests in
10 files pass, also inside the Nix package build. The VM test below passes with
the new package on x86_64-linux.

## 2026-11-11: protocol suite

`bun run test`: 100 tests in 12 files pass, also inside the Nix package build.

## 2026-11-11: VM test against Stalwart 0.15.5

`nix build .#checks.x86_64-linux.vm-flakelet-pim` on x86_64-linux passes: device
login through the login unit with registered clients required, all 39 tools
over HTTP, delivery to a second account, a clean journal, and `AUTH_REQUIRED`
after revocation.

Found and fixed on the way (see [upstream.md](upstream.md)): plain events
refused as occurrences, the 365-day expansion limit, `filter: null`, contact
name search, Sieve validation of an uploaded blob, and identities for
addresses without a public suffix.

## 2026-11-13: VM test with Kanidm application passwords

The same check passes with accounts in Kanidm 1.11 over LDAP, binding through a
Kanidm application: the server signs in with an application password issued
for it, all 39 tools pass, it stays signed in across a Stalwart restart, the
next call after the person deletes that password is `AUTH_REQUIRED` while the
account's other application password still works, and the Unix password no
longer signs in to mail.

## 2026-12-24: VM test with Kanidm 1.12

The same check passes on x86_64-linux with Kanidm 1.12.4 and nixpkgs' own
`stalwart_0_15` and web admin bundle, without the packaging workarounds the
test carried before.
