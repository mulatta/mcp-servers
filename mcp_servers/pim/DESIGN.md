# PIM MCP design

This file describes the PIM server: what it covers, the rules its tools keep, and
what it leaves out and why. [README.md](README.md) describes how to run and call
the server. [docs/upstream.md](docs/upstream.md) records how Stalwart behaves.

## Purpose

An agent reads and changes one person's mail, calendars, contacts, tasks and
mail filters on one Stalwart server. The person uses the same account from a
phone and a webmail client at the same time, so the server is one client among
several and never the owner of the data.

The agent sees only tool descriptions, results and error messages. Anything it
must know to call a tool safely is therefore in one of those three. An input
that the server refuses gets an error that names the broken rule.

## Shape

| Part | Does |
| --- | --- |
| `src/server.ts`, `src/http.ts` | Serve MCP over stdio or HTTP, apply the deadline and turn errors into results |
| `src/config.ts` | Parses the environment, including the allowed tools |
| `src/jmap/client.ts` | Sends JMAP requests to one origin and one account, and maps method errors. Sends CalDAV requests to the same origin |
| `src/tools/` | One definition per tool: input, effect, description and the JMAP calls it makes |

The server keeps no mail, no queue and no file. Its only state is the cached
JMAP session and whether Stalwart refused the password. A restart loses nothing.
Cancelling one call leaves the others running, even when they wait for the same
session. The request for a session therefore has a deadline of its own.

Every tool works on the account's own data.

## Permission

Stalwart does not narrow what the password can do, so the list of allowed tools
is the only limit on the agent.

- **The unit is the tool.** `PIM_TOOLS` names the allowed tools, one by one. A
  tool that is not named is neither listed nor callable. Without the setting,
  every tool that only reads is allowed.
- **A name never grants more later.** There are no groups, no patterns and no
  word for every tool. An unknown name stops the start. With the setting, an
  update cannot add a tool to a running server. Without it, an update adds each
  new tool that only reads.
- **A tool has one effect, whatever its input.** The operator can then decide by
  the name alone. A tool whose input could give it a second effect refuses that
  input, or is split.

| Effect | Means | Examples |
| --- | --- | --- |
| `read` | Changes nothing | `pim_search_emails` |
| `change` | Changes the account and sends nothing. Deletes nothing for good, except that Stalwart later deletes mail moved to Trash or Junk | `pim_move_emails`, `pim_create_draft` |
| `destroy` | Deletes something for good | `pim_destroy_emails`, `pim_delete_event` |
| `send` | Mail can reach other people, now or later | `pim_send_email`, `pim_set_vacation`, `pim_activate_sieve_script` |

Stalwart deletes an email for good some time after it enters Trash or Junk, 30
days by default, even when it is in other mailboxes too. The tools that move
mail there say so. Filing an email there while it stays elsewhere is refused,
because it would look kept.

Activating a Sieve script has the effect `send`, because a script can forward
mail. Saving one has the effect `change`: it takes no input that activates the
script, and it refuses to overwrite the active one. An agent can therefore
propose a filter that a person activates.

An active script can include another one by name. A script saved under that name
filters mail at once. When it is deleted, mail that it kept can reach a command
in the active script that forwards it. While the source of the active script
contains the word `include`, no script is therefore saved or deleted. The test
never misses an include, because a Sieve command is one plain word. It also
refuses when the word stands only in a comment or a string, and when only global
scripts are included. The latter is needed, because a global script can include a
personal one.

One case escapes both refusals. Another client can activate a script between the
check and the write, and `ifInState` does not help, because activating a script
leaves the state as it was. For the same reason, changing only the subject of a
reply that is on turns it on again when another client activated a filter in that
moment. The result names the filter that stopped, unless the active script
changed during the write itself.

Checking a Sieve script has the effect `read`. Stalwart checks only source that
was uploaded, so the tool uploads it as a temporary blob. No script refers to
the blob, no client lists it, and it expires after
`jmap.protocol.upload.ttl`, an hour by default.

## Scope

