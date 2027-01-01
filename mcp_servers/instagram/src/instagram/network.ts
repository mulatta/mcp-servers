export type Outgoing = {
  method: "GET" | "POST";
  path:
    | "/"
    | "/api/graphql"
    | `/api/v1/feed/saved/posts/${string}`
    | `/api/v1/feed/collection/${string}/posts/${string}`;
  headers: Record<string, string>;
  body?: string;
};
export type Answer = {
  status: number;
  contentType: string;
  location: string;
  body: string;
};

// Node's fetch resends a string body after a 421, but cannot resend a stream.
const unrepeatable = (body: string, headers: Outgoing["headers"]) => ({
  body: new Blob([body]).stream(),
  duplex: "half",
  headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
});

export async function send(
  origin: URL,
  { path, body, ...init }: Outgoing,
  signal: AbortSignal,
): Promise<Answer> {
  const response = await fetch(new URL(path, origin), {
    ...init,
    ...(body !== undefined && unrepeatable(body, init.headers)),
    signal,
    redirect: "manual",
  });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    location: response.headers.get("location") ?? "",
    body: await response.text(),
  };
}
