# Verification record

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

## 2026-11-12: live read check

With the owner's approval, the owner's account on the production server was
signed in by OAuth device login, which this server used then, and every read
tool was called with no write group
enabled; only outcomes and counts were recorded. All 14 read tools answer.
`pim_get_vacation` failed with `UPSTREAM_CHANGED` on this account, which had
never set a vacation reply (see [upstream.md](upstream.md)); fixed and
re-checked.

## Live server writes

Not run yet. They need the dedicated test accounts described in
[development.md](development.md#live-checks) and the owner's approval.
