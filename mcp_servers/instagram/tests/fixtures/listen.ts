import type { Server } from "node:http";

export async function listen(server: Server) {
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The fixture has no TCP port.");
  return {
    url: new URL(`http://127.0.0.1:${address.port}`),
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
