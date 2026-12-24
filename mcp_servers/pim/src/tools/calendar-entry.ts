import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";

const xml = { "content-type": "application/xml", depth: "1" };
const calendarsQuery =
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';
const entryQuery = (component: string, uid: string) =>
  `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${component}"><c:prop-filter name="UID"><c:text-match>${inXml(uid)}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

const inXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const foundPaths = (multistatus: string) =>
  [...multistatus.matchAll(/<D:href>([^<]+)<\/D:href>\s*<D:propstat>/g)].map(
    ([, path]) => path!.replaceAll("&amp;", "&"),
  );

const plainPath = (path: string) => decodeURIComponent(path).replace(/\/$/, "");

const uidOf = (text: string) =>
  /^UID:(.*)$/m
    .exec(text.replaceAll(/\r?\n[ \t]/g, ""))?.[1]
    ?.trimEnd()
    .replaceAll(/\\(.)/g, "$1");

/** The calendar files with this UID. Each calendar can hold one. */
export async function* findFiles(
  jmap: Jmap,
  signal: AbortSignal,
  component: "VEVENT" | "VTODO",
  uid: string,
) {
  const home = `/dav/cal/${encodeURIComponent(await jmap.username(signal))}/`;
  const calendars = await jmap.dav("PROPFIND", home, signal, {
    headers: xml,
    body: calendarsQuery,
  });
  if (!calendars.ok) throw new SafeError("UPSTREAM_UNAVAILABLE");
  for (const calendar of foundPaths(calendars.text)) {
    if (plainPath(calendar) === plainPath(home)) continue;
    const query = await jmap.dav("REPORT", calendar, signal, {
      headers: xml,
      body: entryQuery(component, uid),
    });
    if (!query.ok) throw new SafeError("UPSTREAM_UNAVAILABLE");
    for (const path of foundPaths(query.text)) {
      const { ok, etag, text } = await jmap.dav("GET", path, signal);
      if (!ok || !etag) throw new SafeError("UPSTREAM_UNAVAILABLE");
      if (uidOf(text) === uid) yield { path, etag, text };
    }
  }
}
