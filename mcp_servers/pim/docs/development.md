# Developing the PIM MCP

## Setup

From the repository root:

```sh
nix develop .#pim
cd mcp_servers/pim
npm ci
npm run check   # typecheck and Prettier
npm test        # protocol suite, no server or account
```

`npm run format` formats TypeScript and JSON in this package; `nix fmt` from the
repository root formats Markdown and Nix. After changing dependencies, commit
the updated `package-lock.json`, which the Nix build reads too. Packaging lives in `nix/pim.nix`, the flakelet module in
`nix/flakelet-pim.nix`.

## Protocol tests

`npm test` runs `tests/protocol` against a fake Stalwart
(`tests/fixtures/stalwart.ts`) that implements Basic authentication, the JMAP
session and the JMAP API. Its answers use shapes that the VM test has seen, so
look at a real answer before you add one. The tests cover
configuration, the JMAP client's error rules (including that a refused
password is not sent again), every tool's requests and answers, the allowed
tools, and the stdio and HTTP processes with their diagnostics. Every value in
them is synthetic.

## VM test

`nix build .#checks.x86_64-linux.vm-flakelet-pim` boots a NixOS VM with a real
Stalwart 0.15 (PostgreSQL storage, accounts in a Kanidm 1.12 LDAP directory with
the entry UUID as account secret), binding through a Kanidm application `mail` so
that only application passwords sign in, and the flakelet artifact with every tool
allowed by name. It:

1. provisions two Kanidm people in the mail group, sets their passwords through
   Kanidm's credential update API, creates the application and Stalwart's LDAP
   bind token, and has each person issue application passwords: `pim` and
   `phone` for the account, `laptop` for the second account;
1. restarts the server with the `pim` password and checks that it signs in;
1. checks that a vacation reply without a text is refused while the account has
   never had one, that mail still arrives, that a new text replaces an HTML body
   that another client wrote, and that Stalwart refuses an old `ifInState`;
1. runs `tests/vm/driver.ts` over HTTP, which exercises every tool except the
   two that report spam: drafts, sending to the second account and to refused
   addresses, replies to one person and to all, forwards, the mark on the
   originals, HTML bodies, flags and tags, attachments, mailboxes, trash and
   destroy, Sieve, vacation, calendar, tasks and contacts, then removes what it
   made. With the `phone` password it also acts as another client: it stores
   calendar entries over CalDAV, which are recurring events, events with
   participants or with reminders and tasks, and reads the calendar files that
   the tools wrote. It asks a calendar for its events with a `calendar-query`
   and finds the content of those that `pim_create_event` made. It does the same
   for tasks, and completes, reopens and moves tasks of a phone. It checks that
   Stalwart loses an event whose start or end is a time that the clocks skip or
   repeat. It searches ranges beside events in UTC, without a time zone and
   across a clock change, and beside a flight, and checks which of them it
   finds. It moves an event with a reminder by email and waits for the mail. It
   stores drafts through JMAP, with another sender, with the HTML and
   attachments that Bulwark writes, and with parts and headers that
   `pim_update_draft` would lose. It sends each of five drafts with 16 calls at
   the same moment, checks that Stalwart holds one submission for each, and
   checks that a draft with an unfinished send is refused. It imports mail in
   English and in Korean and finds the same word in both. It checks which mail a
   common English word finds, and that Stalwart misses the last word of a very
   long email and a word in brackets at the start of a subject. It searches
   imported mail in every order and with every filter. It gives IDs that
   Stalwart takes for an email or a mailbox that they do not name, and checks
   that nothing changes. It sorts contacts by both dates. It stores a contact
   over CardDAV as a phone writes it, with custom labels, several organizations
   and a photo, and checks over CardDAV what a change leaves. Other stored
   contacts have a postal label, phone URIs, a moment of birth, a lunar birthday
   and translations. It moves an email address from the notes to the emails of a
   contact and searches for it. It stores 110 contacts in two address books
   each, and tries to move one before Stalwart has indexed them. It puts an
   event and a contact into a new calendar and a new address book, renames both
   and reads them over CalDAV and CardDAV. As the second account it shares a
   calendar and an address book, and checks that the tools leave them alone. It
   gives the ID of an occurrence to each tool that takes the ID of a calendar,
   an address book, a contact or a script, and checks that nothing changes. It
   also checks that Stalwart 0.15 does not find a PDF by `hasAttachment`,
   ignores `ifInState` for events and contacts, looks for a word in one language
   only, wraps a large `minSize` around, and sorts no contacts without a filter.
   When an upgrade makes one of these checks fail, the server can use the
   feature or drop its workaround;
1. checks that the second account received the mail, with its HTML and
   attachments, and each draft that many calls sent only once;
1. purges the second account and checks that Stalwart deletes mail that is in
   Trash or Junk, also when it is in the Inbox too;
1. reports mail as spam and as not spam, moves mail into and out of Junk, and
   reads in Stalwart's log what each call taught the spam filter. It then trains
   the filter and checks that only the last report of an email counts, and that
   Stalwart skips a report made after a training on the same day. When an upgrade
   makes the last check fail, correct
   [upstream.md](upstream.md#spam-filter) and the README. At the end it deletes the
   mail, starts the purge of stored messages and checks that Stalwart keeps those
   that taught the filter, for 180 days. This step is not part
   of the driver, because a live run would teach the filter of the real server;
1. checks that the journal holds no password, token, address or test subject;
1. restarts Stalwart and checks that the server stays signed in;
1. has the person delete the `pim` password and checks that the next call is
   `AUTH_REQUIRED` while `phone` still signs in;
1. issues a new password, restarts the server and checks that it signs in;
1. waits until the cached sign-in expires, has the person delete that password,
   and checks that it still works until Stalwart restarts. This is a fault of
   Stalwart 0.15.5. When an upgrade makes the step fail, correct
   [upstream.md](upstream.md#authentication) and the revocation steps in
   [README.md](../README.md#signing-in);
1. checks that the Unix password no longer signs in to mail.

Kanidm requires a second factor for people by default; the test lowers the
policy to a password so that it can sign people in without a terminal.

It takes about a minute once Stalwart is built.

## Live checks

The VM test covers the server and its directory. Live checks remain for what a
deployment adds (a proxy, a public URL, data written by other clients);
they change a real account and need the account owner's approval each time.
They use a dedicated test account, never your own, and a second test account
that receives the run's mail; both must be allowed to use mail on the server.

1. As the test account, issue a mail application password for the run and
   write it to a file.
1. Copy `.env.test.example` to `.env.test` and fill in the server, the test
   account's login name, address and password file, the second account's
   address, and your own login name, which every run refuses.
1. `npm run live:test` confirms the password belongs to the test account, serves
   pim-mcp on a loopback port with a throwaway token and every tool, and runs
   the same driver as the VM test, without the steps that send to an address
   nobody has and that sign in as the second account. The run leaves the second
   account with eighteen received messages; everything else it creates it
   deletes. Delete the run's password afterwards.

The driver turns the vacation reply on and off, activates and deletes a Sieve
script of its own, and deactivates Sieve filtering on the way, so run it only on
an account whose filters and auto-reply do not matter. This repository is
public, so record nothing of the server or its accounts in it.
