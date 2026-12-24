import { serve as listen } from "@hono/node-server";
import type { AddressInfo } from "node:net";

/** Serves a fetch-style handler over HTTP, once the port is bound. */
export async function serve(options: {
  hostname: string;
  port: number;
  fetch: (request: Request) => Response | Promise<Response>;
}) {
  const server = await new Promise<ReturnType<typeof listen>>(
    (resolve, reject) => {
      const listening = listen(
        { ...options, overrideGlobalObjects: false },
        () => resolve(listening),
      );
      listening.once("error", reject);
    },
  );
  return {
    port: (server.address() as AddressInfo).port,
    /** Stops listening and ends open connections. */
    async stop() {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      if ("closeAllConnections" in server) server.closeAllConnections();
      await closed;
    },
  };
}
