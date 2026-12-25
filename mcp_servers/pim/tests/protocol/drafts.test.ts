import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { captureLogs } from "../fixtures/log.ts";
import {
  Mail,
  mailServer,
  type Answers,
  type Email,
} from "../fixtures/mail.ts";
import type { MethodCall } from "../fixtures/stalwart.ts";
import type { Logger } from "../../src/observability/logger.ts";

let env: Connected;
afterEach(() => env.stop());
const calls = () =>
  env.stalwart.jmapRequests.flatMap((request) => request.calls);
const sentMethods = () => calls().map(([name]) => name);

const original = {
  id: "o1",
  subject: "Lunch?",
  messageId: ["orig@example.test"],
  references: ["root@example.test"],
};
const headers = (...names: string[]) =>
  [
    "From",
    "To",
    "Cc",
    "Bcc",
    "Subject",
    "In-Reply-To",
    "References",
    "Message-ID",
    "Date",
    "MIME-Version",
    "Content-Type",
    "Content-Transfer-Encoding",
    ...names,
  ].map((name) => ({ name, value: " synthetic" }));
const draft = {
  id: "d1",
  headers: headers(),
  mailboxIds: { drafts: true },
  keywords: { $draft: true, $seen: true },
  from: [{ name: "Tester", email: "tester@example.test" }],
  to: [{ name: null, email: "friend@example.test" }],
};
const copiedDraft = {
  ...draft,
  id: "d3",
  cc: [{ name: null, email: "nobody@example.test" }],
  bcc: [{ name: null, email: "dropped@host.invalid" }],
};

const server = (writes: Answers) =>
  mailServer(writes, { state: "m1", emails: [original, draft, copiedDraft] });

const partIds: Record<string, string> = { "text/plain": "1", "text/html": "2" };
const part = (type: string, more: Record<string, unknown> = {}) => ({
  partId: partIds[type] ?? null,
  blobId: type.startsWith("multipart/") ? null : "b1",
  name: null,
  type,
  charset: null,
  disposition: null,
  cid: null,
  language: null,
  location: null,
  headers: [{ name: "Content-Type", value: ` ${type}` }],
  ...more,
});
const file = (type: string, name: string, more: Record<string, unknown> = {}) =>
  part(type, {
    name,
    disposition: "attachment",
    headers: [
      {
        name: "Content-Disposition",
        value: ` attachment; filename="${name}"`,
      },
      { name: "Content-Type", value: ` ${type}` },
      { name: "Content-Transfer-Encoding", value: " base64" },
    ],
    ...more,
  });
const mixed = (...subParts: unknown[]) => ({
  bodyStructure: part("multipart/mixed", { subParts }),
});
const alternative = (...subParts: unknown[]) =>
  part("multipart/alternative", { subParts });
const report = file("application/pdf", "report.pdf");
const picture = file("image/png", "logo; size=3.png", {
  blobId: "b2",
  disposition: "inline",
  cid: "logo@webmail",
  headers: [
    { name: "Content-ID", value: " <logo@webmail>" },
    {
      name: "Content-Disposition",
      value: ' inline;\r\n\tfilename="logo; size=3.png"',
    },
    { name: "Content-Type", value: " image/png" },
    { name: "Content-Transfer-Encoding", value: " base64" },
  ],
});
const webmailDraft: Email = {
  id: "dd",
  mailboxIds: { drafts: true, folder: true },
  keywords: { $draft: true, $flagged: true, "$label:work": true, later: true },
  from: [{ name: "Tester at work", email: "work@example.test" }],
  to: [{ name: null, email: "friend@example.test" }],
  cc: [{ name: "Copied", email: "copied@example.test" }],
  bcc: [{ name: "Hidden", email: "hidden@example.test" }],
  inReplyTo: ["parent@example.test"],
  references: ["root@example.test", "parent@example.test"],
  subject: "Lunch?",
  headers: headers(),
  bodyStructure: part("text/plain"),
  bodyValues: {
    "1": { value: "See you at noon.\n\n-- \nTester", isTruncated: false },
  },
};

describe("draft", () => {
  test("creates a draft in Drafts from the identity, as a reply", async () => {
    env = await connected({ tools: ["pim_create_draft"] });
    env.stalwart.jmap = server({
      "Email/set": () => [{ created: { draft: { id: "d9", threadId: "t9" } } }],
    });
    const result = await env.call("pim_create_draft", {
      to: [{ email: "friend@example.test", name: "Friend" }],
      text_body: "Sure, noon works.",
      reply_to_email_id: "o1",
    });
    expect(result.structured).toEqual({ email_id: "d9" });
    const create = calls().find(([name]) => name === "Email/set")![1]
      .create as Record<string, Record<string, unknown>>;
    expect(create.draft).toEqual({
      mailboxIds: { drafts: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: "Tester", email: "tester@example.test" }],
      to: [{ name: "Friend", email: "friend@example.test" }],
      cc: [],
      bcc: [],
      subject: "Re: Lunch?",
      inReplyTo: ["orig@example.test"],
      references: ["root@example.test", "orig@example.test"],
      textBody: [{ partId: "body", type: "text/plain" }],
      bodyValues: { body: { value: "Sure, noon works." } },
    });
    expect(sentMethods()).not.toContain("EmailSubmission/set");
  });

  test.each([
    ["\r\nBcc: ", " Bcc: "],
    ["\r", " "],
    ["\n", " "],
    ["\r\n\t", " "],
    ["\0", " "],
    ["\u0085", " "],
    ["\u2028", " "],
    ["가\r\n", "가 "],
  ])("a header of the original with %j stays one line", async (given, sent) => {
    env = await connected({ tools: ["pim_create_draft"] });
    const mail = new Mail({
      ...original,
      subject: `Re: a${given}b`,
      messageId: [`a${given}b`],
      references: [`c${given}d`],
    });
    env.stalwart.jmap = mail.handle;
    await env.call("pim_create_draft", {
      to: [{ email: "friend@example.test" }],
      text_body: `a${given}b`,
      reply_to_email_id: "o1",
    });
    expect(mail.emails[1]).toMatchObject({
      subject: `Re: a${sent}b`,
      inReplyTo: [`a${sent}b`],
      references: [`c${sent}d`, `a${sent}b`],
      bodyValues: { body: { value: `a${given}b` } },
    });
  });

  test("an unknown identity is refused", async () => {
    env = await connected({ tools: ["pim_create_draft"] });
    env.stalwart.jmap = server({});
    const unknown = await env.call("pim_create_draft", {
      to: [{ email: "a@example.test" }],
      subject: "Hi",
      text_body: "x",
      identity_id: "nope",
    });
    expect(unknown.error?.code).toBe("NOT_FOUND");
    expect(sentMethods()).not.toContain("Email/set");
  });

  test("only drafts in Drafts may be changed or deleted", async () => {
    env = await connected({ tools: ["pim_delete_draft", "pim_update_draft"] });
    env.stalwart.jmap = server({ "Email/set": () => [{ destroyed: ["d1"] }] });
    expect(
      (await env.call("pim_delete_draft", { email_id: "o1" })).error?.code,
    ).toBe("NOT_A_DRAFT");
    expect(
      (
        await env.call("pim_update_draft", {
          email_id: "o1",
          to: [{ email: "a@example.test" }],
          subject: "x",
          text_body: "y",
        })
      ).error?.code,
    ).toBe("NOT_A_DRAFT");
    expect(sentMethods()).not.toContain("Email/set");
    expect(
      (await env.call("pim_delete_draft", { email_id: "d1" })).structured,
    ).toEqual({ deleted: "d1" });
  });
});

describe("deleting a draft", () => {
  const start = async () => {
    const mail = new Mail(webmailDraft);
    env = await connected({ tools: ["pim_delete_draft"] });
    env.stalwart.jmap = mail.handle;
    return mail;
  };
  const remove = () => env.call("pim_delete_draft", { email_id: "dd" });

  test("deletes it although new mail arrives", async () => {
    const mail = await start();
    let arrived = 0;
    mail.interfere = () => {
      if (arrived++ === 0) mail.arrive();
    };
    expect((await remove()).structured).toEqual({ deleted: "dd" });
    expect(mail.ids).not.toContain("dd");
  });

  test("keeps a draft that was sent after the check", async () => {
    const mail = await start();
    let changes = 0;
    mail.interfere = () => {
      if (changes++ === 0)
        mail.change("dd", { keywords: {}, mailboxIds: { sent: true } });
    };
    expect((await remove()).error?.code).toBe("NOT_A_DRAFT");
    expect(mail.ids).toEqual(["dd"]);
  });

  test("changes nothing when the mail changes again and again", async () => {
    const mail = await start();
    mail.interfere = () => mail.arrive();
    expect((await remove()).error?.code).toBe("STATE_CHANGED");
    expect(mail.ids).toContain("dd");
  });
});

