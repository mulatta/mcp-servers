import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.ts";
import { createBackend } from "../../src/reader.ts";
import { writeGroups, type WriteGroup } from "../../src/config.ts";
import { commentBox, entity, firstPage, thread } from "../fixtures/comments.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const video_id = "v0000000001";
const comment_id = "UgxFixture0000000000001AaAB";
const sibling_id = "UgxFixture0000000000002AaAB";
const reply_id = `${comment_id}.Fixture00000000000001`;
const account_id = "UCaaaaaaaaaaaaaaaaaaaaaa";
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Shapes seen live on the test account's own video; all values are synthetic.
const button = (serviceEndpoint: object) => ({
  buttonRenderer: { serviceEndpoint },
});
const deleteItem = (action: string, iconType = "DELETE") => ({
  menuNavigationItemRenderer: {
    icon: { iconType },
    navigationEndpoint: {
      confirmDialogEndpoint: {
        content: {
          confirmDialogRenderer: {
            confirmButton: button({ performCommentActionEndpoint: { action } }),
          },
        },
      },
    },
  },
});
const surface = (id: string, items: unknown[]) => ({
  payload: {
    engagementToolbarSurfaceEntityPayload: {
      key: `surface-${id}`,
      replyCommand: {
        innertubeCommand: {
          createCommentReplyDialogEndpoint: {
            dialog: {
              commentReplyDialogRenderer: {
                replyButton: button({
                  createCommentReplyEndpoint: {
                    createReplyParams: `reply-to-${id}`,
                  },
                }),
              },
            },
          },
        },
      },
      menuCommand: {
        innertubeCommand: {
          menuEndpoint: { menu: { menuRenderer: { items } } },
        },
      },
    },
  },
});
// Field 3 of the action names the comment, as in a live delete action.
const deleting = (id: string) =>
  encodeURIComponent(
    Buffer.from(`\x08\x06\x1a${String.fromCharCode(id.length)}${id}`).toString(
      "base64",
    ),
  );
const own = { author: { isCurrentUser: true } };
const linked = (id: string, fields: object = own, items?: unknown[]) =>
  firstPage(
    [
      thread("Ugother", { toolbarSurfaceKey: "surface-Ugother" }),
      thread(id, { toolbarSurfaceKey: `surface-${id}` }),
    ],
    [
      entity("Ugother", own),
      surface("Ugother", [deleteItem(deleting("Ugother"))]),
      entity(id, fields),
      surface(
        id,
        items ?? [deleteItem("report", "FLAG"), deleteItem(deleting(id))],
      ),
    ],
  );
const others = [
  entity("Ugother", own),
  surface("Ugother", [deleteItem(deleting("Ugother"))]),
];
const twoMenus = firstPage(
  [
    thread(comment_id, { toolbarSurfaceKey: `surface-${comment_id}` }),
    thread(comment_id, { toolbarSurfaceKey: "surface-Ugother" }),
  ],
  [
    entity(comment_id, own),
    surface(comment_id, [deleteItem(deleting(comment_id))]),
    ...others,
  ],
);
const { key: _, ...keyless } = surface("Ugother", [
  deleteItem(deleting("Ugother")),
]).payload.engagementToolbarSurfaceEntityPayload;
const withoutMenu = firstPage(
  [thread(comment_id)],
  [
    entity(comment_id, own),
    { payload: { engagementToolbarSurfaceEntityPayload: keyless } },
  ],
);
const created = (id: string, status = "STATUS_SUCCEEDED") => ({
  actionResult: { status },
  actions: [{ runAttestationCommand: {} }],
  frameworkUpdates: { entityBatchUpdate: { mutations: [entity(id, own)] } },
});
const removed = (commentId: string, status = "STATUS_SUCCEEDED") => ({
  actions: [{ removeCommentAction: { commentId, actionResult: { status } } }],
});

async function connect(options: {
  page?: unknown;
  answer?: () => Response;
  writes?: WriteGroup[];
}) {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const f = await libraryServer({
    onComments: () => options.page ?? { responseContext: {} },
    onWrite: (path, { context: _, ...body }) => {
      writes.push({ path, body });
      return options.answer?.() ?? new Response(null, { status: 500 });
    },
  });
  const backend = createBackend({ cdpUrl: f.browser.url, network: f.network });
  const server = createServer(backend.reader, {
    writer: backend.writer,
    writes: new Set(options.writes ?? ["comment"]),
  });
  const client = new Client({ name: "comment-writes-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    f.close();
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text?: string }[])?.[0]?.text ?? "";
    return result.isError
      ? (/"code":"(\w+)"/.exec(text)?.[1] ?? "invalid")
      : result.structuredContent;
  };
  return { client, call, writes, f };
}

test("comment tools exist only when the comment group is named", async () => {
  const names = async (writes: WriteGroup[]) =>
    (await (await connect({ writes })).client.listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => /_(add|delete)_comment$/.test(name));
  expect(await names(writeGroups.filter((x) => x !== "comment"))).toEqual([]);
  expect(await names(["comment"])).toEqual([
    "youtube_add_comment",
    "youtube_delete_comment",
  ]);
});

test("a comment is sent once with the comment box's params", async () => {
  const { call, writes } = await connect({
    page: commentBox("new-comment"),
    answer: () => Response.json(created(comment_id)),
  });
  expect(
    await call("youtube_add_comment", { video_id, text: " Fixture text " }),
  ).toEqual({ account_id, video_id, comment_id });
  expect(writes).toEqual([
    {
      path: "/youtubei/v1/comment/create_comment",
      body: {
        createCommentParams: "new-comment",
        commentText: "Fixture text",
      },
    },
  ]);
});

