import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { text } from "node:stream/consumers";
import { listen } from "./listen.ts";

export type Account = {
  id: string;
  session: string;
  csrf: string;
  token: string;
};
export type Canned = {
  status?: number;
  type?: string;
  location?: string;
  body?: string;
};
type Collection = {
  collection_id: string;
  collection_name: string;
  collection_media_count: number;
};

const firstPage = "27584326974521636";
const nextPage = "27959320833754327";
const madeCollection = "17000000000000077";
const confirmations: Record<string, (input: { name?: string }) => unknown> = {
  "27326721586982367": () => ({
    xig_media_save: { media: { id: "fixture-media" } },
  }),
  "27203919972607144": () => ({
    xig_media_unsave: { media: { id: 5550009 } },
  }),
  "27305499509043563": ({ name }) => ({
    xig_media_collection_create: {
      collection: { id: madeCollection, name, media_count: 0 },
    },
  }),
  "27163435549949671": ({ name }) => ({
    xig_media_collection_edit: {
      collection: { id: "fixture-collection", name, media_count: 3 },
    },
  }),
  "27261476466806134": () => ({
    xig_media_collection_add_media: {
      collection: { id: "fixture-collection" },
    },
  }),
  "27067931769494869": () => ({
    xig_media_collection_remove_media: {
      collection: { id: "fixture-collection" },
    },
  }),
  "27488645427493280": () => ({
    xig_media_collection_delete: { did_delete: true },
  }),
};

export const html: Canned = {
  type: "text/html; charset=utf-8",
  body: "<!DOCTYPE html><title>fixture</title>",
};
export const json = (value: unknown, status = 200): Canned => ({
  status,
  type: "application/json; charset=utf-8",
  body: JSON.stringify(value),
});

export const collection = (
  id: string,
  name = "fixture collection",
  count = 3,
): Collection => ({
  collection_id: id,
  collection_name: name,
  collection_media_count: count,
});

export function collectionsAnswer(pages: Collection[][], index: number) {
  const more = index + 1 < pages.length;
  return {
    data: {
      viewer: {
        collections_unified_with_auto_collections: {
          edges: (pages[index] ?? []).map((node) => ({ node })),
          page_info: {
            has_next_page: more,
            end_cursor: more ? `after-${index + 1}` : null,
          },
        },
      },
    },
  };
}

export function post(
  id: string,
  overrides: Record<string, unknown> = {},
  pk = id,
): string {
  return JSON.stringify({
    pk: "fixture-pk",
    id: `${id}_5550001`,
    code: "FixtureCode",
    media_type: 1,
    product_type: "feed",
    taken_at: 1_700_000_000,
    caption: { text: "fixture caption" },
    user: { username: "fixture.author", full_name: "Fixture Author" },
    saved_collection_ids: [],
    ...overrides,
  }).replace('"fixture-pk"', pk);
}

