import { username, type FakeStalwart } from "./stalwart.ts";

const home = `/dav/cal/${username}/`;
const xml = (responses: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:" xmlns:A="urn:ietf:params:xml:ns:caldav">${responses}</D:multistatus>`,
    { status: 207 },
  );
const ok = (href: string, prop: string) =>
  `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${prop}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
const collection = "<D:resourcetype><D:collection/></D:resourcetype>";

/** Two calendars; the stored entry, or the one that JMAP created last, is in the second one. More `files` are copies of it. */
export function serveCalendars(stalwart: FakeStalwart) {
  const files = new Map<string, string>();
  const requests: string[] = [];
  const state = {
    files,
    requests,
    etag: '"1"',
    path: `${home}work%20&%20home/NO07uqaq7j`,
    stored: undefined as { uid: string; "@type": string } | undefined,
  };
  const entry = () =>
    state.stored ??
    (
      stalwart.jmapRequests
        .flatMap(({ calls }) => calls)
        .findLast(([, args]) => args.create)![1].create as {
        new: { uid: string; "@type": string };
      }
    ).new;
  stalwart.dav = async (request, path) => {
    requests.push(`${request.method} ${path}`);
    const body = await request.text();
    const escaped = (href: string) => href.replaceAll("&", "&amp;");
    if (request.method === "PROPFIND")
      return xml(
        [home, `${home}default/`, `${home}work%20&%20home/`]
          .map((href) => ok(escaped(href), collection))
          .join(""),
      );
    if (request.method === "REPORT") {
      if (path === home) return new Response(null, { status: 405 });
      const { uid, "@type": type } = entry();
      const inside = [...new Set([state.path, ...files.keys()])].filter((one) =>
        one.startsWith(path),
      );
      const wanted =
        body.includes(`>${escaped(uid)}<`) &&
        body.includes(type === "Task" ? '"VTODO"' : '"VEVENT"');
      return xml(
        wanted && inside.length
          ? inside
              .map((one) =>
                ok(
                  escaped(one),
                  `<D:getetag>${state.etag.replaceAll('"', "&quot;")}</D:getetag>`,
                ),
              )
              .join("")
          : `<D:response><D:href>${escaped(path)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status><D:responsedescription>No resources found</D:responsedescription></D:response>`,
      );
    }
    if (request.method === "GET")
      return new Response(
        (
          files.get(path) ??
          "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:entry\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        ).replace("UID:entry", `UID:${entry().uid}`),
        { headers: { etag: state.etag } },
      );
    if (request.headers.get("if-match") !== '"1"')
      return new Response(null, { status: 412 });
    files.set(path, body);
    return new Response(null, { status: 204 });
  };
  return state;
}