| Area | Read | Write |
| --- | --- | --- |
| Mail | Search, one email, the contents of an attachment, a thread, mailboxes, identities | Flags, tags, filing, mailboxes, reporting spam and taking a report back, trash, permanent deletion, drafts, replies to one person or to all, forwards, and sending with HTML and attachments |
| Calendar | Calendars, events in a time range, one event with its reminders | Create, change and delete events without participants, also recurring ones, set reminders on the screen, create, rename and colour a calendar |
| Contacts | Address books, search, one card, the members of a group | Create, change, move and delete a card, create a group, add and remove members, create and rename an address book |
| Tasks | List by due date and progress, one task | Create, change, complete and delete a task without participants |
| Filters | Sieve scripts, checking a script, the vacation reply | Save, activate and delete scripts, set the vacation reply |

## Rules for every write

1. **A write is sent once.** The server never repeats a write whose outcome it
   does not know.
1. **Success means that the effect happened.** A tool confirms the effect that
   its name promises, not that Stalwart accepted the request.
1. **"Nothing was changed" is a fact.** A tool says so only when Stalwart
   confirmed that no part of the call applied. When a call has several steps and
   a later one failed, the error says which steps applied and names the IDs. A
   step that only completes or checks a confirmed write is no reason for an error:
   the result says what it did not do, also when the time of the call runs out. A
   call on a list of emails succeeds when at least one changed, and the result
   names the ones that did not.
1. **A write touches only what the caller named.** Stalwart finds an object by a
   part of its ID and confirms the ID that it was given, so an ID of something
   else can change an email or a mailbox that nobody named. A tool asks which IDs
   are real first. One that is not is `NOT_FOUND`, in the list of failures where
   the tool has one. The IDs of calendars, address books, contacts and scripts
   have at most 32 bits, so a longer one, such as the ID of an occurrence, is
   `NOT_FOUND` before a request is sent. A shorter ID does not tell what it belongs
   to, so the `event_id` of a stored event can pass as a calendar. A parent mailbox
   that is gone is `INVALID_REQUEST`, because Stalwart refuses it in the write
   itself.
1. **Nothing disappears silently.** When a write would drop content or switch
   something off that the caller did not name, the tool refuses or reports it.
