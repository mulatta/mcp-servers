import { request } from "node:http";
import { text } from "node:stream/consumers";
import { expect, onTestFinished, test } from "vitest";
import { startHttp } from "../../src/http.ts";
import { post } from "../fixtures/instagram.ts";
import { connect } from "../fixtures/mcp.ts";

const token = "fixture-http-token-0123456789abcdef";

async function serve(options?: Parameters<typeof connect>[0]) {
  const f = await connect(options);
  f.instagram.saved = [[post("1")]];
  const http = await startHttp(f.reader, {
    hostname: "127.0.0.1",
    port: 0,
    token,
    allowedHosts: ["127.0.0.1"],
    logger: f.diagnostics.logger,
    writes: f.writes,
  });
  onTestFinished(() => http.stop());
  const send = (
    headers: Record<string, string>,
    {
      method = "POST",
      path = "/mcp",
      params = { name: "instagram_list_saved", arguments: {} },
    }: { method?: string; path?: string; params?: object } = {},
  ) =>
    new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        request(
          {
            host: http.url.hostname,
            port: http.url.port,
            method,
            path,
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...headers,
            },
          },
          (response) => {
            text(response).then(
              (body) => resolve({ status: response.statusCode, body }),
              reject,
            );
          },
        )
          .on("error", reject)
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params,
            }),
          );
      },
    );
  return { ...f, send };
}

const authorization = `Bearer ${token}`;

test("a client with the token reads saved posts", async () => {
  const f = await serve();
  const { status, body } = await f.send({ authorization });
  expect(status).toBe(200);
  expect(JSON.parse(body).result.structuredContent).toMatchObject({
    items: [{ media_id: "1" }],
  });
});

test("HTTP clients write only in an enabled group", async () => {
  const params = {
    name: "instagram_save_posts",
    arguments: { media_ids: ["1"] },
  };
  const closed = await serve();
  const refused = await closed.send({ authorization }, { params });
  expect(JSON.parse(refused.body).result.isError).toBe(true);
  expect(closed.instagram.writes).toHaveLength(0);
  const open = await serve({ writes: ["save"] });
  const { body } = await open.send({ authorization }, { params });
  expect(JSON.parse(body).result.structuredContent).toMatchObject({
    items: [{ media_id: "1", outcome: "done" }],
  });
});

test("a missing or wrong token is refused before Instagram is asked", async () => {
  const f = await serve();
  for (const headers of [
    {},
    { authorization: token },
    { authorization: "Bearer " },
    { authorization: `${authorization}x` },
    { authorization: authorization.slice(0, -1) },
  ]) {
    const { status, body } = await f.send(headers);
    expect(status).toBe(401);
    expect(body).toBe("");
  }
  expect(f.instagram.homeRequests).toHaveLength(0);
  const log = JSON.stringify(await f.diagnostics.finish());
  expect(log).toContain("http.rejected");
  expect(log).not.toContain("fixture-http-token");
});

test("a foreign Host is refused even with the token", async () => {
  const f = await serve();
  const { status } = await f.send({ authorization, host: "attacker.example" });
  expect(status).toBe(403);
  expect(f.instagram.homeRequests).toHaveLength(0);
});

test("other paths and methods are refused", async () => {
  const f = await serve();
  expect((await f.send({ authorization }, { path: "/mcp/" })).status).toBe(404);
  expect((await f.send({ authorization }, { method: "PUT" })).status).toBe(405);
  expect(f.instagram.homeRequests).toHaveLength(0);
});

test("a weak token or an empty Host list refuses to start", async () => {
  const f = await connect();
  const options = { hostname: "127.0.0.1", port: 0, logger: undefined };
  await expect(
    startHttp(f.reader, {
      ...options,
      token: "x".repeat(31),
      allowedHosts: ["127.0.0.1"],
    }),
  ).rejects.toThrow();
  await expect(
    startHttp(f.reader, { ...options, token, allowedHosts: [] }),
  ).rejects.toThrow();
});
