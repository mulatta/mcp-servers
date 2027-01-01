import { serve as listen } from "@hono/node-server";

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
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no TCP port.");
  return {
    port: address.port,
    async stop() {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      if ("closeAllConnections" in server) server.closeAllConnections();
      await closed;
    },
  };
}
