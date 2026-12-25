import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected();
});
afterEach(() => env.stop());
const sent = (index = 0) => env.stalwart.jmapRequests[index]!;

const event = {
  "@type": "Event",
  id: "ev1",
  baseEventId: "ev1",
  calendarIds: { c1: true },
  title: "Dentist",
  start: "2026-11-12T09:30:00",
  timeZone: "Asia/Seoul",
  duration: "PT1H",
  showWithoutTime: false,
  utcStart: "2026-11-12T00:30:00Z",
  utcEnd: "2026-11-12T01:30:00Z",
  status: "confirmed",
  locations: { l1: { "@type": "Location", name: "Clinic" } },
};

describe("calendars", () => {
  test("pim_list_calendars", async () => {
    env.stalwart.jmap = answer({
      "Calendar/get": {
        list: [
          {
            id: "c1",
            name: "Personal",
            description: null,
            color: "#3366ff",
            isDefault: true,
            sortOrder: 0,
          },
        ],
      },
    });
    expect((await env.call("pim_list_calendars")).structured).toEqual({
      items: [
        {
          calendar_id: "c1",
          name: "Personal",
          description: null,
          color: "#3366ff",
          is_default: true,
        },
      ],
    });
    expect(sent().using).toContain("urn:ietf:params:jmap:calendars");
  });

  test("pim_search_events expands recurrences inside the range", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/query": { ids: ["ev1"], position: 0, total: 1 },
      "CalendarEvent/get": { list: [event], notFound: [] },
    });
    const result = await env.call("pim_search_events", {
      after: "2026-11-10T00:00:00Z",
      before: "2026-11-17T00:00:00+09:00",
      calendar_id: "c1",
      text: "dent",
    });
    expect(result.structured).toEqual({
      items: [
        {
          event_id: "ev1",
          base_event_id: null,
          calendar_ids: ["c1"],
          title: "Dentist",
          start: "2026-11-12T09:30:00",
          time_zone: "Asia/Seoul",
          duration: "PT1H",
          all_day: false,
          utc_start: "2026-11-12T00:30:00Z",
          utc_end: "2026-11-12T01:30:00Z",
          status: "confirmed",
          locations: ["Clinic"],
          participant_count: 0,
        },
      ],
      total: 1,
      next_cursor: null,
    });
    const [, args] = sent().calls[0]!;
    expect(args).toMatchObject({
      filter: {
        operator: "AND",
        conditions: [
          { after: "2026-11-10T00:00:00Z" },
          { before: "2026-11-16T15:00:00Z" },
          { inCalendar: "c1" },
          { text: "dent" },
        ],
      },
      expandRecurrences: true,
      sort: [{ property: "start", isAscending: true }],
    });
  });

  test("pim_search_events leaves tasks out and still pages past them", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/query": { ids: ["ev1", "t1"], position: 0, total: 3 },
      "CalendarEvent/get": {
        list: [
          event,
          {
            "@type": "Task",
            id: "t1",
            baseEventId: "t2",
            calendarIds: { c1: true },
            title: "File taxes",
          },
        ],
        notFound: [],
      },
    });
    const range = {
      after: "2026-11-10T00:00:00Z",
      before: "2026-11-17T00:00:00Z",
    };
    const { structured } = await env.call("pim_search_events", range);
    expect(
      (structured!.items as { event_id: string }[]).map(
        ({ event_id }) => event_id,
      ),
    ).toEqual(["ev1"]);
    await env.call("pim_search_events", {
      ...range,
      cursor: structured!.next_cursor,
    });
    expect(sent(1).calls[0]![1].position).toBe(2);
  });

  test("an event read directly is its own base, not an occurrence", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { notFound: [], list: [event] },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "ev1" })).structured,
    ).toMatchObject({
      base_event_id: null,
      recurrence_rules: [],
      organizer: null,
      participants: [],
    });
  });

  test("pim_get_event reads the rule of an occurrence from its series", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            id: "occ2",
            start: "2026-11-19T09:30:00",
            recurrenceId: "2026-11-19T09:30:00",
          },
          { ...event, recurrenceRule: { frequency: "weekly", count: 3 } },
        ],
      },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "occ2" })).structured,
    ).toMatchObject({
      event_id: "occ2",
      base_event_id: "ev1",
      start: "2026-11-19T09:30:00",
      recurrence_rules: [{ frequency: "weekly", count: 3 }],
    });
  });

  test("pim_get_event returns the people and the description", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            uid: "uid-1",
            description: "Bring card",
            organizerCalendarAddress: "mailto:host@example.test",
            participants: {
              p1: {
                "@type": "Participant",
                name: "Friend",
                calendarAddress: "MAILTO:friend@example.test",
                roles: { required: true },
                participationStatus: "accepted",
              },
              p2: {
                "@type": "Participant",
                calendarAddress: "mailto:host@example.test",
              },
            },
          },
        ],
      },
    });
    const result = await env.call("pim_get_event", { event_id: "ev1" });
    expect(result.structured).toMatchObject({
      event_id: "ev1",
      uid: "uid-1",
      description: "Bring card",
      organizer: "host@example.test",
      participants: [
        {
          name: "Friend",
          email: "friend@example.test",
          roles: ["required"],
          participation_status: "accepted",
        },
        {
          name: null,
          email: "host@example.test",
          roles: [],
          participation_status: null,
        },
      ],
      participant_count: 2,
    });
  });

  test("pim_get_event prefers an email over another kind of address", async () => {
    const host = "/principals/host";
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            organizerCalendarAddress: host,
            participants: {
              p1: {
                "@type": "Participant",
                calendarAddress: "/principals/ada",
                email: "ada@example.test",
              },
              p2: {
                "@type": "Participant",
                calendarAddress: host,
                email: "host@example.test",
              },
            },
          },
        ],
      },
    });
    const { structured } = await env.call("pim_get_event", { event_id: "ev1" });
    expect(structured).toMatchObject({
      organizer: "host@example.test",
      participants: [
        { email: "ada@example.test" },
        { email: "host@example.test" },
      ],
    });

    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [{ ...event, participants: { p1: { email: "a@example.test" } } }],
      },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "ev1" })).structured,
    ).toMatchObject({
      organizer: null,
      participants: [{ email: "a@example.test" }],
    });
  });

  test("pim_get_event finds neither an unknown ID nor a task", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [{ "@type": "Task", id: "t1", baseEventId: "t1" }],
        notFound: ["x"],
      },
    });
    for (const event_id of ["x", "t1"])
      expect((await env.call("pim_get_event", { event_id })).error?.code).toBe(
        "NOT_FOUND",
      );
  });
});