test("a reply uses the params of the comment it answers", async () => {
  const { call, writes } = await connect({
    page: linked(comment_id, {}),
    answer: () => Response.json(created(reply_id)),
  });
  expect(
    await call("youtube_add_comment", {
      video_id,
      text: "Fixture",
      reply_to: comment_id,
    }),
  ).toEqual({ account_id, video_id, comment_id: reply_id });
  expect(writes).toEqual([
    {
      path: "/youtubei/v1/comment/create_comment_reply",
      body: {
        createReplyParams: `reply-to-${comment_id}`,
        commentText: "Fixture",
      },
    },
  ]);
});

test.each([comment_id, reply_id])(
  "deleting %s sends its own delete action",
  async (id) => {
    const { call, writes } = await connect({
      page: linked(id),
      answer: () => Response.json(removed(id)),
    });
    expect(
      await call("youtube_delete_comment", { video_id, comment_id: id }),
    ).toEqual({ account_id, video_id, comment_id: id });
    expect(writes).toEqual([
      {
        path: "/youtubei/v1/comment/perform_comment_action",
        body: { actions: [deleting(id)] },
      },
    ]);
  },
);

test.each([
  ["another account's comment", linked(comment_id, {}), "COMMENT_NOT_OWNED"],
  ["a comment that is not there", linked("Ugelse"), "COMMENT_NOT_FOUND"],
  ["a video without comments", undefined, "COMMENT_NOT_FOUND"],
  [
    "a comment without an owner mark",
    linked(comment_id, { author: { isCurrentUser: undefined } }),
    "COMMENT_NOT_OWNED",
  ],
  [
    "a menu without delete",
    linked(comment_id, own, [deleteItem("report", "FLAG")]),
    "UPSTREAM_CHANGED",
  ],
  ["a comment shown with two menus", twoMenus, "UPSTREAM_CHANGED"],
  ["a comment without a menu", withoutMenu, "UPSTREAM_CHANGED"],
  [
    "a menu that deletes another comment",
    linked(comment_id, own, [deleteItem(deleting("Ugother"))]),
    "UPSTREAM_CHANGED",
  ],
  [
    "a menu that deletes a comment with an ID of the same length",
    linked(comment_id, own, [deleteItem(deleting(sibling_id))]),
    "UPSTREAM_CHANGED",
  ],
  [
    "a menu that deletes a reply to the comment",
    linked(comment_id, own, [deleteItem(deleting(reply_id))]),
    "UPSTREAM_CHANGED",
  ],
  [
    "a menu with two delete items",
    linked(comment_id, own, [
      deleteItem(deleting(comment_id)),
      deleteItem(deleting(comment_id)),
    ]),
    "UPSTREAM_CHANGED",
  ],
])("deleting %s sends nothing", async (_, page, code) => {
  const { call, writes } = await connect({ page });
  expect(await call("youtube_delete_comment", { video_id, comment_id })).toBe(
    code,
  );
  expect(writes).toEqual([]);
});

test("a comment without a reply button gets no reply", async () => {
  const { call, writes } = await connect({
    page: firstPage([thread(comment_id)], [entity(comment_id)]),
  });
  expect(
    await call("youtube_add_comment", {
      video_id,
      text: "a",
      reply_to: comment_id,
    }),
  ).toBe("COMMENTS_UNAVAILABLE");
  expect(writes).toEqual([]);
});

test("a video without a comment box gets no comment", async () => {
  for (const page of [undefined, firstPage([])]) {
    const { call, writes } = await connect({ page });
    expect(await call("youtube_add_comment", { video_id, text: "a" })).toBe(
      "COMMENTS_UNAVAILABLE",
    );
    expect(writes).toEqual([]);
  }
});

test.each([
  ["an answer without proof", () => Response.json({})],
  ["another status", () => Response.json(created(comment_id, "STATUS_FAILED"))],
  [
    "a success without a comment",
    () => Response.json({ actionResult: { status: "STATUS_SUCCEEDED" } }),
  ],
  ["a server error", () => new Response(null, { status: 500 })],
])("%s to a comment is an unknown outcome", async (_, answer) => {
  const { call, writes } = await connect({ page: commentBox("a"), answer });
  expect(await call("youtube_add_comment", { video_id, text: "a" })).toBe(
    "WRITE_OUTCOME_UNKNOWN",
  );
  expect(writes).toHaveLength(1);
});

test.each([
  ["another comment", removed("Ugother")],
  ["a failed status", removed(comment_id, "STATUS_FAILED")],
])("a delete answered with %s is an unknown outcome", async (_, answer) => {
  const { call } = await connect({
    page: linked(comment_id),
    answer: () => Response.json(answer),
  });
  expect(await call("youtube_delete_comment", { video_id, comment_id })).toBe(
    "WRITE_OUTCOME_UNKNOWN",
  );
});

test("malformed input reaches neither the browser nor YouTube", async () => {
  const { call, f } = await connect({});
  for (const args of [
    { video_id, text: "" },
    { video_id, text: "   " },
    { video_id, text: "a".repeat(10_001) },
    { video_id: "short", text: "a" },
    { video_id, text: "a", reply_to: reply_id },
    { video_id, text: "a", extra: true },
  ])
    expect(await call("youtube_add_comment", args)).toBe("invalid");
  for (const id of ["", "fixture", `${reply_id}.more0000`])
    expect(
      await call("youtube_delete_comment", { video_id, comment_id: id }),
    ).toBe("invalid");
  expect(f.paths).toEqual([]);
});
