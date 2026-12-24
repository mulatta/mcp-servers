import { expect, test } from "vitest";
import { cdpFixture } from "../fixtures/cdp.ts";
import { spawnNode } from "../fixtures/spawn.ts";

test("live command without explicit opt-in makes no browser requests", async () => {
  const browser = await cdpFixture({ noPage: true });
  try {
    const child = spawnNode(
      [new URL("../integration/live.ts", import.meta.url).pathname],
      {
        env: {
          ...process.env,
          YOUTUBE_LIVE_READONLY: "",
          YOUTUBE_CDP_URL: browser.url,
        },
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout,
      child.stderr,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("disabled");
    expect(browser.discoveries).toBe(0);
    expect(browser.connections).toBe(0);
  } finally {
    browser.close();
  }
});