describe("contacts", () => {
  const card = {
    id: "k1",
    addressBookIds: { b1: true },
    kind: "individual",
    name: { full: "Ada Example" },
    emails: { e1: { address: "ada@example.test" } },
    phones: { p1: { number: "+82 10 0000 0000" } },
    organizations: { o1: { name: "Example Org" } },
  };

  test("pim_list_address_books", async () => {
    env.stalwart.jmap = answer({
      "AddressBook/get": {
        list: [
          {
            id: "b1",
            name: "Contacts",
            description: null,
            isDefault: true,
            sortOrder: 0,
          },
        ],
      },
    });
    expect((await env.call("pim_list_address_books")).structured).toEqual({
      items: [
        {
          address_book_id: "b1",
          name: "Contacts",
          description: null,
          is_default: true,
        },
      ],
    });
  });

  test("pim_search_contacts", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: ["k1"], position: 0, total: 1 },
      "ContactCard/get": { list: [card], notFound: [] },
    });
    const result = await env.call("pim_search_contacts", {
      text: "ada",
      address_book_id: "b1",
    });
    expect(result.structured).toEqual({
      items: [
        {
          contact_id: "k1",
          address_book_ids: ["b1"],
          kind: "individual",
          name: "Ada Example",
          emails: ["ada@example.test"],
          phones: ["+82 10 0000 0000"],
          organizations: ["Example Org"],
        },
      ],
      total: 1,
      next_cursor: null,
    });
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "AND",
      conditions: [{ inAddressBook: "b1" }, { text: "ada" }],
    });
    expect(sent().using).toContain("urn:ietf:params:jmap:contacts");
  });

  test("contacts are sorted by the date the caller names", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: ["k1"], position: 0, total: 2 },
      "ContactCard/get": { list: [card], notFound: [] },
    });
    for (const [index, [input, property, isAscending]] of (
      [
        [{}, "created", false],
        [{ order: "asc" }, "created", true],
        [{ sort: "updated" }, "updated", false],
        [{ sort: "updated", order: "asc" }, "updated", true],
      ] as const
    ).entries()) {
      await env.call("pim_search_contacts", input);
      expect(sent(index).calls[0]![1].sort).toEqual([
        { property, isAscending },
      ]);
    }
    const { structured } = await env.call("pim_search_contacts", {});
    expect(
      (
        await env.call("pim_search_contacts", {
          sort: "updated",
          cursor: structured!.next_cursor,
        })
      ).error?.code,
    ).toBe("CURSOR_INVALID");
  });

  test("a search without conditions sends a filter that every contact matches", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: [], position: 0, total: 0 },
      "ContactCard/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_contacts", {});
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "NOT",
      conditions: [{ createdBefore: "1970-01-01T00:00:00Z" }],
    });
  });

  test("groups are asked for in the case that Stalwart stores", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: [], position: 0, total: 0 },
      "ContactCard/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_contacts", { kind: "group" });
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "AND",
      conditions: [{ kind: "GROUP" }],
    });
  });

  test("names fall back to their components", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/get": {
        notFound: [],
        list: [
          {
            ...card,
            name: {
              components: [
                { kind: "given", value: "Ada" },
                { kind: "surname", value: "Example" },
              ],
            },
            notes: { n1: { note: "Met at a conference" } },
          },
        ],
      },
    });
    const result = await env.call("pim_get_contact", { contact_id: "k1" });
    expect(result.structured).toMatchObject({
      name: "Ada Example",
      notes: ["Met at a conference"],
    });
    expect(result.structured!.card).toMatchObject({ id: "k1" });
  });
});