1. **A check and the write after it see the same data.** Another client can
   change the account between the two. For emails, the vacation reply and saving
   or deleting a Sieve script, a tool that checks before it writes passes the
   state it read as `ifInState`. When that state is old, Stalwart changes
   nothing, and the tool reads and checks once more. A second refusal is an
   error that says to call again. New mail changes the state of emails too, so a
   busy account can cause that error. Stalwart 0.15 ignores `ifInState` for
   events, contacts and submissions, so a change made between the check and the
   write goes unnoticed there. A change of a contact or a task writes back
   what it read, so the server makes its own ones in turn. Stalwart compares the state
   once, when it starts the write, so a change during the write itself can go unnoticed
   too. Sending a draft closes both gaps with a mark, see [Sending](#sending).

## Rules by area

### The active script

Stalwart runs at most one Sieve script per account for incoming mail, and the
vacation reply is one of them. The reply and the person's filters therefore
exclude each other.

| Active before | Call | Active after |
| --- | --- | --- |
| Nothing | Turn the reply on | The reply |
| A filter script | Turn the reply on | The reply. The result names the script that stopped |
| The reply | Activate a filter script | The script. The result says that the reply stopped |
| The reply | Turn the reply off | Nothing. The earlier filter script does not come back |
| A filter script | Activate another one | The other one. The result names the script that stopped |
| The reply | Deactivate filtering | Nothing. The result says that the reply stopped |
| Anything | Activate, save or delete the reply's own script | Unchanged. The call is refused and names `pim_set_vacation` |

The server does not bring the earlier script back, because it keeps no state
that could tell it which one that was. The caller can, with the ID from the
result. The script list marks the script that belongs to the reply.

`pim_set_vacation` reads the reply first and always sends whether it is on,
together with its text. When the reply has no text, turning it on is refused and
the error asks for the text. Stalwart 0.15 otherwise turns the reply off when
only its text changes, and it stops delivering mail when a reply is turned on
before it has any content. Another client can write an HTML body, which counts
as text. A new text removes the HTML body, and the result says so.

### Reading

- **A read is not cut.** An email comes with its whole text. Clients such as Claude
  Code and Pi move a long result into a file, and the model reads on from there. What
  the server had cut before would be missing in that file. `max_body_bytes` stays for
  clients that cannot do this.
- **The HTML of an email comes on request.** It would push an ordinary email over the
  length at which clients move a result into a file. An agent asks for it when the
  formatting or the links matter.
- **A result that a client would not take is refused.** Claude Code takes an HTTP
  response of at most 16 MiB, and a result is in it twice, as an object and as text.
  A larger one is `RESULT_TOO_LARGE` with its size, for every tool that reads.
- **A body that Stalwart could not read is marked, not guessed.** Old mail can name its
  charset only inside the HTML, where Stalwart does not look. A wrong guess would show
  other words without a sign, so `undecoded` says that letters are missing. It also says
  so when only the HTML names another charset than UTF-8, because some bytes of the one
  are letters of the other.

### Reading an attachment

- An attachment comes whole or not at all. One that is larger than the limit of
  the call is refused with its size, so that an agent never takes a part for the
  file.
- The limit is 6,000,000 bytes. Base64 makes 8 million characters of them, and the
  answer holds these twice, so it stays below the 16 MiB that a client takes. A text can
  be longer in the answer than in the file, and is then refused with
  `RESULT_TOO_LARGE`. Memory is no reason for less, since such a call takes about 90 MB.
  `max_bytes` sets a lower limit for a client that cannot move a long result into a
  file. A larger attachment needs a mail client.
- A blob ID is accepted only when the named email lists it as an attachment. The
  tool therefore reads no other blob of the account, such as a whole email or a
  Sieve script.
- A `text/*` attachment comes as text only when all of its bytes are valid in its
  charset. Otherwise it comes as base64, because wrong characters would look like
  the contents of the file.

### Writing HTML and attachments

- An HTML body stands beside a text body, never alone. Some clients show only
  text, and `pim_get_email` returns the text.
- An attachment is a part of an email of the account or a new file in the call. The
  server copies a part inside Stalwart, so its contents never pass through the
  agent. A blob ID is accepted only when the named email lists it as an
  attachment, the same as for reading.
- New files are at most 200,000 bytes together, because the agent writes them out
  in the call. Parts of emails have no limit of this server. Stalwart limits one
  email to 50 MB by default. One call takes at most 20 attachments.
- A copied part keeps what Stalwart lists of it: name, type, charset, disposition,
  content ID, language and location. It gains nothing either: a picture without a
  disposition stays without one. A text becomes an attachment when it was
  inline, because Stalwart changes the line ends of an inline text.
- An attached email becomes a file with the type `application/octet-stream` and a name
  that ends in `.eml`. Stalwart writes a `message/rfc822` part in base64, which that
  type does not allow, so receivers would see an email without headers. The rule covers
  every `message/*` part, copied or new.
- New files are uploaded before the email is stored. When a later step fails, the
  uploads belong to no email, no client lists them, and Stalwart deletes them
  after an hour by default.

### Sending

Stalwart accepts a submission even when it refuses every recipient, so an
accepted submission is not a sent mail.

- The result lists each recipient as queued or refused, with the server's SMTP
  reply for a refusal. Queued is not delivered: another mail server can still
  refuse the message later, and the tool description says so.
- When every recipient is refused, the call is an error and the message is back
  in Drafts. The error names the refused addresses, also those in Bcc: the caller
  owns the draft and can read them there, and without them nobody could correct it.
- When some are refused, the call succeeds and names them.
- A stored draft is sent under the identity that has its From address, whatever the
  case of the letters. When there is none, the call is refused and asks for
  `identity_id`. Another identity would show its address to the mail servers and get
  the bounces, and nobody would have chosen that.
- A draft is sent once. Before `pim_send_draft` submits a draft, it adds the
  keyword `$pim-sending` in the state that it checked. Only the call whose write
  added the mark submits, and the submission removes the mark together with
  `$draft`. `pim_send_email` stores its email with the mark for the same reason.
- A draft that has the mark is refused with `SEND_UNFINISHED`. Another call is
  sending it, or an earlier one began to and its end is not known. The draft stays
  in Drafts, where the person looks for it, and shows `send_unfinished`. The agent
  looks in Sent and asks the person. `pim_update_draft` then makes a new draft
  without the mark.
- The mark goes when Stalwart confirmed that nothing was submitted, and when every
  recipient was refused. When it cannot be removed, the error says so. After an
  unknown outcome it stays, so that repeating the call cannot send the draft
  again.
- Every process of this server honours the mark. Another client, such as a webmail
  client, does not know it and can still send the same draft.
- No header value of a new email has a line break or another control character.
  Stalwart writes most values as they are, and what follows a break would be a header
  of its own, such as a `Bcc` that nobody named. A stored email can hold a break in
  its encoded subject, in a location or in a Message-ID, so the tools replace it where
  they build an email, for every header at once. In the input of a call they refuse it,
  as they do in the name of a file, because the caller can correct it.
- A sent reply marks its original with `$answered` and a forward marks it with
  `$forwarded`, as other mail clients do. This comes last. The result reports the mark
  on its own, and a mark that fails or runs out of time never makes an error of a sent
  email.
- A draft that is sent later finds its original by the Message-ID in its `In-Reply-To`,
  among the emails of its own thread. A forward has only `References` with that one
  Message-ID, so it is told from a reply. Recipients see this standard header, as they
  do in a reply. The draft holds nothing else for this, because a header of our own
  would reach the recipients too. A keyword with the ID of the original would stay
  hidden, but Stalwart keeps room for only 99 different keywords per
  account, and each draft would take one until a restart.
- Stalwart files the message in Sent as part of the submission. Filing it
  afterwards would leave a sent message in Drafts if the server stopped in
  between, and the agent could then send it twice.

### Replies and forwards

- A reply to all goes to `Reply-To`, or else the sender, and to everybody in To, with
  a copy to everybody in Cc. It never adds the people in Bcc, because the others do not
  know of them.
- The identities of the account are left out. When nobody is left, the call is
  refused, because an email to the account itself answers nobody.
- When the original is in Sent, only its To and Cc get the reply. Its `Reply-To` names
  where the others should answer, and that address was no recipient of the original.
  The mailbox decides and not the sender, because a contact form writes to the Inbox
  from the address of the account, and its `Reply-To` is the person who asks.
- An address stands in one field only, compared as Stalwart compares it. The field that
  the caller chose wins, so the caller can move a person from Cc to Bcc.
- A forward quotes the text of the original in its text and the HTML in its HTML, as mail
  clients do. The original is quoted whole or the call fails. The quote never names the
  people in Bcc, and the whole original is not attached, because its headers can name
  them.
- The HTML of the original stays as it is. Only what describes a whole document goes,
  such as the title and the tags around the head and the body. A container of its own
  gets the attributes of the body. Making the HTML of a stranger safe is the task of the
  client that shows an email, since any sender can write such HTML directly.
- A body that Stalwart could not read goes along as a file too, with its stored bytes. The
  new email is in UTF-8, so the quote alone would lose the letters for good. A browser can
  still find the charset in the file.
- Every attachment of the original goes along, with a name or without. A picture that the
  HTML shows by its content ID keeps this ID and its disposition, so it appears in its
  place. Any other picture becomes a plain attachment, because Bulwark hides an inline
  picture that has a content ID, also when no HTML shows it.
- `to` may be left out only for a reply to all. Everywhere else the caller names the
  recipients, so that a call without them fails before it writes.

### Drafts

An email cannot be edited in JMAP. Changing a draft stores a new email and
deletes the old one, and three rules follow.

- A call changes only what it names. The new draft keeps the rest: the sender, the
  recipients, the subject, both bodies, the attachments, the thread headers, the
  mailboxes, the tags and every other keyword except the mark of an unfinished send.
- `edits` changes a few words of a body without the agent writing the body out. An agent
  that wrote the HTML of a webmail client again would lose its formatting, its signature
  or its pictures, and would spend a long answer on it. An edit names the old words, as
  in the tools that edit files, and they have to be there exactly once. Everything
  fits or nothing is changed.
- Without `in`, an edit is about the message and not about its HTML. It holds for the
  text and for the HTML, so the two versions stay the same. It is refused when the words
  stand only in a tag, such as in the address of a link, or inside an entity such as
  `&#39;`, because the reader would see no change or another sign.
- A draft that holds something the tool cannot carry over is refused and stays
  as it is. The tool knows one shape, which Bulwark writes too: one text, at most
  one HTML version of it, and attachments after them. Any other part is refused,
  such as a text that no client marked as attached, because it could be a body.
- A header is refused unless it is known to be safe to lose. Safe are the headers
  that the tool or every client writes, `User-Agent`, and `X-Bulwark-Signature`. The
  last one says whether the old text ends with the signature, which a change of the
  text can make wrong. Without it, Bulwark looks at the text itself. Several headers of
  one name and named groups of addresses are refused, because Stalwart shows only
  the last header and leaves the name of the group out.
- The text may have the parameter `format=flowed`, which Thunderbird writes. The new
  text lacks it, so a text that stays gets each paragraph as one line, and each line
  break of a text in the call stays one. The lines are joined before the edits. An edit
  can leave a space at the end of a line, which would then look like a break that the
  client added. `pim_get_email` and the quote of a forward join them in the same way, so
  that an agent can name the words that it has seen. HTML may have no parameter but its
  charset.
- A body that stays is refused when Stalwart cut it or could not read its encoding or
  its charset, because the new draft would hold the damaged text.
- An attachment keeps its name, type, charset, disposition, content ID, language
  and location. When it has another header or parameter, such as a description or a
  size, the draft is refused, because the tool copies only what is named here.
  Stalwart could write more headers of a part, and each one would need its own copy.
  A name in the encoded form `filename*` (RFC 2231) counts as the name. A draft is
  refused when Stalwart cannot decode a name, or when a part has the name in both
  forms, because Stalwart shows only one of them.
- A draft with HTML needs an answer about the HTML. Clients show the HTML, so a new
  text alone would leave the old message on the screen. A call with
  `text_body` gives `html_body` too, or `null` to remove the HTML. Without either it is
  refused.
- An attached email would become a file with another type and name. A draft that has one
  is therefore refused until the call names the attachments.
- The old draft is deleted only after the new one is stored, in a request of its
  own. New mail between the two requests does not stop the deletion. A change to
  the old draft does, because the new one lacks that change. The error then
  names both. It also names both when Stalwart refuses the deletion and the tool
  cannot read the old draft again, because the refusal proves that nothing was
  deleted.

### Events

- **Any ID from a search works.** Stalwart gives every search result an ID of
  its own, even for an event that does not recur. The server finds the stored
  event behind an ID. A write to one occurrence of a recurring event is refused,
  and the error points at `base_event_id`, which names the series in search
  results.
- **A read shows the rule and the people.** Recurrence rules come from the
  stored event, because Stalwart leaves them out of an occurrence. Participants
  carry their address, and the organizer is named.
- **No write sends mail.** Every event write tells Stalwart not to send
  scheduling messages, and an event with participants is refused. A participants
  field that the server cannot read counts as participants, and so do the
  participants of a single occurrence. JMAP does not show those of an all-day
  series, so before any write to it the server reads its calendar file, and
  refuses when it cannot.
- **A new event or task reaches every client.** Stalwart 0.15 stores an entry that is
  made over JMAP without `VERSION` and `PRODID`, and a CalDAV `calendar-query` then
  returns it empty. JMAP cannot set the two. After it creates an entry, the server
  therefore writes them into the calendar file over CalDAV, provided that nobody
  changed the file in between. When that fails, the entry exists and the result
  says `incomplete_file`. This step can go when the server runs Stalwart 0.16.14
  or later.
- **A change fits the stored event.** Making an event all-day is refused when it
  would not start at midnight and last whole days. Setting the location is
  refused when the event has several, or one with more than a name. Moving a
  series to another time, or changing its rule, is refused when single dates of
  it were cancelled, changed or added, because Stalwart leaves those dates at
  the old time. For an all-day series, the calendar file says so. A series does not
  start from an event that ends in another time zone, because Stalwart then works
  out the wrong end for every later date.
- **An all-day event is a date.** The calendar file says `DTSTART;VALUE=DATE`, because
  other apps show an event with times when it holds midnight instead. A time zone
  does not belong to a date, so the results have none.
- **A date gets a time only on request.** An event that the calendar file stores as a
  date is all-day for the tools, also where Stalwart no longer says so. `all_day`
  false gives it a time, and the tools then remove the mark that would make
  Stalwart drop the hour.
- **Every event has a length.** Stalwart loses a duration of zero and lets the event
  last until the end of its day, so the tools refuse it.
- **A day belongs to the person.** The same date begins at another moment in each time
  zone. Where the person lives is a fact about the account, so the operator sets it in
  `PIM_TIME_ZONE` and an agent need not know it. The tool descriptions name the zone, and
  a call gives another one when the person is elsewhere. A new event is in that zone
  too. A change without `time_zone` leaves the stored zone as it is. Without both, a
  search or a new event is refused. A guess, such as UTC, would leave out the all-day
  events of a morning in Seoul without a sign. The offset in the range is no answer
  either, since an agent can give any range in UTC.
- **The server decides which events are in a range.** Stalwart shows an occurrence
  without a time zone like one in UTC, and it gets the end wrong when the clocks change
  or when a series ends in another zone than it starts in. It therefore only chooses
  the candidates, from a wider range. The server works out the start and the end of
  each one from the stored event and drops those outside. A date that was changed alone
  has the length that Stalwart shows for it.
- **A time zone is one that Stalwart stores.** Stalwart drops a zone that it does
  not know, and the entry then has no zone at all. Events and tasks take a name with
  a region, or UTC, and send the one spelling that Node.js has for it. `Asia/Kolkata`
  becomes `Asia/Calcutta`, which is the same zone. An offset does not say when the
  clocks change, and an abbreviation such as `CST` names several zones, so both are
  refused.
- **A series appears on every date that the caller asked for.** The tools work
  out the dates and write the rule with their number as its `count`, never with an
  `until`, which Stalwart compares in the wrong time zone. A count gives every
  client the same dates. After the write they search for the last date. One date
  that Stalwart cannot expand hides the whole series, so the last date stands for
  all of them. When the search does not find it, the result says so with
  `unconfirmed_dates`.
- **Every series ends.** Stalwart shows at most 3000 dates of a series and loses
  a series that spans more than 136 years. A series without an end therefore gets
  as many dates as fit, at most 3000 and none later than 130 years after the
  start, and the result names the last one. A count or an end beyond that is
  refused.
- **An event happens at a time that exists once.** When the clocks of a time zone
  change, some local times come twice and others never. Stalwart 0.15 stores an
  event without its start when the start is such a time. When the end is one, no
  search by date finds the event. The tools refuse both. The error asks for the
  time in UTC. They also refuse any change that would make Stalwart rewrite an end of
  another client as such a time.
- **The start and the rule fit each other.** The start is on a day that the rule
  names and not after its end. Stalwart otherwise leaves out the start without
  an error. A stored rule moves with a new start only when it has a count and the
  input can express it. Otherwise the call gives a new rule too, because the
  tools do not change a rule on their own.
- **No date of a series touches a clock change.** Stalwart hides the whole series
  when one date ends at a local time that is skipped or happens twice, and shows
  a date that starts then at a wrong time. The tools refuse such a series and name
  the date. They also refuse every change of a stored series whose `until` is such
  a time, because Stalwart would drop that end.
- **A new rule replaces the whole old one.** The result returns the old rule,
  because another client can write parts that the input does not take. The first
  day of the week stays, because it decides which weeks count.
- **Reminders appear on the screen only.** The input is a list of minutes before
  the start. It replaces the reminders of that kind and no other: a sound, a
  fixed time, a reminder counted from the end, or one with a part that the tools
  do not know, such as a repetition, stays, and the result names it. A date that
  was changed alone has reminders of its own, which stay.
- **No reminder sends mail because of a change.** Stalwart sends an email
  reminder of another client as mail, to an address outside the account too when
  the operator allows that. An event with one therefore keeps its times, its rule
  and its reminders. Its text can change, and the mail then goes out at the time
  that its owner chose. Stalwart also mails a reminder on the screen whose text
  contains `@email`, and the tools count it as one by email. The reminders that
  they create have the fixed text `Reminder`.

### Tasks

Stalwart has no JMAP interface for tasks. A task is a calendar entry of type
`Task`, stored beside the events.

- Event tools neither return nor change tasks. An ID of a task is `NOT_FOUND`
  there.
- Tasks have tools of their own, so they are allowed apart from events.
- Stalwart cannot filter or sort by type, due date or progress, so the server
  does both after it reads the entries. It reads 500 in a request, or fewer when
  Stalwart allows fewer, and 5000 at most. The result says when it is not complete.
- **A due is a date or a time.** One input takes both, so a date with a time zone
  cannot be given. Phones show a date without an hour only when the file says so,
  and Stalwart drops the hour of a time that is stored as a date. The tools
  therefore write both forms. A limit on the due and a new due with a time need the
  time zone of the person, as events do, and take it from the same setting.
- **A due of another client is always shown.** It can be a start and a duration. It
  can also be a local time that the clocks skip or repeat, which Stalwart does not
  read. RFC 5545 gives such a time the offset before the change, and the tools do the
  same. Text that is no date is shown as it is and counts as no due. Stalwart drops
  some of these times with any change, and the tools then ask for a new due first.
- **Completing writes what a phone writes:** the progress, 100 percent and the time.
  Opening the task again removes the last two.
- **One sign of progress is enough.** Another client may store only a percentage
  or only the time of completion. The tools then read the progress from it.
- **A start moves with the due when the two are equal,** as phones store them. Any
  other start stays, and a due that contradicts it is refused.
- **A task that repeats keeps its due and its progress.** Both belong to single
  dates, which Stalwart 0.15 does not write alone. Completing the whole series would
  remove the dates to come.
- **The rules for people, occurrences and reminders by email are those of events.**
  A new task gets no reminder. The person sets one in the app that shows the task.

### Calendars and address books

- **Only the account's own.** Every request names the account. A calendar or
  address book that another person shares is not there, so it is neither listed
  nor changed.
- **A rename changes the name alone.** The ID, the CalDAV or CardDAV address and
  the entries stay, so a phone keeps its copy.
- **A calendar has two colours.** Stalwart keeps the colour from JMAP apart from
  the one that a phone sets over CalDAV. The tools read and write the first, and
  their descriptions say so.

### Contacts

A card holds more than the tools take, and other clients write most of it.

- **A change names what it replaces.** Emails, phones, organizations, titles,
  notes and addresses are lists. An update holds changes to a list, never the new
  list: it adds a value, or names the current value that it changes or removes.
  An entry is named by its value, because Stalwart numbers the entries of a card
  from a phone anew on each read. A value that the card holds twice cannot be
  named, and a value that it already holds is not added. Both are refused.
- **What a call does not name stays.** A changed entry keeps its types, its label
  and whatever else it holds. Types that the input has no word for stay too. The
  parts of a name change one by one. A new postal address replaces the whole old
  one, with its map position and time zone, which would point to the old place.
- **The display name is not guessed.** When it is just the parts of the name in
  order, it follows a changed part. Otherwise the caller has to give it.
- **A change leaves no old value behind.** Other clients store some values twice:
  an address with a postal label on a line of its own, a second display name, or
  an entry with translations. A change would reach only one of the two, so it is
  refused. A label belongs to an address by its type, home or work. When the
  types differ, the address can change. When one of the two has no type, the
  change is refused.
- **A birthday is a date with a year.** Stalwart writes a date without a year
  wrongly into the cards that a phone reads. A birthday that the tool cannot
  replace whole is refused: several of them, one in words, one stored as a
  moment, one in another calendar, or the removal of one with a birthplace. A
  lunar date looks like a day of the Gregorian year, so it has a field of its own
  that names the calendar, and every write keeps that calendar. A moment of birth is shown in
  UTC as `born_at`, never as a day, because the day depends on the place. Any
  change of the card makes Stalwart store the moment in UTC, and an offset is
  lost. The server cannot see the offset, so the descriptions say it instead of a
  refusal.
- **Custom labels survive every write.** Stalwart gives the labels that Apple
  clients store to the wrong entries when it writes a card. Each write therefore
  sends them back in the form in which the phone stored them.
- **A move names both address books.** A card can be in several, and it stays in
  the others. A book that already holds a card with the same UID is refused,
  because CardDAV clients take the two for one contact. The server reads every
  card of that book for this check, because the search index misses a card that
  was just stored.
- **A group names its members by UID.** The server adds a contact by its ID and
  finds the UID. It removes a member by its UID, so a member whose contact is
  gone can be removed too. Cards in different address books can have the same UID
  and different emails, so a member lists all of them and none is chosen.

### Search

- Results have a stated order. For mail and contacts, the caller can choose
  another one that Stalwart can sort by. Contacts sort by the date they were
  created or changed, because Stalwart refuses to sort them by name. Events are
  always sorted by start.
- Filters are named inputs that all have to match. There is no input for a raw
  JMAP filter, because a wrong one fails in ways that an agent cannot correct.
  Some combinations also give different results on different search stores.
- A filter that names a mailbox that does not exist is an error. The one that
  leaves out a mailbox would find everything instead, and Stalwart can take the ID
  of something else for a mailbox.
- A filter that gives wrong answers is not offered. Stalwart 0.15 does not count
  a PDF or an image as an attachment in searches, so there is no
  `has_attachment` input until the server runs a version that does. The result
  field of the same name is right.

### Spam

Moving an email into Junk teaches Stalwart that it is spam. Moving it out, to
anywhere but Trash, teaches the opposite. The keywords `$junk` and `$notjunk`
teach the same, and other clients read them to show an email as spam.

- Reporting spam and taking a report back are tools of their own with the effect
  `change`. Each moves the email and sets both keywords in one change, so the
  mailbox and the mark never disagree.
- A report moves the email out of every other mailbox, because Stalwart later
  deletes mail in Junk wherever else it is.
- Taking a report back puts the email into the Inbox. The server does not know
  where it was before. The email leaves only Junk and Trash and stays in its other
  mailboxes, so a wrong call on mail that was never reported loses no filing.
- The tools that move mail leave the keywords as they are. Their descriptions say
  what they teach.
- Stalwart keeps a copy of each email that taught the filter, for 180 days by
  default, also after the email was deleted for good. No JMAP call prevents or
  ends this. The tools that teach say so, and so does the one that deletes for
  good.

## Out of scope

| Left out | Why | Look again when |
| --- | --- | --- |
| Events with participants, and answering invitations | Inviting is sending mail, which must not be a side effect of a calendar change. Saving without telling the people leaves them with an old copy | Someone needs it. It then gets a tool of its own with the effect `send` |
| Changing one occurrence of a recurring event | Stalwart 0.15 refuses it, and the way around it rewrites the overrides of the whole series | The server runs Stalwart 1.x, which supports it |
| Data that other people share, and sharing | The password belongs to one person, and the name of a tool does not say whose data it changes. That needs a setting for the allowed accounts | The account has shared calendars that the agent needs |
| Deleting calendars and address books | It is rare, a wrong one is hard to undo, and the webmail client does it | An agent has to clean up what it created |
| Push and change tracking | A client calls a tool and waits for the answer. The server has nowhere to keep a position | A client needs to react to new mail |
| Server administration, such as spam rules and block lists | It needs administrator rights, which a server for one person's data must not hold | Never in this server |

## How the server knows Stalwart

Stalwart departs from the JMAP documents, and it ignores a property name that it
does not know. A wrong name reads as a missing value. Types cannot find a wrong
belief about the server, so knowledge of Stalwart has one direction:

1. The VM test runs each behaviour that a tool depends on against the real
   server.
1. [docs/upstream.md](docs/upstream.md) records each departure, with the version that has
   it and the version that fixes it.
1. The fake server in the protocol tests answers with shapes that the VM test
   has seen, never with shapes taken from a specification.

Names of event properties are one list, copied from the parser that Stalwart
0.15.5 uses. Requests and answers both use that list.

A type is worth its lines when it makes a known fault impossible to write. The
vacation reply is one: a reply that is on always has its text. Separate types
for each kind of ID are not worth it. JMAP puts IDs into object keys and path
strings, where TypeScript no longer tells them apart.