describe("changing a draft", () => {
  const change = {
    email_id: "dd",
    to: [{ email: "a@example.test" }],
    subject: "Re: Lunch?",
    text_body: "v2",
  };
  const start = async (mail: Mail, timeoutMs?: number) => {
    env = await connected({
      tools: ["pim_update_draft"],
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    env.stalwart.jmap = mail.handle;
  };
  const update = (more: Record<string, unknown> = {}) =>
    env.call("pim_update_draft", { ...change, ...more });

  test("keeps what the caller does not name", async () => {
    const mail = new Mail(webmailDraft);
    await start(mail);
    const { structured } = await update();
    expect(structured).toEqual({
      email_id: expect.any(String),
      replaced: "dd",
    });
    expect(mail.ids).toEqual([structured?.email_id]);
    const { id, headers, bodyStructure, bodyValues, ...kept } = webmailDraft;
    expect(mail.email(structured?.email_id)).toMatchObject({
      ...kept,
      to: [{ name: null, email: "a@example.test" }],
      subject: "Re: Lunch?",
      bodyValues: { body: { value: "v2" } },
    });
  });

  test("writes no control character of the old headers again", async () => {
    const people = [{ name: "a\rb", email: "a\r\nb@example.test" }];
    const files = [
      {
        ...file("application/pdf", "a\nb.pdf"),
        type: "application/pdf\rx",
        cid: "a\r\nb",
        language: ["en\r\nb"],
        location: "a\r\nb",
        charset: "a\nb",
        disposition: "attachment\rx",
      },
    ];
    const mail = new Mail({
      ...webmailDraft,
      ...mixed(part("text/plain"), ...files),
      attachments: files,
      from: people,
      to: people,
      cc: people,
      bcc: people,
      subject: "a\r\nb",
      inReplyTo: ["a\r\nb"],
      references: ["a\r\nb"],
    });
    await start(mail);
    const { structured } = await env.call("pim_update_draft", {
      email_id: "dd",
      text_body: "v2",
    });
    const { bodyValues, ...written } = mail.email(structured?.email_id);
    expect(JSON.stringify(written)).not.toMatch(/\\[rn]/);
    expect(written).toMatchObject({
      from: [{ name: "a b", email: "a b@example.test" }],
      bcc: [{ name: "a b", email: "a b@example.test" }],
      subject: "a b",
      attachments: [{ name: "a b.pdf", location: "a b", language: ["en b"] }],
    });
  });

  test("takes the sender, the copies and the thread that the caller names", async () => {
    const mail = new Mail(webmailDraft, original);
    await start(mail);
    const { structured } = await update({
      cc: [],
      bcc: [{ email: "b@example.test" }],
      identity_id: "i1",
      reply_to_email_id: "o1",
    });
    expect(mail.email(structured?.email_id)).toMatchObject({
      from: [{ name: "Tester", email: "tester@example.test" }],
      cc: [],
      bcc: [{ name: null, email: "b@example.test" }],
      inReplyTo: ["orig@example.test"],
      references: ["root@example.test", "orig@example.test"],
    });
  });

  describe("with HTML and attachments", () => {
    const text = "R&D meets at noon.\n\n-- \nTester";
    const html =
      '<p style="color: red">R&amp;D <b>meets</b> at noon.</p><p><img src="cid:logo@webmail" alt="noon logo"></p><p>Tester</p>';
    const bulwarkDraft = {
      ...webmailDraft,
      ...mixed(
        alternative(part("text/plain"), part("text/html")),
        report,
        picture,
      ),
      attachments: [
        { ...report, size: 9 },
        { ...picture, size: 3 },
      ],
      bodyValues: {
        "1": { value: text, isTruncated: false, isEncodingProblem: false },
        "2": { value: html, isTruncated: false, isEncodingProblem: false },
      },
    };
    const kept = [
      {
        blobId: "b1",
        name: "report.pdf",
        type: "application/pdf",
        charset: null,
        disposition: "attachment",
        cid: null,
        language: null,
        location: null,
      },
      {
        blobId: "b2",
        name: "logo; size=3.png",
        type: "image/png",
        charset: null,
        disposition: "inline",
        cid: "logo@webmail",
        language: null,
        location: null,
      },
    ];
    const updated = async (email: Email, more: Record<string, unknown>) => {
      const mail = new Mail(email);
      await start(mail);
      const { structured } = await update(more);
      expect(mail.ids).toEqual([structured?.email_id]);
      return mail.email(structured?.email_id);
    };

    test("keeps the attachments and writes the new HTML", async () => {
      expect(
        await updated(bulwarkDraft, { html_body: "<p>v2</p>" }),
      ).toMatchObject({
        textBody: [{ partId: "body", type: "text/plain" }],
        htmlBody: [{ partId: "html", type: "text/html" }],
        bodyValues: { body: { value: "v2" }, html: { value: "<p>v2</p>" } },
        attachments: kept,
      });
    });

    test("asks for the HTML, because the old one shows the old text", async () => {
      const mail = new Mail(bulwarkDraft);
      await start(mail);
      const { error } = await update();
      expect(error?.code).toBe("HTML_BODY_REQUIRED");
      expect(error?.message).toContain("null");
      expect(mail.ids).toEqual(["dd"]);
    });

    test.each([
      ["Content-Disposition", " attachment; filename*=UTF-8''%EA%B2%AC.pdf"],
      [
        "Content-Disposition",
        " attachment;\r\n filename*0*=UTF-8''%EA%B2%AC;\r\n filename*1=.pdf",
      ],
      ["Content-Type", " application/pdf; name*=UTF-8''%EA%B2%AC.pdf"],
    ])("keeps a file with the name in %s:%s", async (name, value) => {
      const named = {
        ...report,
        name: "견.pdf",
        disposition: name === "Content-Type" ? null : "attachment",
        headers: [{ name, value }],
      };
      const { attachments } = await updated(
        { ...webmailDraft, ...mixed(part("text/plain"), named) },
        {},
      );
      expect(attachments).toMatchObject([{ blobId: "b1", name: "견.pdf" }]);
    });

    const edited = async (...edits: Record<string, unknown>[]) => {
      const mail = new Mail(bulwarkDraft);
      await start(mail);
      const { structured, error } = await env.call("pim_update_draft", {
        email_id: "dd",
        edits,
      });
      if (error) expect(mail.ids).toEqual(["dd"]);
      const { bodyValues } = mail.email(structured?.email_id ?? "dd") as any;
      return {
        error,
        text: bodyValues.body?.value,
        html: bodyValues.html?.value,
      };
    };

    test.each([
      [{ subject: "Dinner?" }, { subject: "Dinner?" }],
      [
        { to: [{ email: "a@example.test" }] },
        { to: [{ name: null, email: "a@example.test" }] },
      ],
      [
        { identity_id: "i1" },
        { from: [{ name: "Tester", email: "tester@example.test" }] },
      ],
    ])("changes only %j", async (change, changed) => {
      const mail = new Mail(bulwarkDraft);
      await start(mail);
      const { structured } = await env.call("pim_update_draft", {
        email_id: "dd",
        ...change,
      });
      const { from, to, cc, bcc, subject } = webmailDraft;
      expect(mail.email(structured?.email_id)).toMatchObject({
        from,
        to,
        cc,
        bcc,
        subject,
        bodyValues: { body: { value: text }, html: { value: html } },
        attachments: kept,
        ...changed,
      });
    });

    test("keeps the subject when the draft becomes a reply", async () => {
      const mail = new Mail(bulwarkDraft, { ...original, subject: "Other" });
      await start(mail);
      const { structured } = await env.call("pim_update_draft", {
        email_id: "dd",
        reply_to_email_id: "o1",
      });
      expect(mail.email(structured?.email_id)).toMatchObject({
        subject: "Lunch?",
        inReplyTo: ["orig@example.test"],
      });
    });

    test("keeps the text beside a new HTML, and without the old one", async () => {
      const change = async (html_body: string | null) => {
        const mail = new Mail(bulwarkDraft);
        await start(mail);
        const { structured } = await env.call("pim_update_draft", {
          email_id: "dd",
          html_body,
        });
        return mail.email(structured?.email_id).bodyValues;
      };
      expect(await change("<p>v2</p>")).toEqual({
        body: { value: text },
        html: { value: "<p>v2</p>" },
      });
      expect(await change(null)).toEqual({ body: { value: text } });
    });

    test("an edit changes the text and the HTML alike", async () => {
      expect(await edited({ old: "R&D", new: "<Sales>\n& R&D" })).toMatchObject(
        {
          text: text.replace("R&D", "<Sales>\n& R&D"),
          html: html.replace("R&amp;D", "&lt;Sales&gt;<br>&amp; R&amp;D"),
        },
      );
    });

    test("edits run in order, each in the body that it names", async () => {
      expect(
        await edited(
          { old: "meets", new: "eats", in: "text" },
          { old: "<b>meets</b>", new: "<i>eats</i>", in: "html" },
          { old: "eats", new: "" },
        ),
      ).toMatchObject({
        text: text.replace("meets", ""),
        html: html.replace("<b>meets</b>", "<i></i>"),
      });
    });

    test.each([
      ["is nowhere", { old: "dinner", new: "x" }, "text", 0],
      ["is there twice", { old: "e", new: "x" }, "text", 5],
      ["is there three times", { old: "\n", new: "x" }, "text", 3],
      ["is split by formatting", { old: "We meets", new: "x" }, "html", 0],
      ["is raw HTML without in", { old: "<b>", new: "x" }, "text", 0],
      ["is twice in the HTML", { old: "noon", new: "x" }, "html", 2],
      ["is in the HTML named", { old: "</p>", new: "", in: "html" }, "html", 3],
    ])("refuses an edit whose old %s", async (_why, wrong, body, found) => {
      const { error } = await edited({ old: "R&D", new: "We" }, wrong);
      expect(error).toMatchObject({ code: "EDIT_REFUSED" });
      expect(error?.details).toEqual({ edit: 1, body, found });
      expect(JSON.stringify(error)).not.toContain("noon");
    });

    test.each([
      ["1000", "00", 2],
      ["aaaaa", "aa", 4],
      ["ababcababab", "abab", 3],
    ])("counts in %s how often %s overlaps", async (value, old, found) => {
      const bodyValues = { "1": { value, isTruncated: false } };
      await start(new Mail({ ...webmailDraft, bodyValues }));
      const { error } = await env.call("pim_update_draft", {
        email_id: "dd",
        edits: [{ old, new: "x" }],
      });
      expect(error?.details).toEqual({ edit: 0, body: "text", found });
    });

    test("does not take an address or a description in the HTML for its text", async () => {
      const mail = new Mail({
        ...bulwarkDraft,
        bodyValues: {
          "1": { value: "See the test plan.", isTruncated: false },
          "2": {
            value:
              '<!-- plan --><p>See <a title="a > b" href="https://example.test/">the tes<b>t pl</b>an</a>.</p>',
            isTruncated: false,
          },
        },
      });
      await start(mail);
      for (const old of ["plan", "test"])
        expect(
          (
            await env.call("pim_update_draft", {
              email_id: "dd",
              edits: [{ old, new: "map" }],
            })
          ).error?.details,
        ).toEqual({ edit: 0, body: "html", found: 0 });
      expect(mail.ids).toEqual(["dd"]);
    });

    test("does not take a part of an entity in the HTML for its text", async () => {
      const value = "<p>Room <b>3</b>9 &amp; it&#39;s ours</p>";
      const mail = new Mail({
        ...bulwarkDraft,
        bodyValues: {
          "1": { value: "Room 39 & it's ours", isTruncated: false },
          "2": { value, isTruncated: false },
        },
      });
      await start(mail);
      const change = (old: string) =>
        env.call("pim_update_draft", {
          email_id: "dd",
          edits: [{ old, new: "+" }],
        });
      expect((await change("39")).error?.details).toEqual({
        edit: 0,
        body: "html",
        found: 0,
      });
      expect(mail.ids).toEqual(["dd"]);
      expect((await change("&")).isError).toBe(false);
      expect(mail.emails[0]!.bodyValues).toMatchObject({
        html: { value: value.replace("&amp;", "+") },
      });
    });

    test("an edit of the HTML of a draft without HTML is refused", async () => {
      await start(new Mail(webmailDraft));
      const { error } = await env.call("pim_update_draft", {
        email_id: "dd",
        edits: [{ old: "noon", new: "one", in: "html" }],
      });
      expect(error?.details).toEqual({ edit: 0, body: "html", found: 0 });
    });

    test.each([
      ["cut", { value: "See", isTruncated: true }],
      [
        "badly encoded",
        { value: "See", isTruncated: false, isEncodingProblem: true },
      ],
      ["in an unknown charset", { value: "S\uFFFDe", isTruncated: false }],
    ])("does not keep a body that is %s", async (_what, value) => {
      for (const partId of ["1", "2"]) {
        const bodyValues = { ...bulwarkDraft.bodyValues, [partId]: value };
        const mail = new Mail({ ...bulwarkDraft, bodyValues });
        await start(mail);
        const change = (more: Record<string, unknown>) =>
          env.call("pim_update_draft", { email_id: "dd", ...more });
        const { error } = await change({ subject: "x" });
        expect(error?.code).toBe("DRAFT_CONTENT_REFUSED");
        expect(mail.ids).toEqual(["dd"]);
        const { isError } = await change({
          text_body: "v2",
          html_body: "<p>v2</p>",
        });
        expect(isError).toBe(false);
        await env.stop();
      }
      await start(new Mail(webmailDraft));
    });

    test("removes the HTML when it is null", async () => {
      const email = await updated(bulwarkDraft, { html_body: null });
      expect(email.htmlBody).toBeUndefined();
      expect(email.bodyValues).toEqual({ body: { value: "v2" } });
      expect(email.attachments).toEqual(kept);
    });

    test("keeps the attachments of a draft without HTML", async () => {
      const email = { ...webmailDraft, ...mixed(part("text/plain"), report) };
      expect((await updated(email, {})).attachments).toEqual([kept[0]]);
    });

    test("keeps a picture that names no disposition as it is", async () => {
      const logo = part("image/png", {
        name: "logo.png",
        headers: [{ name: "Content-Type", value: " image/png; name=logo.png" }],
      });
      const email = { ...webmailDraft, ...mixed(part("text/plain"), logo) };
      expect((await updated(email, {})).attachments).toMatchObject([
        { blobId: "b1", name: "logo.png", disposition: null },
      ]);
    });

    test("adds HTML to a draft without it", async () => {
      expect(
        await updated(webmailDraft, { html_body: "<p>v2</p>" }),
      ).toMatchObject({ bodyValues: { html: { value: "<p>v2</p>" } } });
    });

    test("takes the attachments that the caller names", async () => {
      const { attachments } = await updated(bulwarkDraft, {
        html_body: "<p>v2</p>",
        attachments: [
          { email_id: "dd", blob_id: "b2" },
          { name: "a.txt", type: "text/plain", text: "a" },
        ],
      });
      expect(attachments).toMatchObject([kept[1], { name: "a.txt" }]);
    });

    test("asks for the attachments when one is an email", async () => {
      const inner = file("message/rfc822", "inner.eml", { blobId: "b3" });
      const email = {
        ...webmailDraft,
        ...mixed(part("text/plain"), report, inner),
        attachments: [
          { ...report, size: 9 },
          { ...inner, size: 5 },
        ],
      };
      const mail = new Mail(email);
      await start(mail);
      expect((await update()).error?.code).toBe("ATTACHMENTS_REQUIRED");
      expect(mail.ids).toEqual(["dd"]);
      const { structured } = await update({
        attachments: [{ email_id: "dd", blob_id: "b3" }],
      });
      expect(mail.email(structured?.email_id).attachments).toMatchObject([
        { blobId: "b3", name: "inner.eml", type: "application/octet-stream" },
      ]);
    });

    test("removes every attachment for an empty list", async () => {
      const { attachments } = await updated(bulwarkDraft, {
        html_body: "<p>v2</p>",
        attachments: [],
      });
      expect(attachments).toBeUndefined();
    });
  });

  const text = part("text/plain");
  const withHeader = (
    type: string,
    name: string,
    value: string,
    more: Record<string, unknown> = {},
  ) => {
    const old = more.disposition ? file(type, "a") : part(type);
    return {
      ...old,
      ...more,
      headers: [
        ...old.headers.filter((header) => header.name !== name),
        { name, value },
      ],
    };
  };
  const attachment = { name: "a", disposition: "attachment" };
  test.each([
    ["an attached text without a name", mixed(text, part("text/plain"))],
    [
      "an inline text file",
      mixed(text, file("text/csv", "a.csv", { disposition: "inline" })),
    ],
    [
      "an attached group of parts",
      mixed(text, file("multipart/mixed", "a", { subParts: [text] })),
    ],
    [
      "a named text part",
      { bodyStructure: part("text/plain", { name: "notes.txt" }) },
    ],
    [
      "an attached text before the text",
      mixed(file("text/plain", "a.txt"), text),
    ],
    ["only HTML", { bodyStructure: part("text/html") }],
    ["only an attachment", mixed(report)],
    [
      "HTML before the text",
      { bodyStructure: alternative(part("text/html"), text) },
    ],
    [
      "a third version of the text",
      {
        bodyStructure: alternative(
          text,
          part("text/html"),
          part("text/calendar"),
        ),
      },
    ],
    [
      "a picture inside the HTML",
      {
        bodyStructure: alternative(
          text,
          part("multipart/related", {
            subParts: [part("text/html"), picture],
          }),
        ),
      },
    ],
    [
      "a signature",
      { bodyStructure: part("multipart/signed", { subParts: [text] }) },
    ],
    [
      "a note on its text",
      mixed(withHeader("text/plain", "Content-Description", " a note")),
    ],
    [
      "HTML with more than a charset",
      mixed(
        alternative(
          text,
          withHeader("text/html", "Content-Type", " text/html; version=5"),
        ),
      ),
    ],
    [
      "a note on the group of its texts",
      mixed({
        ...alternative(text, part("text/html")),
        headers: [{ name: "Content-Description", value: " a note" }],
      }),
    ],
    [
      "a note on an attachment",
      mixed(
        text,
        withHeader(
          "application/pdf",
          "Content-Description",
          " a note",
          attachment,
        ),
      ),
    ],
    [
      "a disposition with more than a file name",
      mixed(
        text,
        withHeader(
          "application/pdf",
          "Content-Disposition",
          ' attachment; filename="a"; size=3',
          attachment,
        ),
      ),
    ],
    [
      "a type with more than a charset",
      mixed(
        text,
        withHeader(
          "text/calendar",
          "Content-Type",
          " text/calendar; charset=utf-8; METHOD=REQUEST",
          attachment,
        ),
      ),
    ],
    [
      "an attachment with two dispositions",
      mixed(text, {
        ...report,
        headers: [...report.headers, report.headers[0]],
      }),
    ],
    [
      "a file name in another charset",
      mixed(
        text,
        withHeader(
          "application/pdf",
          "Content-Disposition",
          ' attachment; filename="\uFFFD\uFFFD.pdf"',
          attachment,
        ),
      ),
    ],
    [
      "a file name that Stalwart cannot decode",
      mixed(text, {
        ...report,
        name: "\uFFFD\uFFFD.pdf",
        headers: [
          {
            name: "Content-Disposition",
            value: " attachment; filename*=x-none''%B0%DF.pdf",
          },
        ],
      }),
    ],
    [
      "a file with two names",
      mixed(text, {
        ...report,
        headers: [
          {
            name: "Content-Disposition",
            value: " attachment; filename=a.pdf; filename*=UTF-8''b.pdf",
          },
        ],
      }),
    ],
    ["two Cc headers", { headers: headers("Cc") }],
    ["a disposition", { headers: headers("Content-Disposition") }],
    ...["From", "Cc", "Bcc"].map((name): [string, Record<string, unknown>] => [
      `a named group in ${name}`,
      { [`header:${name}:asGroupedAddresses`]: [{ name: "Team" }] },
    ]),
    ["a reply address", { headers: headers("Reply-To") }],
    ["a priority", { headers: headers("X-Priority") }],
  ])("refuses a draft with %s", async (_what, content) => {
    const mail = new Mail({ ...webmailDraft, ...content });
    await start(mail);
    for (const more of [
      { html_body: "<p>v2</p>" },
      { html_body: null, attachments: [] },
    ])
      expect((await update(more)).error?.code).toBe("DRAFT_CONTENT_REFUSED");
    expect(mail.ids).toEqual(["dd"]);
  });

  test("replaces a text whose lines may be joined", async () => {
    const mail = new Mail({
      ...webmailDraft,
      bodyStructure: withHeader(
        "text/plain",
        "Content-Type",
        " text/plain; charset=UTF-8; format=flowed; delsp=yes",
      ),
    });
    await start(mail);
    const { structured } = await update();
    expect(mail.ids).toEqual([structured?.email_id]);
  });

  test.each([
    ["", "one two\n> three four\n-- \nme\n>five"],
    ["; delsp=yes", "onetwo\n> threefour\n-- \nme\n>five"],
  ])("keeps the paragraphs of format=flowed%s", async (delsp, value) => {
    const mail = new Mail({
      ...webmailDraft,
      bodyStructure: withHeader(
        "text/plain",
        "Content-Type",
        ` text/plain; charset=UTF-8; format=flowed${delsp}`,
      ),
      bodyValues: {
        "1": {
          value: "one \ntwo\n> three \n> four\n-- \nme\n >five",
          isTruncated: false,
        },
      },
    });
    await start(mail);
    const { structured } = await env.call("pim_update_draft", {
      email_id: "dd",
      subject: "x",
    });
    expect(mail.email(structured?.email_id).bodyValues).toEqual({
      body: { value },
    });
  });

  test.each([
    ["today", "", "Please confirm \nDo not ship yet."],
    ["ship yet", "wait", "Please confirm today\nDo not wait."],
    ["confirm today", "answer ", "Please answer \nDo not ship yet."],
  ])(
    "an edit of %j joins only what the sender split",
    async (old, by, value) => {
      const mail = new Mail({
        ...webmailDraft,
        bodyStructure: withHeader(
          "text/plain",
          "Content-Type",
          " text/plain; charset=UTF-8; format=flowed",
        ),
        bodyValues: {
          "1": {
            value: "Please \nconfirm today\nDo not \nship yet.",
            isTruncated: false,
          },
        },
      });
      await start(mail);
      const { structured } = await env.call("pim_update_draft", {
        email_id: "dd",
        edits: [{ old, new: by }],
      });
      expect(mail.email(structured?.email_id).bodyValues).toEqual({
        body: { value },
      });
    },
  );

  test("asks for to when a named group is in it", async () => {
    const group = { "header:To:asGroupedAddresses": [{ name: "Team" }] };
    const mail = new Mail({ ...webmailDraft, ...group });
    await start(mail);
    const { error } = await env.call("pim_update_draft", {
      email_id: "dd",
      subject: "x",
    });
    expect(error?.code).toBe("DRAFT_CONTENT_REFUSED");
    expect((await update()).isError).toBe(false);
  });

  test("deletes nothing when the new draft is not stored", async () => {
    const mail = new Mail(webmailDraft);
    mail.refuse = (write) =>
      write === "create"
        ? { notCreated: { draft: { type: "overQuota" } } }
        : undefined;
    await start(mail);
    const { error } = await update();
    expect(error?.code).toBe("WRITE_REJECTED");
    expect(error?.details).toBeUndefined();
    expect(sentMethods().filter((name) => name === "Email/set")).toHaveLength(
      1,
    );
    expect(mail.ids).toEqual(["dd"]);
  });

  test("reads once more when another client changed the draft", async () => {
    const mail = new Mail(webmailDraft);
    const keywords = { $draft: true, "$label:urgent": true };
    let changes = 0;
    mail.interfere = () => {
      if (changes++ === 0) mail.change("dd", { keywords });
    };
    await start(mail);
    const { structured } = await update();
    expect(mail.ids).toEqual([structured?.email_id]);
    expect(mail.email(structured?.email_id).keywords).toEqual(keywords);
  });

  test("changes nothing when the mail changes again and again", async () => {
    const mail = new Mail(webmailDraft);
    mail.interfere = () => mail.change("dd", {});
    await start(mail);
    const { error } = await update();
    expect(error?.code).toBe("STATE_CHANGED");
    expect(error?.details).toBeUndefined();
    expect(mail.ids).toEqual(["dd"]);
  });

  test("reports a timeout, not an unknown outcome, when the second read hangs", async () => {
    const mail = new Mail(webmailDraft);
    mail.interfere = () => mail.change("dd", {});
    await start(mail, 500);
    env.stalwart.jmap = (requestCalls) =>
      sentMethods().includes("Email/set") && requestCalls[0]![0] !== "Email/set"
        ? new Promise(() => {})
        : mail.handle(requestCalls);
    const { error } = await update();
    expect(error?.code).toBe("TIMEOUT");
    expect(error?.details).toBeUndefined();
    expect(methods("Email/set")).toHaveLength(1);
    expect(mail.ids).toEqual(["dd"]);
  });

  test("deletes the old draft although new mail arrives", async () => {
    const mail = new Mail(webmailDraft);
    let arrived = 0;
    mail.interfere = (write) => {
      if (write === "destroy" && arrived++ === 0) mail.arrive();
    };
    await start(mail);
    const { structured } = await update();
    expect(structured?.replaced).toBe("dd");
    expect(mail.ids).not.toContain("dd");
  });

  test.each([
    ["tagged", { keywords: { $draft: true, "$label:urgent": true } }],
    ["sent", { keywords: {}, mailboxIds: { sent: true } }],
  ])(
    "keeps an old draft that was %s in the meantime",
    async (_what, changed) => {
      const mail = new Mail(webmailDraft);
      let changes = 0;
      mail.interfere = (write) => {
        if (write === "destroy" && changes++ === 0) mail.change("dd", changed);
      };
      await start(mail);
      const { error } = await update();
      expect(mail.ids).toEqual(["dd", error?.details?.email_id]);
      expect(error).toMatchObject({
        code: "PARTLY_APPLIED",
        details: {
          applied: ["store_draft"],
          stopped_at: "delete_old_draft",
          reason: "STATE_CHANGED",
          old_email_id: "dd",
        },
      });
    },
  );

  test.each([
    ["is refused", "UPSTREAM_UNAVAILABLE"],
    ["hangs", "TIMEOUT"],
  ])(
    "names both drafts when the read after a refused deletion %s",
    async (what, reason) => {
      const mail = new Mail(webmailDraft);
      mail.interfere = (write) => {
        if (write === "destroy") mail.arrive();
      };
      await start(mail, 500);
      env.stalwart.jmap = (requestCalls) =>
        sentMethods().includes("Email/set") &&
        requestCalls[0]![0] !== "Email/set"
          ? what === "hangs"
            ? new Promise(() => {})
            : new Response(null, { status: 503 })
          : mail.handle(requestCalls);
      const { error } = await update();
      expect(error).toMatchObject({
        code: "PARTLY_APPLIED",
        details: {
          applied: ["store_draft"],
          stopped_at: "delete_old_draft",
          reason,
          email_id: expect.stringMatching(/^new/),
          old_email_id: "dd",
        },
      });
      expect(mail.ids).toEqual(
        expect.arrayContaining(["dd", error?.details?.email_id]),
      );
    },
  );

  test("keeps the old draft when the new one is gone", async () => {
    const mail = new Mail(webmailDraft);
    let changes = 0;
    mail.interfere = (write) => {
      if (write === "destroy" && changes++ === 0) {
        mail.emails = mail.emails.filter(({ id }) => id === "dd");
        mail.arrive();
      }
    };
    await start(mail);
    const { error } = await update();
    expect(error?.code).toBe("PARTLY_APPLIED");
    expect(mail.ids).toContain("dd");
  });

  test.each([
    ["in Trash", { trash: true }],
    ["also in Trash", { drafts: true, folder: true, trash: true }],
  ])("keeps the old draft when the new one is %s", async (_, mailboxIds) => {
    const mail = new Mail(webmailDraft);
    let changes = 0;
    mail.interfere = (write) => {
      const made = mail.ids.find((id) => id.startsWith("new"));
      if (write === "destroy" && changes++ === 0)
        mail.change(made!, { mailboxIds });
    };
    await start(mail);
    expect((await update()).error?.code).toBe("PARTLY_APPLIED");
    expect(mail.ids).toContain("dd");
  });

  test("names both drafts when the deletion is never sent", async () => {
    const mail = new Mail(webmailDraft);
    await start(mail, 500);
    env.stalwart.jmap = (requestCalls) => {
      const methodResponses = mail.handle(requestCalls);
      if (requestCalls[0]![0] !== "Email/set") return methodResponses;
      env.stalwart.sessionReady = new Promise(() => {});
      return Response.json({ methodResponses, sessionState: "s2" });
    };
    const { error } = await update();
    expect(error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: {
        applied: ["store_draft"],
        stopped_at: "delete_old_draft",
        reason: "TIMEOUT",
        email_id: expect.stringMatching(/^new/),
        old_email_id: "dd",
      },
    });
    expect(methods("Email/set")).toHaveLength(1);
  });

  test("replaces a draft whose other headers only name the client", async () => {
    const mail = new Mail({
      ...webmailDraft,
      headers: headers("User-Agent", "X-Bulwark-Signature"),
    });
    await start(mail);
    const { structured } = await update();
    expect(mail.ids).toEqual([structured?.email_id]);
  });

  test("names both drafts when the old one is not deleted", async () => {
    const details = {
      applied: ["store_draft"],
      stopped_at: "delete_old_draft",
      email_id: expect.stringMatching(/^new/),
      old_email_id: "dd",
    };
    const mail = new Mail(webmailDraft);
    mail.refuse = (write) =>
      write === "destroy"
        ? { notDestroyed: { dd: { type: "forbidden" } } }
        : undefined;
    await start(mail, 500);
    expect((await update()).error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, reason: "WRITE_REJECTED" },
    });
    mail.refuse = (write) => (write === "destroy" ? {} : undefined);
    expect((await update()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details,
    });
    env.stalwart.jmap = (requestCalls) =>
      requestCalls[0]![1].destroy
        ? new Promise(() => {})
        : mail.handle(requestCalls);
    expect((await update()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details,
    });
  });
});

