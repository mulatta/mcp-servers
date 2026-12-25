import { describe, expect, test } from "vitest";
import {
  ConfigError,
  readServer,
  readTimeZone,
  readTools,
  readTransport,
} from "../../src/config.ts";

const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof ConfigError ? error.code : "other";
  }
  return "none";
};

describe("server configuration", () => {
  const account = {
    PIM_USERNAME: "tester",
    PIM_PASSWORD_FILE: "/run/credentials/pim/password",
  };

  test("reads the origin, the login name and the password file", () => {
    expect(
      readServer({ PIM_SERVER_URL: "https://mail.example.test", ...account }),
    ).toEqual({
      origin: "https://mail.example.test",
      username: "tester",
      passwordFile: "/run/credentials/pim/password",
    });
  });

  test("refuses a missing or unusable login name or password file", () => {
    const url = { PIM_SERVER_URL: "https://mail.example.test" };
    for (const env of [
      { ...url, PIM_PASSWORD_FILE: "/p" },
      { ...url, PIM_USERNAME: "tester" },
      // Basic authentication splits the login name at the first colon.
      { ...url, PIM_USERNAME: "a:b", PIM_PASSWORD_FILE: "/p" },
      { ...url, PIM_USERNAME: "a\nb", PIM_PASSWORD_FILE: "/p" },
      { ...url, PIM_USERNAME: "x".repeat(257), PIM_PASSWORD_FILE: "/p" },
    ])
      expect(code(() => readServer(env))).toBe("INVALID_ACCOUNT");
  });

  test("accepts only a bare HTTPS origin, or HTTP on loopback", () => {
    for (const url of [
      "",
      "ftp://mail.example.test",
      "http://mail.example.test",
      "https://user:pw@mail.example.test",
      "https://mail.example.test/jmap",
      "https://mail.example.test/?a=1",
    ])
      expect(code(() => readServer({ PIM_SERVER_URL: url, ...account }))).toBe(
        "INVALID_SERVER",
      );
    expect(
      readServer({ PIM_SERVER_URL: "http://127.0.0.1:8080", ...account })
        .origin,
    ).toBe("http://127.0.0.1:8080");
    expect(
      readServer({ PIM_SERVER_URL: "http://localhost:8080/", ...account })
        .origin,
    ).toBe("http://localhost:8080");
  });
});

describe("allowed tools", () => {
  const names = (value: string) =>
    readTools({ PIM_TOOLS: value }).map((tool) => tool.name);

  test("named tools are allowed exactly, reads included", () => {
    expect(names("pim_send_draft")).toEqual(["pim_send_draft"]);
    expect(names("pim_get_email, pim_move_emails")).toEqual([
      "pim_get_email",
      "pim_move_emails",
    ]);
  });

  test("an empty setting is the same as none", () => {
    expect(readTools({ PIM_TOOLS: "" })).toEqual(readTools({}));
  });

  test("unknown, empty or repeated names refuse to start", () => {
    for (const value of [
      "pim_send_mail",
      "all",
      "pim_get_*",
      "sieve",
      " ",
      "pim_get_email,",
      "pim_get_email,,pim_get_thread",
      "pim_get_email,pim_get_email",
    ])
      expect(code(() => names(value))).toBe("INVALID_TOOLS");
  });
});

describe("time zone of the person", () => {
  test("is one that the tools take, or none", () => {
    expect(readTimeZone({ PIM_TIME_ZONE: "asia/seoul" })).toBe("Asia/Seoul");
    expect(readTimeZone({})).toBeUndefined();
    expect(readTimeZone({ PIM_TIME_ZONE: "" })).toBeUndefined();
  });

  test("refuses to start with any other", () => {
    for (const value of ["+09:00", "PST", "Asia/Nowhere", " Asia/Seoul"])
      expect(code(() => readTimeZone({ PIM_TIME_ZONE: value }))).toBe(
        "INVALID_TIME_ZONE",
      );
  });
});

describe("transport", () => {
  test("defaults to stdio", () => {
    expect(readTransport({})).toEqual({ kind: "stdio" });
  });

  test("HTTP needs a port and a token file", () => {
    expect(
      readTransport({
        PIM_TRANSPORT: "http",
        PIM_HTTP_PORT: "8766",
        PIM_HTTP_TOKEN_FILE: "/run/token",
      }),
    ).toEqual({
      kind: "http",
      hostname: "127.0.0.1",
      port: 8766,
      tokenFile: "/run/token",
      allowedHosts: ["localhost", "127.0.0.1"],
    });
    expect(code(() => readTransport({ PIM_TRANSPORT: "http" }))).toBe(
      "INVALID_HTTP_CONFIG",
    );
    expect(code(() => readTransport({ PIM_TRANSPORT: "ws" }))).toBe(
      "INVALID_TRANSPORT",
    );
  });
});
