import { acquireSession } from "./auth/cdp.ts";
import { SessionProvider } from "./auth/session.ts";
import { readCdpUrl } from "./config.ts";
import { InstagramClient } from "./instagram/client.ts";

export type Sessions = SessionProvider<
  Omit<InstagramClient, "mutate">,
  InstagramClient
>;

export function createSessions(
  options: { cdpUrl?: URL; origin?: URL } = {},
): Sessions {
  const origin = options.origin ?? new URL("https://www.instagram.com");
  return new SessionProvider(async (signal) =>
    InstagramClient.connect(
      await acquireSession(options.cdpUrl ?? readCdpUrl(), signal),
      origin,
      signal,
    ),
  );
}
