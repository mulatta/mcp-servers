# Verification record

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
  draft tools included, and as the email that a reply answers. Before the change,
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
