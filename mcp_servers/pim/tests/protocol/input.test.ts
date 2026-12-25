import { afterEach, beforeEach, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { tools } from "../../src/tools/index.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected({ tools: tools.map((tool) => tool.name) });
});
afterEach(() => env.stop());

const to = [{ email: "a@example.test" }];
const event = { calendar_id: "c1", title: "x", duration: "PT1H" };
const seoul = { time_zone: "Asia/Seoul" };
const day = "2026-11-20T00:00:00";

test.each<[string, Record<string, unknown>, string]>([
  ["pim_set_email_flags", { email_ids: ["e1"] }, "Give seen, flagged, "],
  ["pim_update_mailbox", { mailbox_id: "m1" }, "Give name or parent_id"],
  ["pim_create_draft", { to, text_body: "x" }, "Give subject, reply_to_"],
  [
    "pim_create_draft",
    { subject: "x", text_body: "x" },
    "Give to, or reply_all with reply_to_email_id",
  ],
  [
    "pim_send_email",
    { cc: to, text_body: "x", reply_to_email_id: "e1" },
    "Give to, or reply_all with reply_to_email_id",
  ],
  [
    "pim_send_email",
    { to, subject: "x", text_body: "x", reply_all: true },
    "reply_all needs reply_to_email_id",
  ],
  [
    "pim_update_draft",
    {
      email_id: "d1",
      text_body: "x",
      reply_to_email_id: "e1",
      reply_all: true,
    },
    "reply_all",
  ],
  ["pim_update_draft", { email_id: "d1" }, "Give at least one field"],
  ["pim_update_draft", { email_id: "d1", edits: [] }, "Too small"],
  ...[{ text_body: "x" }, { html_body: "x" }, { html_body: null }].map(
    (body): [string, Record<string, unknown>, string] => [
      "pim_update_draft",
      { email_id: "d1", edits: [{ old: "a", new: "b" }], ...body },
      "Give edits, or text_body and html_body",
    ],
  ),
  [
    "pim_update_draft",
    { email_id: "d1", edits: [{ old: "a", new: "a" }] },
    "new that differs from old",
  ],
  ["pim_send_email", { to, text_body: "x" }, "Give subject, reply_to_"],
  ...["\r\nBcc: b@example.test", "\n", "\r", "\0", "\u0085", "\u2028"].flatMap(
    (end): [string, Record<string, unknown>, string][] =>
      [
        { to, subject: `x${end}` },
        { to: [{ ...to[0], name: `x${end}` }], subject: "x" },
      ].map((input) => [
        "pim_send_email",
        { ...input, text_body: "x" },
        "one line without control characters",
      ]),
  ),
  [
    "pim_create_draft",
    {
      to,
      text_body: "x",
      reply_to_email_id: "e1",
      reply_all: true,
      forward_email_id: "e1",
    },
    "Give reply_to_email_id or forward_email_id, not both",
  ],
  [
    "pim_send_email",
    { text_body: "x", forward_email_id: "e1", reply_all: true },
    "reply_all needs reply_to_email_id",
  ],
  ["pim_send_email", { text_body: "x", forward_email_id: "e1" }, "Give to"],
  [
    "pim_update_draft",
    { email_id: "d1", to, text_body: "x", forward_email_id: "e1" },
    "forward_email_id",
  ],
  ...(
    [
      [{ name: "a.txt", type: "text/plain" }, "one of text and base64"],
      [
        { name: "a.txt", type: "text/plain", text: "a", base64: "YQ==" },
        "one of text and base64",
      ],
      [{ email_id: "e1", blob_id: "b1", name: "a.txt" }, 'key: "name"'],
      [{ name: "a\r\nBcc: x", type: "text/plain", text: "a" }, "no line break"],
      [
        { name: "a.txt", type: "text/plain\r\nX: y", text: "a" },
        "type is one like text/csv",
      ],
      [{ name: "a.eml", type: "multipart/mixed", text: "a" }, "not multipart"],
      [{ name: "a.txt", type: "text/plain", text: "" }, "Too small"],
    ] as const
  ).map(([attachment, message]): [string, Record<string, unknown>, string] => [
    "pim_send_email",
    { to, subject: "x", text_body: "x", attachments: [attachment] },
    message,
  ]),
  ["pim_set_vacation", {}, "Give at least one field"],
  [
    "pim_search_events",
    {
      after: "2026-02-01T00:00:00Z",
      before: "2026-01-01T00:00:00Z",
      ...seoul,
    },
    "before must be later than after",
  ],
  [
    "pim_search_events",
    {
      after: "2026-01-01T00:00:00Z",
      before: "2027-01-01T00:00:01Z",
      ...seoul,
    },
    "at most 365 days",
  ],
  [
    "pim_search_events",
    { after: "2026-01-01T00:00:00Z", before: "2026-01-02T00:00:00Z" },
    "Give time_zone, the time zone in which the person lives. The operator can set a default in PIM_TIME_ZONE",
  ],
  [
    "pim_search_events",
    {
      after: "2026-01-01T00:00:00Z",
      before: "2026-01-02T00:00:00Z",
      time_zone: "+09:00",
    },
    "unknown IANA time zone",
  ],
  ["pim_list_tasks", { due_after: "2026-01-01T00:00:00Z" }, "PIM_TIME_ZONE"],
  ["pim_list_tasks", { due_before: "2026-01-01T00:00:00Z" }, "PIM_TIME_ZONE"],
  [
    "pim_create_task",
    { calendar_id: "c1", title: "x", due: "2030-03-08T10:00:00" },
    "PIM_TIME_ZONE",
  ],
  ...["PT0S", "PT0H0M", "P0D"].flatMap(
    (duration): [string, Record<string, unknown>, string][] => [
      [
        "pim_create_event",
        { ...event, start: "2026-11-20T09:00:00", duration, ...seoul },
        "longer than zero",
      ],
      [
        "pim_create_event",
        { ...event, start: day, duration, all_day: true },
        "longer than zero",
      ],
      ["pim_update_event", { event_id: "ev1", duration }, "longer than zero"],
    ],
  ),
  [
    "pim_create_event",
    { ...event, start: "2026-11-20T09:00:00" },
    "The operator can set a default in PIM_TIME_ZONE",
  ],
  [
    "pim_create_event",
    { ...event, start: day, all_day: true },
    "duration of whole days",
  ],
  [
    "pim_create_event",
    { ...event, start: "2026-11-20T09:00:00", duration: "P1D", all_day: true },
    "start at T00:00:00",
  ],
  [
    "pim_create_event",
    {
      ...event,
      start: day,
      duration: "P1D",
      all_day: true,
      time_zone: "Asia/Seoul",
    },
    "Leave time_zone out",
  ],
  ...(
    [
      [{ frequency: "daily", count: 2, until: "2026-12-01" }, "not both"],
      [{ frequency: "daily", by_day: ["fr"] }, "weekly or monthly"],
      [{ frequency: "weekly", by_day: ["3fr"] }, "needs the frequency monthly"],
      [{ frequency: "weekly", by_month_day: [20] }, "frequency monthly"],
      [
        { frequency: "monthly", by_day: ["3fr"], by_month_day: [20] },
        "by_day or by_month_day",
      ],
      [{ frequency: "monthly", by_day: ["-5fr"] }, "5mo and -1mo to -4mo"],
      [{ frequency: "daily", count: 3001 }, "count"],
      [{ frequency: "weekly", by_month: [1] }, "by_month"],
    ] as const
  ).map(([recurrence, rule]): [string, Record<string, unknown>, string] => [
    "pim_create_event",
    {
      ...event,
      start: "2026-11-20T09:00:00",
      time_zone: "Asia/Seoul",
      recurrence,
    },
    rule,
  ]),
  ...(
    [
      ["a start that comes twice", "2030-11-03T01:30:00", "PT1H"],
      ["a start that is skipped", "2030-03-10T02:30:00", "PT1H"],
      ["an end that comes twice", "2030-11-03T00:30:00", "PT1H"],
      ["an end that is skipped", "2030-03-09T02:30:00", "P1D"],
      ["an end beyond every calendar", "2030-03-09T02:30:00", "P999999999W"],
    ] as const
  ).map(
    ([title, start, duration]): [string, Record<string, unknown>, string] => [
      "pim_create_event",
      { ...event, title, start, duration, time_zone: "America/New_York" },
      "Etc/UTC",
    ],
  ),
  ...["+09:00", "PST", "SystemV/PST8PDT", "Nowhere/Land"].flatMap(
    (time_zone): [string, Record<string, unknown>, string][] => [
      [
        "pim_create_event",
        { ...event, start: "2026-11-20T09:00:00", time_zone },
        "unknown IANA time zone",
      ],
      [
        "pim_create_event",
        {
          ...event,
          start: "2026-11-20T09:00:00",
          time_zone,
          recurrence: { frequency: "daily", count: 2 },
        },
        "unknown IANA time zone",
      ],
      [
        "pim_update_event",
        { event_id: "ev1", time_zone },
        "unknown IANA time zone",
      ],
      [
        "pim_create_task",
        {
          calendar_id: "c1",
          title: "x",
          due: "2030-03-08T10:00:00",
          time_zone,
        },
        "unknown IANA time zone",
      ],
    ],
  ),
  [
    "pim_create_event",
    {
      ...event,
      start: "2026-11-20T09:00:00",
      time_zone: "Asia/Seoul",
      reminders: [15, 15],
    },
    "each number once",
  ],
  [
    "pim_update_event",
    { event_id: "ev1", recurrence: { frequency: "yearly", by_day: ["mo"] } },
    "weekly or monthly",
  ],
  ["pim_update_event", { event_id: "ev1" }, "Give at least one field"],
  [
    "pim_update_event",
    { event_id: "ev1", all_day: true, duration: "PT1H" },
    "duration of whole days",
  ],
  [
    "pim_update_event",
    { event_id: "ev1", all_day: true, time_zone: "Asia/Seoul" },
    "Leave time_zone out",
  ],
  ["pim_create_calendar", { name: "가".repeat(86) }, "shorter than 256 bytes"],
  ["pim_create_calendar", { name: "x", color: "red" }, "#RRGGBB"],
  ["pim_update_calendar", { calendar_id: "c1" }, "Give at least one field"],
  ...(
    [
      [{ due: "2030-03-08T10:00:00" }, "Give time_zone"],
      [{ due: "2030-03-08", time_zone: "Asia/Seoul" }, "only with a time"],
      [{ time_zone: "Asia/Seoul" }, "only with a time"],
      [
        { due: "2030-11-03T01:30:00", time_zone: "America/New_York" },
        "Etc/UTC",
      ],
      [{ due: "2030-02-30" }, "no such date"],
      [{ due: "2030-03-08T10:00:00Z" }, "YYYY-MM-DD"],
    ] as const
  ).flatMap(([input, rule]): [string, Record<string, unknown>, string][] => [
    ["pim_create_task", { calendar_id: "c1", title: "x", ...input }, rule],
    ["pim_update_task", { task_id: "t1", ...input }, rule],
  ]),
  ["pim_update_task", { task_id: "t1" }, "Give at least one field"],
  ["pim_update_task", { task_id: "t1", progress: "completed" }, "in-process"],
  ["pim_create_contact", { address_book_id: "b1" }, "Give name, given_name, "],
  ["pim_update_contact", { contact_id: "k1" }, "Give at least one field"],
  [
    "pim_update_contact",
    { contact_id: "k1", emails: [{ types: ["work"] }] },
    "Give value to add",
  ],
  [
    "pim_update_contact",
    { contact_id: "k1", titles: [{ replaces: "x" }] },
    "Give what changes",
  ],
  [
    "pim_update_contact",
    { contact_id: "k1", emails: [{ replaces: "x", value: null, label: "x" }] },
    "Leave types and label out",
  ],
  [
    "pim_update_contact",
    { contact_id: "k1", addresses: [{ value: {} }] },
    "at least one part of the address",
  ],
  [
    "pim_update_contact",
    { contact_id: "k1", birthday: "2026-02-30" },
    "birthday",
  ],
  [
    "pim_move_contact",
    { contact_id: "k1", from_address_book_id: "b1", to_address_book_id: "b1" },
    "must differ",
  ],
  ["pim_update_address_book", { address_book_id: "b1", name: "" }, "name"],
  ["pim_search_emails", { has_attachment: true }, "has_attachment"],
])("%s with %j says what is wrong", async (name, args, rule) => {
  const result = await env.client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  expect((result.content as { text: string }[])[0]!.text).toContain(rule);
  expect(env.stalwart.jmapRequests).toHaveLength(0);
});
