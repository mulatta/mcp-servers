import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Answer } from "./network.ts";

export type Reply =
  | { kind: "data"; data: unknown }
  | { kind: "html"; body: string }
  | { kind: "login" }
  | { kind: "challenge" }
  | { kind: "rate_limited" }
  | { kind: "rejected" }
  | { kind: "unavailable" };

const verdict = z.object({
  status: z.unknown().optional(),
  message: z.unknown().optional(),
  errors: z.unknown().optional(),
});

function redirected(location: string): Reply {
  const path = URL.parse(location, "https://www.instagram.com")?.pathname ?? "";
  return /^\/(challenge|checkpoint)(\/|$)/.test(path)
    ? { kind: "challenge" }
    : { kind: "login" };
}

function refused(status: number, message: unknown): Reply {
  if (message === "challenge_required" || message === "checkpoint_required")
    return { kind: "challenge" };
  if (typeof message === "string" && /wait a few minutes/i.test(message))
    return { kind: "rate_limited" };
  if (message === "login_required" || status === 401) return { kind: "login" };
  return { kind: "rejected" };
}

export function readReply(answer: Answer): Reply {
  const { status, body } = answer;
  if (status === 429) return { kind: "rate_limited" };
  if (status >= 500) return { kind: "unavailable" };
  if (status >= 300 && status < 400) return redirected(answer.location);
  if (answer.contentType.startsWith("text/html"))
    return status < 300 ? { kind: "html", body } : refused(status, undefined);
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return refused(status, undefined);
  }
  const parsed = verdict.safeParse(data);
  if (!parsed.success) return { kind: "rejected" };
  if (status >= 400 || parsed.data.status === "fail")
    return refused(status, parsed.data.message);
  if (parsed.data.errors !== undefined) return { kind: "rejected" };
  return { kind: "data", data };
}

export function unexpected(reply: Reply): SafeError {
  switch (reply.kind) {
    case "html":
    case "login":
      return new SafeError("AUTH_REQUIRED");
    case "challenge":
      return new SafeError("UPSTREAM_BLOCKED");
    case "rate_limited":
      return new SafeError("RATE_LIMITED");
    case "data":
    case "rejected":
      return new SafeError("UPSTREAM_CHANGED");
    case "unavailable":
      return new SafeError("UPSTREAM_UNAVAILABLE");
  }
}