export async function fakeInstagram() {
  let account: Account | undefined;
  let saved: string[][] = [[]];
  let collections: Collection[][] = [[]];
  const contents = new Map<string, string[][]>();
  const answers: (Canned | "hang" | "drop" | undefined)[] = [];
  let everyAnswer: Canned | "hang" | "drop" | undefined;
  let home: Canned | undefined;
  const homeRequests: IncomingHttpHeaders[] = [];
  const dataRequests: {
    method: string | undefined;
    path: string;
    query: Record<string, string>;
    headers: IncomingHttpHeaders;
    form: Record<string, string>;
    at: number;
  }[] = [];

  const signedIn = (request: IncomingMessage) => {
    const cookies = request.headers.cookie?.split("; ") ?? [];
    return (
      !!account &&
      cookies.includes(`sessionid=${account.session}`) &&
      cookies.includes(`ds_user_id=${account.id}`)
    );
  };

  function homePage(request: IncomingMessage): Canned {
    if (home) return home;
    const token = signedIn(request)
      ? `["DTSGInitialData",[],{"token":"${account?.token}"},258]`
      : "";
    const actor = signedIn(request) ? account?.id : "0";
    return {
      type: "text/html; charset=utf-8",
      body: `<!DOCTYPE html><script>{"appScopedIdentity":"${actor}"},${token}</script>`,
    };
  }

  function savedPage(pages: string[][], maxId: string | undefined): Canned {
    const index = maxId === undefined ? 0 : Number(maxId.replace("max-", ""));
    const more =
      index + 1 < pages.length
        ? `"more_available":true,"next_max_id":"max-${index + 1}"`
        : `"more_available":false`;
    const items = (pages[index] ?? []).map((media) => `{"media":${media}}`);
    return {
      type: "application/json; charset=utf-8",
      body: `{"items":[${items}],${more},"status":"ok"}`,
    };
  }

  function rest(
    request: IncomingMessage,
    path: string,
    maxId: string | undefined,
  ): Canned {
    if (!signedIn(request))
      return { status: 302, location: "/accounts/login/" };
    if (path === "/api/v1/feed/saved/posts/") return savedPage(saved, maxId);
    const id = /^\/api\/v1\/feed\/collection\/([0-9]+)\/posts\/$/.exec(path);
    const pages = id?.[1] === undefined ? undefined : contents.get(id[1]);
    return pages ? savedPage(pages, maxId) : html;
  }

  function graphql(
    request: IncomingMessage,
    form: Record<string, string>,
  ): Canned {
    if (!signedIn(request) || form.fb_dtsg !== account?.token) return html;
    const confirmation = confirmations[form.doc_id ?? ""];
    if (confirmation)
      return json({
        data: confirmation(JSON.parse(form.variables ?? "").input),
      });
    const { after, ...variables } = JSON.parse(form.variables ?? "{}");
    const index =
      form.doc_id === firstPage && after === undefined
        ? 0
        : form.doc_id === nextPage && typeof after === "string"
          ? Number(after.replace("after-", ""))
          : undefined;
    if (
      index === undefined ||
      JSON.stringify(variables) !== '{"collection_types":["MEDIA"],"first":50}'
    )
      return json({
        errors: [{ message: "fixture error", severity: "CRITICAL" }],
      });
    return json(collectionsAnswer(collections, index));
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.test");
    const send = (answer: Canned) =>
      response
        .writeHead(answer.status ?? 200, {
          ...(answer.type && { "content-type": answer.type }),
          ...(answer.location && { location: answer.location }),
        })
        .end(answer.body);
    if (url.pathname === "/") {
      homeRequests.push(request.headers);
      return send(homePage(request));
    }
    const form = Object.fromEntries(new URLSearchParams(await text(request)));
    const query = Object.fromEntries(url.searchParams);
    dataRequests.push({
      method: request.method,
      path: url.pathname,
      query,
      headers: request.headers,
      form,
      at: performance.now(),
    });
    const answer = answers.shift() ?? everyAnswer;
    if (answer === "hang") return;
    if (answer === "drop") return request.socket.destroy();
    if (answer) return send(answer);
    send(
      url.pathname === "/api/graphql"
        ? graphql(request, form)
        : rest(request, url.pathname, query.max_id),
    );
  });
  const { url, close } = await listen(server);
  return {
    url,
    close,
    homeRequests,
    dataRequests,
    answers,
    contents,
    get writes() {
      return dataRequests
        .filter(({ form }) => Object.hasOwn(confirmations, form.doc_id ?? ""))
        .map(({ form, at }) => ({
          doc_id: form.doc_id,
          variables: JSON.parse(form.variables ?? ""),
          at,
        }));
    },
    set account(value: Account | undefined) {
      account = value;
    },
    set saved(value: string[][]) {
      saved = value;
    },
    set collections(value: Collection[][]) {
      collections = value;
    },
    set everyAnswer(value: Canned | "hang" | "drop") {
      everyAnswer = value;
    },
    set home(value: Canned) {
      home = value;
    },
  };
}
