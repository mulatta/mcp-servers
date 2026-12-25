import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { Mail, type Email } from "../fixtures/mail.ts";

let env: Connected;
afterEach(() => env.stop());

const queued = { delivered: "unknown", smtpReply: "250 2.1.5 Queued" };
const refused = { delivered: "no", smtpReply: "550 5.1.2 No such mailbox." };
const friend = { name: null, email: "friend@example.test" };
const received: Email = {
  id: "r1",
  threadId: "t1",
  subject: "Lunch?",
  messageId: ["r1@example.test"],
  mailboxIds: { inbox: true },
  keywords: { $seen: true },
};
const reply: Email = {
  id: "d1",
  threadId: "t1",
  subject: "Re: Lunch?",
  headers: [],
  mailboxIds: { drafts: true },
  keywords: { $draft: true, $seen: true },
  from: [{ name: "Tester", email: "tester@example.test" }],
  to: [friend],
  inReplyTo: ["r1@example.test"],
  references: ["root@example.test", "r1@example.test"],
};

const start = async (emails: Email[], timeoutMs?: number) => {
  const mail = new Mail(...emails);
  mail.deliveryStatus = { "friend@example.test": queued };
  env = await connected({
    tools: [
      "pim_create_draft",
      "pim_update_draft",
      "pim_send_draft",
      "pim_send_email",
    ],
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  env.stalwart.jmap = mail.handle;
  return mail;
};
const sendDraft = (email_id = "d1") => env.call("pim_send_draft", { email_id });
const answered = { $seen: true, $answered: true };

describe("the original of a sent email", () => {
  test("is marked as answered", async () => {
    const mail = await start([received]);
    const { structured } = await env.call("pim_send_email", {
      to: [{ email: "friend@example.test" }],
      text_body: "Noon.",
      reply_to_email_id: "r1",
    });
    expect(structured).toMatchObject({
      recipients: [{ email: "friend@example.test", status: "queued" }],
      original: { flag: "answered", status: "marked", email_ids: ["r1"] },
    });
    expect(mail.email("r1").keywords).toEqual(answered);
  });

  test("is found in the thread of a draft, in each copy", async () => {
    const copy = { ...received, id: "r2" };
    const other = { ...received, id: "r3", messageId: ["r3@example.test"] };
    const mail = await start([received, copy, other, reply]);
    expect((await sendDraft()).structured?.original).toEqual({
      flag: "answered",
      status: "marked",
      email_ids: ["r1", "r2"],
    });
    expect(mail.email("r1").keywords).toEqual(answered);
    expect(mail.email("r2").keywords).toEqual(answered);
    expect(mail.email("r3").keywords).toEqual({ $seen: true });
  });

  test("names only the copies that were marked", async () => {
    const mail = await start([received, { ...received, id: "r2" }, reply]);
    mail.replacedAnswers = {
      "Email/set": ({ update }) =>
        (update as object | undefined) && "r1" in (update as object)
          ? [
              {
                updated: { r2: null },
                notUpdated: { r1: { type: "forbidden" } },
              },
            ]
          : (undefined as never),
    };
    expect((await sendDraft()).structured?.original).toEqual({
      flag: "answered",
      status: "marked",
      email_ids: ["r2"],
    });
  });

  test.each([
    ["was deleted", [reply]],
    ["is in another thread", [{ ...received, threadId: "t2" }, reply]],
  ])("is reported as not found when it %s", async (_what, emails) => {
    const mail = await start(emails);
    const { isError, structured } = await sendDraft();
    expect(isError).toBe(false);
    expect(structured?.original).toEqual({
      flag: "answered",
      status: "not_found",
    });
    expect(mail.submitted).toEqual(["d1"]);
  });

  test("does not turn a sent email into an error when it is not marked", async () => {
    const mail = await start([received, reply]);
    mail.refuse = (_write, { update }) =>
      update?.r1 ? { notUpdated: { r1: { type: "forbidden" } } } : undefined;
    const { isError, structured } = await sendDraft();
    expect(isError).toBe(false);
    expect(structured).toEqual({
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
      original: {
        flag: "answered",
        status: "failed",
        reason: "WRITE_REJECTED",
      },
    });
    expect(mail.email("d1").mailboxIds).toEqual({ sent: true });
  });

  test.each(["Thread/get", "Email/set"])(
    "does not turn a sent email into an error when %s hangs",
    async (method) => {
      const mail = await start([received, reply], 500);
      env.stalwart.jmap = (requestCalls) =>
        mail.submitted.length && requestCalls.some(([name]) => name === method)
          ? new Promise(() => {})
          : mail.handle(requestCalls);
      const { isError, structured } = await sendDraft();
      expect(isError).toBe(false);
      expect(structured).toMatchObject({
        submission_id: "s1",
        original: { status: "failed", reason: "WRITE_OUTCOME_UNKNOWN" },
      });
    },
  );

  test("stays as it is when nobody gets the email", async () => {
    const mail = await start([received, reply]);
    mail.deliveryStatus = { "friend@example.test": refused };
    expect((await sendDraft()).error?.code).toBe("RECIPIENTS_REFUSED");
    expect(mail.email("r1").keywords).toEqual({ $seen: true });
  });
});

describe("reply_all", () => {
  const person = (email: string, name: string | null = null) => ({
    name,
    email,
  });
  const addressed = (headers: Record<string, unknown[][]>): Email => ({
    ...received,
    ...Object.fromEntries(
      ["From", "Reply-To", "To", "Cc"].map((name) => [
        `header:${name}:asAddresses:all`,
        headers[name] ?? [],
      ]),
    ),
  });
  const team = addressed({
    From: [[person("boss@example.test", "Boss")]],
    To: [[person("Tester@Example.test"), person("a@example.test", "A")]],
    Cc: [[person("b@example.test"), person("A@example.test")]],
  });
  const answer = (email: Email, more: Record<string, unknown> = {}) => {
    const args = {
      text_body: "Yes.",
      reply_to_email_id: "r1",
      reply_all: true,
      ...more,
    };
    return start([email]).then(async (mail) => {
      const { structured, error } = await env.call("pim_create_draft", args);
      const draft = structured && mail.email(structured.email_id);
      const emails = (list: unknown) =>
        (list as { email: string }[]).map(({ email }) => email);
      return {
        code: error?.code,
        ids: mail.ids,
        draft,
        to: draft && emails(draft.to),
        cc: draft && emails(draft.cc),
        bcc: draft && emails(draft.bcc),
      };
    });
  };

  test("answers the sender and everybody else once, without the account", async () => {
    const { draft } = await answer(team);
    expect(draft).toMatchObject({
      to: [person("boss@example.test", "Boss"), person("a@example.test", "A")],
      cc: [person("b@example.test")],
      bcc: [],
      subject: "Re: Lunch?",
      inReplyTo: ["r1@example.test"],
    });
  });

  test("answers Reply-To instead of the sender", async () => {
    const list = {
      ...team,
      ...{
        "header:Reply-To:asAddresses:all": [[person("list@example.test")]],
      },
    };
    expect((await answer(list)).to).toEqual([
      "list@example.test",
      "a@example.test",
    ]);
  });

  test("goes to the same people again after an email of the account", async () => {
    const own = addressed({
      From: [[person("Tester@example.test")]],
      "Reply-To": [[person("support@example.test")]],
      To: [[person("a@example.test")]],
      Cc: [[person("b@example.test")]],
    });
    expect(await answer({ ...own, mailboxIds: { sent: true } })).toMatchObject({
      to: ["a@example.test"],
      cc: ["b@example.test"],
    });
  });

  test("answers Reply-To of a contact form that writes as the account", async () => {
    const form = addressed({
      From: [[person("tester@example.test")]],
      "Reply-To": [[person("customer@example.test")]],
      To: [[person("tester@example.test")]],
      Cc: [[person("staff@example.test")]],
    });
    expect(await answer(form)).toMatchObject({
      to: ["customer@example.test"],
      cc: ["staff@example.test"],
    });
  });

  test("adds the people that the caller names, where the caller puts them", async () => {
    expect(
      await answer(team, {
        to: [{ email: "new@example.test" }],
        cc: [{ email: "A@Example.test" }, { email: "tester@example.test" }],
        bcc: [{ email: "b@example.test" }],
      }),
    ).toMatchObject({
      to: ["new@example.test", "boss@example.test"],
      cc: ["A@Example.test", "tester@example.test"],
      bcc: ["b@example.test"],
    });
  });

  test("reads every header of one name and skips names without an address", async () => {
    const twice = addressed({
      From: [[person("boss@example.test")]],
      Cc: [
        [person("a@example.test")],
        [
          { name: "undisclosed", email: null } as never,
          person("b@example.test"),
        ],
      ],
    });
    expect((await answer(twice)).cc).toEqual([
      "a@example.test",
      "b@example.test",
    ]);
  });

  test("is refused when nobody but the account is left", async () => {
    const note = addressed({
      From: [[person("tester@example.test")]],
      To: [[person("TESTER@example.test")]],
    });
    expect(await answer(note)).toMatchObject({
      code: "NOBODY_TO_ANSWER",
      ids: ["r1"],
    });
    await env.stop();
    expect(
      await answer(note, { to: [{ email: "a@example.test" }] }),
    ).toMatchObject({ to: ["a@example.test"] });
  });

  test("lists everybody that a sent reply goes to", async () => {
    const mail = await start([team]);
    mail.deliveryStatus = {
      "boss@example.test": queued,
      "a@example.test": queued,
      "b@example.test": refused,
    };
    const { structured } = await env.call("pim_send_email", {
      text_body: "Yes.",
      reply_to_email_id: "r1",
      reply_all: true,
    });
    expect(structured).toMatchObject({
      recipients: [
        { email: "boss@example.test", status: "queued" },
        { email: "a@example.test", status: "queued" },
        { email: "b@example.test", status: "refused" },
      ],
      original: { status: "marked" },
    });
  });
});

describe("forward_email_id", () => {
  const part = (type: string, more: Record<string, unknown>) => ({
    blobId: "b1",
    name: null,
    type,
    charset: null,
    disposition: "attachment",
    cid: null,
    language: null,
    location: null,
    headers: [{ name: "Content-Type", value: ` ${type}` }],
    ...more,
  });
  const bodyPart = (
    partId: string,
    type: string,
    more: Record<string, unknown> = {},
  ) =>
    part(type, { partId, blobId: `body${partId}`, disposition: null, ...more });
  const people = (...emails: string[]) => [
    emails.map((email) => ({ name: null, email })),
  ];
  const report: Email = {
    ...received,
    subject: "Report",
    sentAt: "2030-01-02T09:00:00+09:00",
    receivedAt: "2030-01-02T00:00:05Z",
    references: ["root@example.test"],
    bcc: [{ name: null, email: "hidden@example.test" }],
    "header:From:asAddresses:all": [
      [{ name: "Boss", email: "boss@example.test" }],
    ],
    "header:Reply-To:asAddresses:all": [],
    "header:To:asAddresses:all": people(
      "tester@example.test",
      "a@example.test",
    ),
    "header:Cc:asAddresses:all": people("b@example.test"),
    textBody: [bodyPart("1", "text/plain")],
    htmlBody: [bodyPart("1", "text/plain")],
    bodyValues: { "1": { value: "1 < 2 & 3", isTruncated: false } },
    attachments: [],
  };
  const whole = { value: "1", isTruncated: false };
  const cut = { value: "1", isTruncated: true };
  const block = [
    "---------- Forwarded message ----------",
    "From: Boss <boss@example.test>",
    "Date: 2030-01-02 09:00:00+09:00",
    "Subject: Report",
    "To: tester@example.test, a@example.test",
    "Cc: b@example.test",
    "",
    "1 < 2 & 3",
  ].join("\n");
  const message = {
    to: [{ email: "friend@example.test" }],
    text_body: "See below.",
    forward_email_id: "r1",
  };
  const forward = async (email: Email, more: Record<string, unknown> = {}) => {
    const mail = await start([email]);
    const { structured } = await env.call("pim_create_draft", {
      ...message,
      ...more,
    });
    return mail.email(structured?.email_id) as Email & {
      bodyValues: Record<string, { value: string }>;
    };
  };

  test("quotes the original below the text, without its Bcc", async () => {
    const draft = await forward(report);
    expect(draft).toMatchObject({
      to: [friend],
      cc: [],
      subject: "Fwd: Report",
      references: ["r1@example.test"],
      bodyValues: { body: { value: `See below.\n\n${block}` } },
    });
    expect(draft.inReplyTo).toBeUndefined();
    expect(draft.htmlBody).toBeUndefined();
    expect(JSON.stringify(draft)).not.toContain("hidden@example.test");
  });

  test("starts with the original when the text is empty", async () => {
    const { bodyValues } = await forward(report, { text_body: "" });
    expect(bodyValues.body!.value).toBe(block);
  });

  test("puts the text of the original into the HTML as text", async () => {
    const { bodyValues } = await forward(report, { html_body: "<p>See</p>" });
    const { value } = bodyValues.html!;
    expect(value.startsWith("<p>See</p>")).toBe(true);
    expect(value).toContain("From: Boss &lt;boss@example.test&gt;\n");
    expect(value).toContain("1 &lt; 2 &amp; 3");
  });

  test("quotes an original that has only HTML as plain text", async () => {
    const { bodyValues } = await forward({
      ...report,
      textBody: [bodyPart("1", "text/html")],
      bodyValues: {
        "1": { value: "<p>Dear <b>all</b></p>", isTruncated: false },
      },
    });
    expect(bodyValues.body!.value).toMatch(/\n\nDear all$/);
  });

  test.each([
    ["", "/ABC 123\nand more"],
    ["; delsp=yes", "/ABC123\nand more"],
  ])("joins the lines that format=flowed%s splits", async (delsp, end) => {
    const value = ` text/plain; format=flowed${delsp}`;
    const { bodyValues } = await forward({
      ...report,
      textBody: [
        bodyPart("1", "text/plain", {
          headers: [{ name: "Content-Type", value }],
        }),
      ],
      bodyValues: {
        "1": {
          value: "https://example.test/ABC \n123\n and more",
          isTruncated: false,
        },
      },
    });
    expect(bodyValues.body!.value.endsWith(end)).toBe(true);
  });

  const shown = (value: string, more: Record<string, unknown> = {}): Email => ({
    ...report,
    htmlBody: [bodyPart("2", "text/html")],
    bodyValues: {
      ...(report.bodyValues as object),
      "2": { value, isTruncated: false },
    },
    ...more,
  });
  const header = [
    "<div>---------- Forwarded message ----------",
    "From: Boss &lt;boss@example.test&gt;",
    "Date: 2030-01-02 09:00:00+09:00",
    "Subject: Report",
    "To: tester@example.test, a@example.test",
    "Cc: b@example.test</div>",
  ].join("<br>");

  test("quotes the HTML of the original in the HTML, below the text", async () => {
    const page =
      '<style>p > b { color: red }</style><p>Dear <b title="a > b">all</b></p>';
    const draft = await forward(shown(page), {
      text_body: "See <this>\n& that",
    });
    expect(draft.bodyValues.body!.value).toBe(`See <this>\n& that\n\n${block}`);
    expect(draft.htmlBody).toEqual([{ partId: "html", type: "text/html" }]);
    expect(draft.bodyValues.html!.value).toBe(
      `<div>See &lt;this&gt;<br>&amp; that</div><br>${header}<br><div>${page}</div>`,
    );
    expect(draft.attachments).toBeUndefined();
    expect(JSON.stringify(draft)).not.toContain("hidden@example.test");
  });

  test.each([
    [{ html_body: "<p>See</p>" }, "<p>See</p><br>"],
    [{ text_body: "" }, ""],
  ])("with %j starts the HTML with it", async (own, start) => {
    const { bodyValues } = await forward(shown("<p>all</p>"), own);
    expect(bodyValues.html!.value).toBe(
      `${start}${header}<br><div><p>all</p></div>`,
    );
  });

  test.each([
    [
      '<!DOCTYPE html>\n<html lang="ko"><head><meta charset="euc-kr"><title>a <b></title><style>p{}</style></head><body class="x" style="margin: 0"><p>all</p></body></html>\n',
      '<div class="x" style="margin: 0">\n<style>p{}</style><p>all</p>\n</div>',
    ],
    [
      '<BODY bgColor="#000000" text=white><p>all</p>',
      '<div style="background-color: #000000; color: white"><div bgColor="#000000" text=white><p>all</p></div></div>',
    ],
    [
      '<!-- <body> --><header>top</header><a title="<body>">all</a>',
      '<div><!-- <body> --><header>top</header><a title="<body>">all</a></div>',
    ],
  ])("puts %s into a container", async (page, container) => {
    const { bodyValues } = await forward(shown(page));
    const { value } = bodyValues.html!;
    expect(value.split(`${header}<br>`)[1]).toBe(container);
  });

  test("quotes each part of an original that has several", async () => {
    const { bodyValues } = await forward(
      shown("<p>first</p>", {
        htmlBody: [
          bodyPart("2", "text/html"),
          bodyPart("1", "text/plain"),
          bodyPart("2", "text/html"),
        ],
      }),
    );
    const { value } = bodyValues.html!;
    expect(value.match(/<div><p>first<\/p><\/div>/g)).toHaveLength(2);
    expect(value).toContain("1 &lt; 2 &amp; 3</pre>");
  });

  test("keeps the pictures that the HTML shows in their places", async () => {
    const inline = (cid: string, more: Record<string, unknown> = {}) =>
      part("image/png", { disposition: "inline", cid, ...more });
    const { attachments } = await forward(
      shown(
        '<img src="cid:logo@example.test"><td background=CID:a%20b&amp;c><p style="background: url(cid:bare)">',
        {
          attachments: [
            inline("logo@example.test", { name: "logo.png" }),
            inline("a b&c", { disposition: "attachment" }),
            inline("bare", { disposition: null }),
            inline("unused@example.test"),
            part("application/pdf", { name: "report.pdf" }),
          ],
        },
      ),
    );
    expect(attachments).toMatchObject([
      { name: "logo.png", disposition: "inline", cid: "logo@example.test" },
      { disposition: "attachment", cid: "a b&c" },
      { disposition: null, cid: "bare" },
      { disposition: "attachment", cid: null },
      { name: "report.pdf", disposition: "attachment", cid: null },
    ]);
  });

  test("keeps each picture of a list that is separated by commas", async () => {
    const { attachments } = await forward(
      shown('<img srcset="cid:small@x, cid:large@x 2x"><img src="cid:a,b@x">', {
        attachments: ["small@x", "large@x", "a,b@x"].map((cid) =>
          part("image/png", { disposition: "inline", cid }),
        ),
      }),
    );
    expect(attachments).toMatchObject([
      { disposition: "inline", cid: "small@x" },
      { disposition: "inline", cid: "large@x" },
      { disposition: "inline", cid: "a,b@x" },
    ]);
  });

  test("reads the content ID of a picture in an attribute with entities", async () => {
    const { attachments } = await forward(
      shown(
        '<p style="background: url(&quot;cid:map@example.test&quot;)"><img src="cid:a&#64;b&amp;amp;c"><p>&lt;img src=cid:told&gt;',
        {
          attachments: [
            part("image/png", { cid: "map@example.test" }),
            part("image/png", { cid: "a@b&amp;c" }),
            part("image/png", { cid: "told" }),
          ],
        },
      ),
    );
    expect(attachments).toMatchObject([
      { cid: "map@example.test" },
      { cid: "a@b&amp;c" },
      { cid: null },
    ]);
  });

  const undecoded = { value: "\uFFFD\uFFFD", isTruncated: false };
  test("takes a body that Stalwart could not read along as a file", async () => {
    const damaged = { value: "Dear", isTruncated: false };
    const charset = [
      { name: "Content-Type", value: " text/plain; charset=x-old" },
    ];
    const draft = await forward({
      ...report,
      textBody: [
        bodyPart("1", "text/plain", { charset: "x-old", headers: charset }),
        bodyPart("3", "text/plain"),
      ],
      htmlBody: [
        bodyPart("2", "text/html", { charset: "us-ascii" }),
        bodyPart("3", "text/plain"),
      ],
      bodyValues: {
        "1": undecoded,
        "2": undecoded,
        "3": { ...damaged, isEncodingProblem: true },
      },
      attachments: [part("application/pdf", { name: "report.pdf" })],
    });
    expect(draft.bodyValues.body!.value).toContain("\uFFFD");
    const file = { disposition: "attachment", cid: null };
    expect(draft.attachments).toMatchObject([
      { ...file, blobId: "body1", name: "original.txt", charset: "x-old" },
      { ...file, blobId: "body3", name: "original-2.txt", charset: null },
      { ...file, blobId: "body2", name: "original-3.html", charset: null },
      { name: "report.pdf" },
    ]);
  });

  test("takes HTML along that names its charset where Stalwart does not look", async () => {
    const page = '<meta charset="euc-kr"><p>3\u00f5</p>';
    const { attachments } = await forward(
      shown(page, { bodyValues: { "2": { value: page, isTruncated: false } } }),
    );
    expect(attachments).toMatchObject([{ name: "original.html" }]);
  });

  test("names each file once when a body is an attachment too", async () => {
    const body = bodyPart("1", "text/html", { name: "letter.html" });
    const { attachments } = await forward({
      ...report,
      textBody: [body],
      htmlBody: [body],
      bodyValues: { "1": undecoded },
      attachments: [body],
    });
    expect(attachments).toMatchObject([{ name: "letter.html" }]);
  });

  test("takes every attachment along, before the new ones", async () => {
    const { attachments } = await forward(
      {
        ...report,
        attachments: [
          part("application/pdf", { name: "report.pdf" }),
          part("image/png", {
            blobId: "b2",
            disposition: "inline",
            cid: "logo@example.test",
          }),
          part("message/rfc822", { blobId: "b3", disposition: null }),
        ],
      },
      { attachments: [{ name: "a.txt", type: "text/plain", text: "a" }] },
    );
    expect(attachments).toMatchObject([
      { blobId: "b1", name: "report.pdf", disposition: "attachment" },
      { blobId: "b2", name: null, disposition: "attachment", cid: null },
      { blobId: "b3", name: "message.eml", disposition: "attachment" },
      { name: "a.txt" },
    ]);
  });

  test.each([
    [{ subject: "FW: Report" }, {}, "FW: Report"],
    [{ subject: null }, {}, "Fwd:"],
    [{}, { subject: "For you" }, "For you"],
  ])("of %j with %j has the subject %j", async (old, more, subject) => {
    expect((await forward({ ...report, ...old }, more)).subject).toBe(subject);
  });

  test.each([
    ["text", { ...report, bodyValues: { "1": cut } }],
    ["HTML", shown("", { bodyValues: { "1": whole, "2": cut } })],
  ])("stores nothing when Stalwart cuts the %s", async (_what, email) => {
    const mail = await start([email]);
    const { error } = await env.call("pim_create_draft", message);
    expect(error?.code).toBe("UPSTREAM_CHANGED");
    expect(mail.ids).toEqual(["r1"]);
  });

  test("keeps the headers of the original in one line each", async () => {
    const { bodyValues, ...written } = await forward({
      ...report,
      subject: "a\r\nBcc: hidden@example.test",
      messageId: ["a\r\nb"],
      attachments: [
        part("application/pdf", {
          name: "a\r\nb",
          cid: "a\r\nb",
          language: ["a\r\nb"],
          location: "a\r\nb",
        }),
      ],
    });
    expect(JSON.stringify(written)).not.toMatch(/\\[rn]/);
    expect(written).toMatchObject({
      subject: "Fwd: a Bcc: hidden@example.test",
      references: ["a b"],
      attachments: [{ name: "a b", language: ["a b"], location: "a b" }],
    });
  });

  test("marks the original as forwarded", async () => {
    const mail = await start([report]);
    const { structured } = await env.call("pim_send_email", message);
    expect(structured?.original).toEqual({
      flag: "forwarded",
      status: "marked",
      email_ids: ["r1"],
    });
    expect(mail.email("r1").keywords).toEqual({
      $seen: true,
      $forwarded: true,
    });
  });

  test("marks the original of a draft that is sent later", async () => {
    const root = { ...received, id: "r0", messageId: ["root@example.test"] };
    const { inReplyTo, ...forwarded } = reply;
    const mail = await start([root, received, forwarded as Email]);
    expect((await sendDraft()).structured?.original).toEqual({
      flag: "forwarded",
      status: "marked",
      email_ids: ["r1"],
    });
    expect(mail.email("r0").keywords).toEqual({ $seen: true });
  });
});
