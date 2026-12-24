import { z } from "zod";
import { expect } from "./schema.ts";

export type Recipient =
  | { email: string; status: "queued" }
  | { email: string; status: "refused"; smtp_reply?: string };

const submission = z.object({
  list: z.tuple([
    z.object({
      deliveryStatus: z.record(
        z.string(),
        z.object({
          delivered: z.enum(["queued", "yes", "no", "unknown"]),
          smtpReply: z.string(),
        }),
      ),
    }),
  ]),
});
export type Deliveries = z.infer<
  typeof submission
>["list"][0]["deliveryStatus"];

export const deliveriesOf = (answer: unknown): Deliveries =>
  expect(submission, answer).list[0].deliveryStatus;

export const nobodyAccepted = (deliveries: Deliveries) =>
  Object.values(deliveries).every(({ delivered }) => delivered === "no");

// Stalwart reports addresses in lower case and without spaces.
export const reported = (email: string) =>
  Array.from(email.replace(/\p{White_Space}/gu, ""), (letter) =>
    letter.toLowerCase(),
  ).join("");

// Stalwart leaves an address that it drops as invalid out of deliveryStatus.
export function recipientsOf(
  emails: string[],
  deliveries: Deliveries,
): Recipient[] {
  const keys = emails.map(reported);
  const unique = emails.filter(
    (_, index) => keys.indexOf(keys[index]!) === index,
  );
  return unique.map((email) => {
    const delivery = deliveries[reported(email)];
    if (!delivery) return { email, status: "refused" };
    return delivery.delivered === "no"
      ? { email, status: "refused", smtp_reply: delivery.smtpReply }
      : { email, status: "queued" };
  });
}