const queued = {
  delivered: "unknown",
  smtpReply: "250 2.1.5 Queued",
  displayed: "unknown",
};
const noMailbox = {
  delivered: "no",
  smtpReply: "550 5.1.2 Mailbox does not exist.",
  displayed: "unknown",
};
const methods = (name: string) => calls().filter(([method]) => method === name);

describe("writing HTML and attachments", () => {
  const message = {
    to: [{ email: "friend@example.test" }],
    subject: "Report",
    text_body: "See the report.",
  };
  const file = {
    partId: "3",
    blobId: "b1",
    size: 9,
    name: "report.pdf",
    type: "application/pdf",
    charset: null,
    disposition: "attachment",
    cid: null,
    language: null,
    location: null,
    headers: [{ name: "Content-Type", value: " application/pdf" }],
  };
  const start = async (...attachments: Record<string, unknown>[]) => {
    const mail = new Mail({ id: "e1", attachments });
    mail.deliveryStatus = { "friend@example.test": queued };
    env = await connected({ tools: ["pim_create_draft", "pim_send_email"] });
    env.stalwart.jmap = mail.handle;
    return mail;
  };

  test.each(["pim_create_draft", "pim_send_email"])(
    "%s stores the HTML and the files beside the text",
    async (name) => {
      const mail = await start(file);
      const { structured } = await env.call(name, {
        ...message,
        html_body: "<p>See the <b>report</b>.</p>",
        attachments: [{ email_id: "e1", blob_id: "b1" }],
      });
      expect(mail.email(structured?.email_id)).toMatchObject({
        textBody: [{ partId: "body", type: "text/plain" }],
        htmlBody: [{ partId: "html", type: "text/html" }],
        bodyValues: {
          body: { value: "See the report." },
          html: { value: "<p>See the <b>report</b>.</p>" },
        },
        attachments: [
          {
            blobId: "b1",
            name: "report.pdf",
            type: "application/pdf",
            disposition: "attachment",
          },
        ],
      });
    },
  );

  const reused = async (part: Record<string, unknown>) => {
    const mail = await start({ ...file, ...part });
    const { structured } = await env.call("pim_create_draft", {
      ...message,
      attachments: [{ email_id: "e1", blob_id: "b1" }],
    });
    return (mail.email(structured?.email_id).attachments as unknown[])[0];
  };

  test.each([
    [{ email_id: "e1", blob_id: "b1" }, ["Email/query", "Email/get"]],
    [{ name: "a.txt", type: "text/plain", text: "a" }, ["Blob/upload"]],
  ])("asks Stalwart only for what %j needs", async (attachment, methods) => {
    await start(file);
    await env.call("pim_create_draft", {
      ...message,
      attachments: [attachment],
    });
    const [first] = env.stalwart.jmapRequests;
    expect(first!.calls.map(([name]) => name)).toEqual(methods);
  });

  test("takes everything that Stalwart lists of a part of an email", async () => {
    const picture = {
      blobId: "b1",
      name: "logo.png",
      type: "image/png",
      charset: null,
      disposition: "inline",
      cid: "logo@example.test",
      language: ["ko"],
      location: "https://example.test/logo.png",
    };
    expect(await reused(picture)).toEqual(picture);
  });

  // Stalwart reports us-ascii for a text that names no charset.
  test.each([
    ["text/csv", "us-ascii", null],
    ["text/csv; charset=us-ascii", "us-ascii", "us-ascii"],
    ["text/csv;\r\n\tCharset=euc-kr", "euc-kr", "euc-kr"],
    ["text/csv; charset*=us-ascii''us-ascii", "us-ascii", "us-ascii"],
    ["application/xml; charset=us-ascii", "us-ascii", "us-ascii"],
  ])("copies the charset of %j", async (value, charset, copied) => {
    expect(
      await reused({
        type: value.split(";")[0],
        charset,
        headers: [{ name: "content-type", value }],
      }),
    ).toMatchObject({ charset: copied });
  });

  test("gives a part no disposition that it did not have", async () => {
    expect(
      await reused({ type: "image/png", disposition: null, cid: "logo" }),
    ).toMatchObject({ disposition: null, cid: "logo" });
  });

  test("attaches a text whose line ends Stalwart would change inline", async () => {
    expect(
      await reused({ type: "text/csv", disposition: "inline" }),
    ).toMatchObject({ disposition: "attachment" });
  });

  test.each([
    ["Receipt", "Receipt.eml"],
    ["receipt.EML", "receipt.EML"],
    [null, "message.eml"],
  ])(
    "attaches the email %s as a file, because Stalwart would encode it",
    async (name, stored) => {
      expect(await reused({ type: "message/rfc822", name })).toMatchObject({
        type: "application/octet-stream",
        name: stored,
      });
    },
  );

  test("uploads the new files", async () => {
    const mail = await start();
    const { structured } = await env.call("pim_create_draft", {
      ...message,
      attachments: [
        { name: "가격.csv", type: "text/csv", text: "가,1\n" },
        { name: "a.png", type: "image/png", base64: "iVD/" },
        { name: "a", type: "message/rfc822", text: "Subject: a\r\n\r\nb" },
      ],
    });
    const parts = mail.email(structured?.email_id).attachments as {
      blobId: string;
    }[];
    expect(parts).toMatchObject([
      {
        name: "가격.csv",
        type: "text/csv",
        charset: "utf-8",
        disposition: "attachment",
      },
      { name: "a.png", type: "image/png", disposition: "attachment" },
      { name: "a.eml", type: "application/octet-stream" },
    ]);
    expect(parts.map(({ blobId }) => mail.uploads[blobId]!.bytes)).toEqual([
      Buffer.from("가,1\n"),
      Buffer.from([0x89, 0x50, 0xff]),
      Buffer.from("Subject: a\r\n\r\nb"),
    ]);
  });

  test.each([
    ["is no attachment", "e1", "b9", "NOT_AN_ATTACHMENT"],
    ["is in no email", "e9", "b1", "NOT_FOUND"],
  ])(
    "stores nothing when a part %s",
    async (_what, email_id, blob_id, code) => {
      const mail = await start(file);
      const { error } = await env.call("pim_send_email", {
        ...message,
        attachments: [
          { name: "a.txt", type: "text/plain", text: "a" },
          { email_id, blob_id },
        ],
      });
      expect(error?.code).toBe(code);
      expect(mail.ids).toEqual(["e1"]);
    },
  );

  test.each([
    [
      "one text",
      [{ name: "a.txt", type: "text/plain", text: "가".repeat(66_667) }],
    ],
    [
      "two files",
      ["1.bin", "2.bin"].map((name) => ({
        name,
        type: "application/zip",
        base64: Buffer.alloc(100_001).toString("base64"),
      })),
    ],
  ])(
    "refuses %s of more than 200000 bytes in new files",
    async (_what, attachments) => {
      await start();
      const { content } = await env.client.callTool({
        name: "pim_create_draft",
        arguments: { ...message, attachments },
      });
      expect(JSON.stringify(content)).toContain(
        "New files are at most 200000 bytes together",
      );
      expect(sentMethods()).toEqual([]);
    },
  );

  test("stores nothing when Stalwart refuses a new file", async () => {
    const mail = await start();
    mail.replacedAnswers = {
      "Blob/upload": () => [
        { created: {}, notCreated: { file0: { type: "overQuota" } } },
      ],
    };
    const { error } = await env.call("pim_send_email", {
      ...message,
      attachments: [{ name: "a.txt", type: "text/plain", text: "a" }],
    });
    expect(error?.code).toBe("WRITE_REJECTED");
    expect(mail.ids).toEqual(["e1"]);
  });
});

