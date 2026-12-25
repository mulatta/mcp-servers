import { z } from "zod";
import { SafeError } from "../errors.ts";
import { reported } from "./recipients.ts";
import { expect } from "./schema.ts";

export interface Person {
  name?: string | undefined;
  email: string;
}
type Named = Partial<Record<"to" | "cc" | "bcc", Person[] | undefined>>;

// The short names, such as cc, show only the last of several headers.
const everyHeader = z.array(
  z
    .array(
      z.object({
        name: z.string().nullish(),
        email: z.string().nullable(),
      }),
    )
    .nullable(),
);
const correspondents = z.object({
  "header:From:asAddresses:all": everyHeader,
  "header:Reply-To:asAddresses:all": everyHeader,
  "header:To:asAddresses:all": everyHeader,
  "header:Cc:asAddresses:all": everyHeader,
});
export const correspondentProperties = Object.keys(correspondents.shape);

export function correspondentsOf(email: unknown) {
  const headers = expect(correspondents, email);
  const people = (name: keyof typeof headers): Person[] =>
    headers[name].flatMap((list) =>
      (list ?? []).flatMap(({ name, email }) =>
        email ? [{ name: name ?? undefined, email }] : [],
      ),
    );
  return {
    from: people("header:From:asAddresses:all"),
    replyTo: people("header:Reply-To:asAddresses:all"),
    to: people("header:To:asAddresses:all"),
    cc: people("header:Cc:asAddresses:all"),
  };
}

/** `named` and whom a reply to all of `email` goes to, without the addresses in `own`. */
export function everybody(
  email: unknown,
  isSent: boolean,
  own: string[],
  named: Named,
) {
  const { from, replyTo, to, cc } = correspondentsOf(email);
  const taken = new Set<string>();
  const others = (people: Person[] = []) =>
    people.filter(({ email }) => {
      const address = reported(email);
      return !taken.has(address) && taken.add(address);
    });
  const first = {
    to: others(named.to),
    cc: others(named.cc),
    bcc: others(named.bcc),
  };
  for (const address of own) taken.add(reported(address));
  const senders = isSent ? [] : replyTo.length ? replyTo : from;
  const all = {
    to: [...first.to, ...others([...senders, ...to])],
    cc: [...first.cc, ...others(cc)],
    bcc: first.bcc,
  };
  if (!all.to.length && !all.cc.length && !all.bcc.length)
    throw new SafeError("NOBODY_TO_ANSWER");
  return all;
}
