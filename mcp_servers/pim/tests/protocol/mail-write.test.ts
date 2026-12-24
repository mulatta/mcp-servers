import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";
import { Mail } from "../fixtures/mail.ts";

let env: Connected;
afterEach(() => env.stop());
const writes = (index: number) => env.stalwart.jmapRequests[index]!.calls;

const mailboxes = {
  "Mailbox/get": {
    list: [
      { id: "inbox", role: "inbox", name: "Inbox" },
      { id: "trash", role: "trash", name: "Trash" },
      { id: "junk", role: "junk", name: "Junk" },
      { id: "m3", role: null, name: "Bills" },
      { id: "drafts", role: "drafts", name: "Drafts" },
      { id: "sent", role: "sent", name: "Sent" },
    ],
  },
};

describe("flag", () => {
  test("patches only the requested keywords and reports confirmed IDs", async () => {
    env = await connected({ tools: ["pim_set_email_flags"] });
    env.stalwart.jmap = answer({
      "Email/set": { updated: { e1: null, e2: null } },
    });
    const result = await env.call("pim_set_email_flags", {
      email_ids: ["e1", "e2"],
      seen: true,
      flagged: false,
      add_tags: ["work"],
      remove_tags: ["later"],
    });
    expect(result.structured).toEqual({ updated: ["e1", "e2"], failed: [] });
    const [method, args] = writes(0)[0]!;
    expect(method).toBe("Email/set");
    const patch = {
      "keywords/$seen": true,
      "keywords/$flagged": null,
      "keywords/$label:work": true,
      "keywords/$label:later": null,
    };
    expect(args.update).toEqual({ e1: patch, e2: patch });
  });

  test("a slash in a tag is part of its name", async () => {
    env = await connected({ tools: ["pim_set_email_flags"] });
    env.stalwart.jmap = answer({ "Email/set": { updated: { e1: null } } });
    await env.call("pim_set_email_flags", {
      email_ids: ["e1"],
      add_tags: ["work/urgent"],
      remove_tags: ["work/later"],
    });
    expect(writes(0)[0]![1].update).toEqual({
      e1: {
        "keywords/$label:work~1urgent": true,
        "keywords/$label:work~1later": null,
      },
    });
  });

  test("partial failures are listed; total failure is an error", async () => {
    env = await connected({ tools: ["pim_set_email_flags"] });
    env.stalwart.jmap = answer({
      "Email/set": {
        updated: { e1: null },
        notUpdated: { e2: { type: "notFound" } },
      },
    });
    expect(
      (
        await env.call("pim_set_email_flags", {
          email_ids: ["e1", "e2"],
          seen: true,
        })
      ).structured,
    ).toEqual({
      updated: ["e1"],
      failed: [{ id: "e2", code: "NOT_FOUND" }],
    });
    env.stalwart.jmap = answer({
      "Email/set": { notUpdated: { e2: { type: "notFound" } } },
    });
    expect(
      (await env.call("pim_set_email_flags", { email_ids: ["e2"], seen: true }))
        .error?.code,
    ).toBe("NOT_FOUND");
  });

  test("an answer that confirms nothing is an unknown outcome", async () => {
    env = await connected({ tools: ["pim_set_email_flags"] });
    env.stalwart.jmap = answer({ "Email/set": {} });
    expect(
      (await env.call("pim_set_email_flags", { email_ids: ["e1"], seen: true }))
        .error?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
  });

  test("repeated IDs and malformed tags are rejected before sending", async () => {
    env = await connected({ tools: ["pim_set_email_flags"] });
    for (const args of [
      { email_ids: ["e1", "e1"], seen: true },
      { email_ids: ["e1"], add_tags: ["a b"] },
    ]) {
      expect(
        (
          await env.client.callTool({
            name: "pim_set_email_flags",
            arguments: args,
          })
        ).isError,
      ).toBe(true);
    }
    expect(env.stalwart.jmapRequests).toHaveLength(0);
  });

  test("a timeout after sending is an unknown outcome", async () => {
    env = await connected({ tools: ["pim_set_email_flags"], timeoutMs: 50 });
    env.stalwart.jmap = async (calls) => {
      await sleep(200);
      return answer({ "Email/set": { updated: { e1: null } } })(calls);
    };
    expect(
      (await env.call("pim_set_email_flags", { email_ids: ["e1"], seen: true }))
        .error?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
  });
});

describe("organize", () => {
  test("move replaces every mailbox; add and remove touch one", async () => {
    env = await connected({
      tools: [
        "pim_move_emails",
        "pim_add_emails_to_mailbox",
        "pim_remove_emails_from_mailbox",
      ],
    });
    env.stalwart.jmap = answer({
      ...mailboxes,
      "Email/set": { updated: { e1: null } },
    });
    await env.call("pim_move_emails", { email_ids: ["e1"], mailbox_id: "m2" });
    await env.call("pim_add_emails_to_mailbox", {
      email_ids: ["e1"],
      mailbox_id: "m3",
    });
    await env.call("pim_remove_emails_from_mailbox", {
      email_ids: ["e1"],
      mailbox_id: "m3",
    });
    const updates = env.stalwart.jmapRequests
      .flatMap((request) => request.calls)
      .filter(([name]) => name === "Email/set")
      .map(([, args]) => args.update);
    expect(updates).toEqual([
      { e1: { mailboxIds: { m2: true } } },
      { e1: { "mailboxIds/m3": true } },
      { e1: { "mailboxIds/m3": null } },
    ]);
  });

  test.each(["trash", "junk"])(
    "add refuses the %s mailbox and changes nothing",
    async (mailbox_id) => {
      env = await connected({ tools: ["pim_add_emails_to_mailbox"] });
      env.stalwart.jmap = answer({
        ...mailboxes,
        "Email/set": { updated: { e1: null } },
      });
      const { error } = await env.call("pim_add_emails_to_mailbox", {
        email_ids: ["e1"],
        mailbox_id,
      });
      expect(error?.code).toBe("TRASH_REFUSED");
      expect(error?.message).toContain("pim_trash_emails");
      expect(
        env.stalwart.jmapRequests.flatMap((request) =>
          request.calls.map(([name]) => name),
        ),
      ).not.toContain("Email/set");
    },
  );

  test("add asks for the role of the one mailbox it writes to", async () => {
    env = await connected({ tools: ["pim_add_emails_to_mailbox"] });
    env.stalwart.jmap = (calls) =>
      calls.map(([name, args, id]) =>
        name === "Mailbox/get"
          ? [
              name,
              {
                list: args.ids
                  ? [{ id: "trash", role: "trash" }]
                  : [{ id: "inbox", role: "inbox" }],
                notFound: [],
              },
              id,
            ]
          : [name, { updated: { e1: null } }, id],
      );
    const add = async (mailbox_id: string) =>
      (
        await env.call("pim_add_emails_to_mailbox", {
          email_ids: ["e1"],
          mailbox_id,
        })
      ).error?.code;
    expect(await add("trash")).toBe("TRASH_REFUSED");
    expect(await add("atrash")).toBe("NOT_FOUND");
  });

  test("mailboxes are created, renamed and deleted only when empty", async () => {
    env = await connected({
      tools: ["pim_create_mailbox", "pim_update_mailbox", "pim_delete_mailbox"],
    });
    env.stalwart.jmap = answer({
      "Mailbox/set": { created: { new: { id: "m9" } } },
    });
    expect(
      (
        await env.call("pim_create_mailbox", {
          name: "Receipts",
          parent_id: "inbox",
        })
      ).structured,
    ).toEqual({
      mailbox_id: "m9",
      name: "Receipts",
      parent_id: "inbox",
    });
    expect(writes(0)[0]![1].create).toEqual({
      new: { name: "Receipts", parentId: "inbox" },
    });

    env.stalwart.jmap = answer({ "Mailbox/set": { updated: { m9: null } } });
    await env.call("pim_update_mailbox", {
      mailbox_id: "m9",
      name: "Bills",
      parent_id: null,
    });
    expect(writes(1)[0]![1].update).toEqual({
      m9: { name: "Bills", parentId: null },
    });

    env.stalwart.jmap = answer({
      "Mailbox/set": { notDestroyed: { m9: { type: "mailboxHasEmail" } } },
    });
    expect(
      (await env.call("pim_delete_mailbox", { mailbox_id: "m9" })).error?.code,
    ).toBe("MAILBOX_NOT_EMPTY");
    expect(writes(2)[0]![1]).toMatchObject({
      destroy: ["m9"],
      onDestroyRemoveEmails: false,
    });
  });

  test("a create whose answer was lost is an unknown outcome", async () => {
    env = await connected({ tools: ["pim_create_mailbox"] });
    env.stalwart.jmap = () => new Response(null, { status: 502 });
    expect(
      (await env.call("pim_create_mailbox", { name: "X" })).error?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
  });
});

test("a create whose answer cannot be read is an unknown outcome", async () => {
  env = await connected({ tools: ["pim_create_mailbox"] });
  env.stalwart.jmap = answer({ "Mailbox/set": { created: { new: {} } } });
  expect(
    (await env.call("pim_create_mailbox", { name: "X" })).error?.code,
  ).toBe("WRITE_OUTCOME_UNKNOWN");
  expect(writes(0)).toHaveLength(1);
});

describe("delete", () => {
  test("trash moves emails into the trash mailbox", async () => {
    env = await connected({ tools: ["pim_trash_emails"] });
    env.stalwart.jmap = answer({
      ...mailboxes,
      "Email/set": { updated: { e1: null } },
    });
    expect(
      (await env.call("pim_trash_emails", { email_ids: ["e1"] })).structured,
    ).toEqual({
      trashed: ["e1"],
      failed: [],
    });
    expect(writes(1)[0]![1].update).toEqual({
      e1: { mailboxIds: { trash: true } },
    });
  });

  const destroy = (...email_ids: string[]) =>
    env.call("pim_destroy_emails", { email_ids });
  const start = async () => {
    const mail = new Mail(
      { id: "e1", mailboxIds: { trash: true } },
      { id: "e2", mailboxIds: { junk: true } },
      { id: "e3", mailboxIds: { inbox: true, trash: true } },
    );
    env = await connected({ tools: ["pim_destroy_emails"] });
    env.stalwart.jmap = mail.handle;
    return mail;
  };

  test("destroy refuses every email when one is outside Trash and Junk", async () => {
    const mail = await start();
    expect((await destroy("e1", "e3")).error?.code).toBe("NOT_IN_TRASH");
    expect(mail.ids).toEqual(["e1", "e2", "e3"]);
  });

  test("destroy removes emails that are only in Trash or Junk", async () => {
    const mail = await start();
    expect((await destroy("e1", "e2", "gone")).structured).toEqual({
      destroyed: ["e1", "e2"],
      failed: [{ id: "gone", code: "NOT_FOUND" }],
    });
    expect(mail.ids).toEqual(["e3"]);
  });

  test("destroy refuses an ID that Stalwart answers under another spelling", async () => {
    const mail = await start();
    env.stalwart.jmap = (calls) =>
      mail.handle(
        calls.map(([name, args, id]) => [
          name,
          name === "Email/get" ? { ...args, ids: ["e1", "e3"] } : args,
          id,
        ]),
      );
    expect((await destroy("e1", "ae3")).error?.code).toBe("NOT_IN_TRASH");
    expect(mail.ids).toEqual(["e1", "e2", "e3"]);
  });

  test("destroy goes on when new mail arrives after the check", async () => {
    const mail = await start();
    let arrived = 0;
    mail.interfere = () => {
      if (arrived++ === 0) mail.arrive();
    };
    expect((await destroy("e1")).structured?.destroyed).toEqual(["e1"]);
    expect(mail.ids).not.toContain("e1");
  });

  test("destroy keeps an email that was taken out of Trash after the check", async () => {
    const mail = await start();
    let changes = 0;
    mail.interfere = () => {
      if (changes++ === 0) mail.change("e1", { mailboxIds: { inbox: true } });
    };
    expect((await destroy("e1", "e2")).error?.code).toBe("NOT_IN_TRASH");
    expect(mail.ids).toEqual(["e1", "e2", "e3"]);
  });

  test("destroy changes nothing when the mail changes again and again", async () => {
    const mail = await start();
    mail.interfere = () => mail.arrive();
    const { error } = await destroy("e1");
    expect(error?.code).toBe("STATE_CHANGED");
    expect(error?.message).toContain("Call again");
    expect(mail.ids).toContain("e1");
  });
});