describe("send", () => {
  const hello = {
    to: [{ email: "friend@example.test" }],
    subject: "Hello",
    text_body: "Hi!",
  };
  const start = async (
    options: { timeoutMs?: number; logger?: Logger } = {},
    ...emails: Email[]
  ) => {
    const mail = new Mail(original, draft, copiedDraft, ...emails);
    mail.deliveryStatus = { "friend@example.test": queued };
    env = await connected({
      tools: ["pim_send_draft", "pim_send_email", "pim_update_draft"],
      ...options,
    });
    env.stalwart.jmap = mail.handle;
    return mail;
  };
  const sendDraft = (email_id = "d1") =>
    env.call("pim_send_draft", { email_id });
  const claimed = {
    mailboxIds: { drafts: true },
    keywords: { $draft: true, $seen: true, "$pim-sending": true },
  };
  const unclaimed = {
    mailboxIds: { drafts: true },
    keywords: { $draft: true, $seen: true },
  };
  const inSent = { mailboxIds: { sent: true }, keywords: { $seen: true } };
  const refusingRelease = (write: string, { update }: Record<string, any>) =>
    write === "update" &&
    Object.values(update as Record<string, Record<string, unknown>>).some(
      (patch) =>
        patch["keywords/$pim-sending"] === null &&
        !("mailboxIds/sent" in patch),
    )
      ? { notUpdated: { d1: { type: "overQuota" } } }
      : undefined;

  test.each<[string | null, string | undefined]>([
    ["tester@example.test", "i1"],
    ["work@EXAMPLE.test", "i2"],
    ["alias@example.test", undefined],
    [null, undefined],
  ])(
    "a draft from %s goes out as the identity %s",
    async (address, identityId) => {
      const from = address && [{ name: null, email: address }];
      const mail = await start({}, { ...draft, id: "df", from });
      const list = [
        { id: "i1", name: "Tester", email: "tester@example.test" },
        { id: "i2", name: "Tester at work", email: "Work@example.test" },
      ];
      mail.replacedAnswers["Identity/get"] = () => [{ list }];
      const sentAs = () =>
        (methods("EmailSubmission/set")[0]?.[1] as any)?.create.send.identityId;
      const { error } = await env.call("pim_send_draft", { email_id: "df" });
      expect(error?.code).toBe(identityId ? undefined : "IDENTITY_REQUIRED");
      expect(sentAs()).toBe(identityId);
      if (identityId) return;
      await env.call("pim_send_draft", { email_id: "df", identity_id: "i2" });
      expect(sentAs()).toBe("i2");
    },
  );

  test("sends a draft and moves it to Sent", async () => {
    const mail = await start();
    expect((await sendDraft()).structured).toEqual({
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
    });
    expect(methods("EmailSubmission/set")[0]![1].create).toEqual({
      send: { identityId: "i1", emailId: "d1" },
    });
    expect(mail.submitted).toEqual(["d1"]);
    expect(mail.email("d1")).toEqual({ ...draft, ...inSent });
  });

  test("composes and sends in one request", async () => {
    const mail = await start();
    const { structured } = await env.call("pim_send_email", hello);
    expect(structured).toMatchObject({
      email_id: expect.stringMatching(/^new/),
      submission_id: "s1",
    });
    expect(
      env.stalwart.jmapRequests.at(-1)!.calls.map(([name]) => name),
    ).toEqual(["Email/set", "EmailSubmission/set", "EmailSubmission/get"]);
    expect(mail.submitted).toEqual([structured?.email_id]);
    expect(mail.email(structured?.email_id)).toMatchObject(inSent);
  });

  describe("of one draft by several calls", () => {
    test("submits it once", async () => {
      const mail = await start();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => sendDraft()),
      );
      expect(mail.submitted).toEqual(["d1"]);
      expect(results.filter(({ isError }) => !isError)).toHaveLength(1);
      for (const { error } of results)
        if (error)
          expect(["SEND_UNFINISHED", "NOT_A_DRAFT"]).toContain(error.code);
      expect(mail.email("d1")).toMatchObject(inSent);
    });

    test("is refused while an earlier send is unfinished", async () => {
      const mail = await start({}, { ...draft, ...claimed, id: "de" });
      const { error } = await sendDraft("de");
      expect(error?.code).toBe("SEND_UNFINISHED");
      expect(error?.message).toContain("pim_update_draft");
      expect(mail.submitted).toEqual([]);
      expect(mail.email("de")).toMatchObject(claimed);
    });

    test("does not take the mark of another call for its own", async () => {
      const mail = await start();
      mail.betweenCheckAndWrite = () => mail.change("d1", claimed);
      expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
      expect(mail.submitted).toEqual([]);
      expect(mail.email("d1")).toMatchObject(claimed);
    });

    test("does not send a draft that was sent just before it was marked", async () => {
      const mail = await start();
      let writes = 0;
      mail.betweenCheckAndWrite = () => {
        if (writes++ === 0) mail.change("d1", inSent);
      };
      expect((await sendDraft()).error?.code).toBe("NOT_A_DRAFT");
      expect(mail.submitted).toEqual([]);
      expect(mail.email("d1")).toMatchObject(inSent);
    });

    test("looks again when Stalwart refuses the mark because of another write", async () => {
      const mail = await start();
      let writes = 0;
      mail.refuse = () => {
        if (writes++ > 0) return undefined;
        mail.change("d1", claimed);
        return { notUpdated: { d1: { type: "forbidden" } } };
      };
      expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
      expect(mail.submitted).toEqual([]);
    });

    test("leaves the mark that another call set while the refused email was in Sent", async () => {
      const mail = await start();
      mail.deliveryStatus = { "friend@example.test": noMailbox };
      mail.interfere = () => {
        const { mailboxIds, keywords } = mail.email("d1");
        if ((mailboxIds as Record<string, boolean>).sent)
          mail.change("d1", {
            keywords: { ...(keywords as object), "$pim-sending": true },
          });
      };
      expect((await sendDraft()).error?.code).toBe("RECIPIENTS_REFUSED");
      expect(mail.email("d1")).toMatchObject(claimed);
      expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
    });

    test("sends although new mail arrives", async () => {
      const mail = await start();
      let writes = 0;
      mail.interfere = () => {
        if (writes++ === 0) mail.arrive();
      };
      expect((await sendDraft()).structured?.email_id).toBe("d1");
      expect(mail.submitted).toEqual(["d1"]);
    });

    test("can be sent again as a new draft", async () => {
      const mail = await start(
        {},
        { ...webmailDraft, ...claimed, from: draft.from },
      );
      const { structured } = await env.call("pim_update_draft", {
        email_id: "dd",
        ...hello,
      });
      expect(mail.email(structured?.email_id)).toMatchObject(unclaimed);
      expect(mail.email(structured?.email_id).keywords).toEqual(
        unclaimed.keywords,
      );
      expect((await sendDraft(structured?.email_id)).isError).toBe(false);
    });
  });

  test.each([
    [
      "is cut off",
      () => new Response(null, { status: 503 }),
      "WRITE_OUTCOME_UNKNOWN",
    ],
    ["hangs", () => new Promise<never>(() => {}), "WRITE_OUTCOME_UNKNOWN"],
  ])(
    "does not send again after a submission that %s",
    async (_what, answer, code) => {
      const mail = await start({ timeoutMs: 500 });
      env.stalwart.jmap = (requestCalls) =>
        requestCalls[0]![0] === "EmailSubmission/set"
          ? answer()
          : mail.handle(requestCalls);
      expect((await sendDraft()).error).toMatchObject({
        code,
        details: {
          applied: ["claim_draft"],
          stopped_at: "submit",
          email_id: "d1",
        },
      });
      expect(mail.email("d1")).toMatchObject(claimed);
      expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
      expect(methods("EmailSubmission/set")).toHaveLength(1);
    },
  );

  test("says that nothing was submitted when the mark is unknown", async () => {
    const mail = await start({ timeoutMs: 500 });
    env.stalwart.jmap = (requestCalls) =>
      requestCalls[0]![0] === "Email/set"
        ? new Response(null, { status: 503 })
        : mail.handle(requestCalls);
    expect((await sendDraft()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: { applied: [], stopped_at: "claim_draft", email_id: "d1" },
    });
    expect(sentMethods()).not.toContain("EmailSubmission/set");
  });

  test("frees a draft whose submission was turned away", async () => {
    const mail = await start();
    env.stalwart.jmap = (requestCalls) =>
      requestCalls[0]![0] === "EmailSubmission/set"
        ? new Response(null, { status: 429 })
        : mail.handle(requestCalls);
    const { error } = await sendDraft();
    expect(error?.code).toBe("RATE_LIMITED");
    expect(error?.details).toBeUndefined();
    expect(mail.email("d1")).toEqual(draft);
  });

  test("says that a draft stays marked although nothing was submitted", async () => {
    const mail = await start({ timeoutMs: 500 });
    mail.replacedAnswers = {
      "EmailSubmission/set": () => [
        { notCreated: { send: { type: "forbiddenToSend" } } },
      ],
    };
    const details = {
      applied: ["claim_draft"],
      stopped_at: "release_draft",
      email_id: "d1",
    };
    mail.refuse = refusingRelease;
    expect((await sendDraft()).error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, reason: "WRITE_REJECTED" },
    });
    mail.change("d1", unclaimed);
    env.stalwart.jmap = (requestCalls) =>
      refusingRelease("update", { update: {}, ...requestCalls[0]![1] })
        ? new Promise(() => {})
        : mail.handle(requestCalls);
    expect((await sendDraft()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details,
    });
    expect(mail.email("d1")).toMatchObject(claimed);
  });

  test("names the refused recipients when others are queued", async () => {
    const mail = await start();
    mail.deliveryStatus = {
      "friend@example.test": queued,
      "nobody@example.test": noMailbox,
    };
    const result = await env.call("pim_send_email", {
      ...hello,
      to: [{ email: "Friend@Example.test" }],
      cc: [{ email: "nobody@example.test" }, { email: "friend@example.test" }],
      bcc: [{ email: "dropped@host.invalid" }],
    });
    expect(result.structured?.recipients).toEqual([
      { email: "Friend@Example.test", status: "queued" },
      {
        email: "nobody@example.test",
        status: "refused",
        smtp_reply: "550 5.1.2 Mailbox does not exist.",
      },
      { email: "dropped@host.invalid", status: "refused" },
    ]);
    expect(mail.email(result.structured?.email_id)).toMatchObject(inSent);
  });

  test("names the refused cc and bcc recipients of a stored draft", async () => {
    const mail = await start();
    mail.deliveryStatus = {
      "friend@example.test": queued,
      "nobody@example.test": noMailbox,
    };
    expect((await sendDraft("d3")).structured?.recipients).toEqual([
      { email: "friend@example.test", status: "queued" },
      {
        email: "nobody@example.test",
        status: "refused",
        smtp_reply: "550 5.1.2 Mailbox does not exist.",
      },
      { email: "dropped@host.invalid", status: "refused" },
    ]);
  });

  test("counts a recipient that Stalwart reports in another lower case", async () => {
    const email = "Ο\u2003Σ\uFEFF@example.org";
    const greek = { ...draft, id: "de", to: [{ name: null, email }] };
    const mail = await start({}, greek);
    mail.deliveryStatus = { "οσ\uFEFF@example.org": queued };
    expect((await sendDraft("de")).structured?.recipients).toEqual([
      { email, status: "queued" },
    ]);
  });

  test("does not send a draft with two Bcc headers", async () => {
    const twice = { ...draft, id: "de", headers: headers("Bcc") };
    const mail = await start({}, twice);
    expect((await sendDraft("de")).error?.code).toBe("DRAFT_CONTENT_REFUSED");
    expect(mail.submitted).toEqual([]);
    expect(mail.email("de")).toEqual(twice);
  });

  test.each(["yes", "queued"])(
    "an accepted recipient whose delivery reads %s stays sent",
    async (delivered) => {
      const mail = await start();
      mail.deliveryStatus = { "friend@example.test": { ...queued, delivered } };
      expect((await sendDraft()).structured).toEqual({
        email_id: "d1",
        submission_id: "s1",
        recipients: [{ email: "friend@example.test", status: "queued" }],
      });
      expect(mail.email("d1")).toMatchObject(inSent);
    },
  );

  test("puts the email back in Drafts when every recipient is refused", async () => {
    const { logger, records, flush } = captureLogs();
    const mail = await start({ logger });
    mail.deliveryStatus = { "friend@example.test": noMailbox };
    expect((await sendDraft()).error).toMatchObject({
      code: "RECIPIENTS_REFUSED",
      details: {
        applied: [],
        stopped_at: "submit",
        email_id: "d1",
        recipients: [
          {
            email: "friend@example.test",
            status: "refused",
            smtp_reply: "550 5.1.2 Mailbox does not exist.",
          },
        ],
      },
    });
    expect(mail.email("d1")).toEqual(draft);
    expect(mail.submitted).toEqual(["d1"]);
    await flush();
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "request.end",
        code: "RECIPIENTS_REFUSED",
      }),
    );
    expect(JSON.stringify(records)).not.toMatch(/example\.test|550 5\.|"d1"/);
  });

  test("frees a draft that everyone refused and that was not filed in Sent", async () => {
    const mail = await start();
    mail.deliveryStatus = { "friend@example.test": noMailbox };
    mail.refuse = (_write, { update }) =>
      update?.d1["mailboxIds/sent"] === true
        ? { notUpdated: { d1: { type: "overQuota" } } }
        : undefined;
    expect((await sendDraft()).error?.code).toBe("RECIPIENTS_REFUSED");
    expect(mail.email("d1")).toEqual(draft);
  });

  test("a refused email that stays in Sent is reported with its ID", async () => {
    const mail = await start({ timeoutMs: 500 });
    mail.deliveryStatus = { "friend@example.test": noMailbox };
    const returning = ({ update }: Record<string, any>) =>
      update?.d1["mailboxIds/drafts"] === true;
    const details = {
      applied: ["claim_draft", "submit", "file_in_sent"],
      stopped_at: "return_to_drafts",
      email_id: "d1",
      recipients: [{ email: "friend@example.test", status: "refused" }],
    };
    mail.refuse = (_write, args) =>
      returning(args)
        ? { notUpdated: { d1: { type: "forbidden" } } }
        : undefined;
    expect((await sendDraft()).error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, submission_id: "s1", reason: "WRITE_REJECTED" },
    });
    mail.change("d1", unclaimed);
    env.stalwart.jmap = (requestCalls) =>
      returning(requestCalls[0]![1])
        ? new Promise(() => {})
        : mail.handle(requestCalls);
    expect((await sendDraft()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: { ...details, submission_id: "s2" },
    });
  });

  test("a refused submission leaves the draft and changes nothing else", async () => {
    const mail = await start();
    mail.replacedAnswers = {
      "EmailSubmission/set": () => [
        { notCreated: { send: { type: "forbiddenToSend" } } },
      ],
    };
    const { error } = await sendDraft();
    expect(error?.code).toBe("WRITE_REJECTED");
    expect(error?.details).toBeUndefined();
    expect(mail.email("d1")).toEqual(draft);
    const composed = await env.call("pim_send_email", hello);
    expect(composed.error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: {
        applied: ["store_draft"],
        stopped_at: "submit",
        reason: "WRITE_REJECTED",
        email_id: expect.stringMatching(/^new/),
      },
    });
    expect(
      mail.email(composed.error?.details?.email_id as string).keywords,
    ).toEqual(unclaimed.keywords);
  });

  test("an email whose addresses are all dropped is refused by everyone", async () => {
    const mail = await start();
    mail.replacedAnswers = {
      "EmailSubmission/set": () => [
        { notCreated: { send: { type: "noRecipients" } } },
      ],
    };
    const { error } = await env.call("pim_send_email", hello);
    expect(error).toMatchObject({
      code: "RECIPIENTS_REFUSED",
      details: {
        applied: ["store_draft"],
        email_id: expect.stringMatching(/^new/),
        recipients: [{ email: "friend@example.test", status: "refused" }],
      },
    });
    expect(mail.email(error?.details?.email_id as string).keywords).toEqual(
      unclaimed.keywords,
    );
  });

  test("a draft that is not stored is the reported cause", async () => {
    const mail = await start();
    mail.refuse = () => ({ notCreated: { draft: { type: "tooLarge" } } });
    env.stalwart.jmap = (requestCalls) =>
      requestCalls.flatMap((call): MethodCall[] =>
        call[0] === "EmailSubmission/set"
          ? [["error", { type: "invalidResultReference" }, call[2]]]
          : mail.handle([call]),
      );
    expect((await env.call("pim_send_email", hello)).error?.code).toBe(
      "INVALID_REQUEST",
    );
  });

  test("a lost answer to the submission is unknown and is not repeated", async () => {
    const mail = await start();
    mail.replacedAnswers = { "EmailSubmission/set": () => [{}] };
    expect((await sendDraft()).error?.code).toBe("WRITE_OUTCOME_UNKNOWN");
    const { error } = await env.call("pim_send_email", hello);
    expect(error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: {
        applied: ["store_draft"],
        stopped_at: "submit",
        email_id: expect.stringMatching(/^new/),
      },
    });
    for (const email_id of ["d1", error?.details?.email_id as string])
      expect((await sendDraft(email_id)).error?.code).toBe("SEND_UNFINISHED");
    expect(methods("EmailSubmission/set")).toHaveLength(2);
  });

  test("a submitted email that is not filed in Sent is reported and not sent again", async () => {
    const mail = await start();
    const details = {
      applied: ["claim_draft", "submit"],
      stopped_at: "file_in_sent",
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
    };
    mail.refuse = (_write, { update }) =>
      update?.d1["mailboxIds/sent"]
        ? { notUpdated: { d1: { type: "overQuota" } } }
        : undefined;
    expect((await sendDraft()).error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, reason: "WRITE_REJECTED" },
    });
    expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
    mail.change("d1", unclaimed);
    mail.replacedAnswers = {
      "EmailSubmission/set": () => [{ created: { send: { id: "s1" } } }],
      "EmailSubmission/get": () => [
        {
          list: [{ deliveryStatus: { "friend@example.test": queued } }],
          notFound: [],
        },
      ],
    };
    expect((await sendDraft()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details,
    });
    expect((await sendDraft()).error?.code).toBe("SEND_UNFINISHED");
  });

  test("a submission whose recipients cannot be read is unknown", async () => {
    const mail = await start();
    mail.replacedAnswers = {
      "EmailSubmission/get": () => [{ list: [], notFound: ["s1"] }],
    };
    expect((await sendDraft()).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: {
        applied: ["claim_draft", "submit", "file_in_sent"],
        stopped_at: "check_recipients",
        email_id: "d1",
        submission_id: "s1",
      },
    });
    expect(mail.email("d1")).toMatchObject(inSent);
  });

  test("only drafts are sent", async () => {
    await start();
    expect((await sendDraft("o1")).error?.code).toBe("NOT_A_DRAFT");
    expect(sentMethods()).not.toContain("EmailSubmission/set");
  });
});