describe("account settings", () => {
  test("pim_get_vacation", async () => {
    env.stalwart.jmap = answer({
      "VacationResponse/get": {
        state: "s1",
        list: [
          {
            id: "singleton",
            isEnabled: true,
            fromDate: null,
            toDate: "2026-11-20T00:00:00Z",
            subject: "Away",
            textBody: "Back soon",
            htmlBody: "<p>Back soon</p>",
          },
        ],
        notFound: [],
      },
    });
    expect((await env.call("pim_get_vacation")).structured).toEqual({
      enabled: true,
      from_date: null,
      to_date: "2026-11-20T00:00:00Z",
      subject: "Away",
      text_body: "Back soon",
      html_body: "<p>Back soon</p>",
    });
  });

  test("pim_get_vacation on an account that never set one", async () => {
    // Stalwart answers notFound until the first VacationResponse/set.
    env.stalwart.jmap = answer({
      "VacationResponse/get": {
        state: "n",
        list: [],
        notFound: ["singleton"],
      },
    });
    expect((await env.call("pim_get_vacation")).structured).toEqual({
      enabled: false,
      from_date: null,
      to_date: null,
      subject: null,
      text_body: null,
      html_body: null,
    });
  });

  test("pim_list_sieve_scripts and pim_get_sieve_script", async () => {
    env.stalwart.jmap = answer({
      "SieveScript/get": {
        state: "s1",
        list: [
          { id: "s1", name: "filters", isActive: true, blobId: "bs1" },
          { id: "s2", name: "vacation", isActive: false, blobId: "bs2" },
        ],
        notFound: [],
      },
      "Blob/get": {
        list: [{ id: "bs1", "data:asText": 'require "fileinto";\n' }],
        notFound: [],
      },
    });
    expect((await env.call("pim_list_sieve_scripts")).structured).toEqual({
      items: [
        {
          script_id: "s1",
          name: "filters",
          active: true,
          vacation_reply: false,
        },
        {
          script_id: "s2",
          name: "vacation",
          active: false,
          vacation_reply: true,
        },
      ],
    });
    const script = await env.call("pim_get_sieve_script", { script_id: "s1" });
    expect(script.structured).toEqual({
      script_id: "s1",
      name: "filters",
      active: true,
      content: 'require "fileinto";\n',
    });
    const calls = sent(1).calls;
    expect(calls[1]![1]["#ids"]).toEqual({
      resultOf: "c0",
      name: "SieveScript/get",
      path: "/list/*/blobId",
    });
  });
});
