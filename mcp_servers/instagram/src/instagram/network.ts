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

export async function send(
  origin: URL,
  { path, ...init }: Outgoing,
  signal: AbortSignal,
): Promise<Answer> {
  const response = await fetch(new URL(path, origin), {
    ...init,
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
