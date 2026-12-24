import type { MethodCall } from "./stalwart.ts";

const boxes = [
  { id: "inbox", role: "inbox" },
  { id: "drafts", role: "drafts" },
  { id: "sent", role: "sent" },
  { id: "trash", role: "trash" },
  { id: "junk", role: "junk" },
];
const identities = [{ id: "i1", name: "Tester", email: "tester@example.test" }];

export type Email = Record<string, unknown> & { id: string };
export type Answers = Record<
  string,
  (args: Record<string, unknown>) => Record<string, unknown>[]
>;
export function mailServer(
  writes: Answers,
  mail: { state: string; emails: Email[] },
) {
  return (requestCalls: MethodCall[]) =>
    requestCalls.flatMap(([name, args, id]): MethodCall[] => {
      if (name === "Mailbox/get") return [[name, { list: boxes }, id]];
      if (name === "Identity/get")
        return [[name, { list: identities, notFound: [] }, id]];
      if (name === "Mailbox/query") {
        const { role } = args.filter as { role: string };
        const found = boxes.filter((box) => box.role === role);
        return [[name, { ids: found.map((box) => box.id) }, id]];
      }
      if (name === "Email/query") {
        const { id: wanted } = args.filter as { id: string[] };
        const ids = mail.emails.map((email) => email.id);
        return [[name, { ids: ids.filter((x) => wanted.includes(x)) }, id]];
      }
      if (name === "Email/get") {
        const ids = args.ids as string[];
        const properties = ["id", ...(args.properties as string[])];
        const known = mail.emails
          .filter((email) => ids.includes(email.id))
          .map((email) =>
            Object.fromEntries(
              Object.entries(email).filter(([key]) => properties.includes(key)),
            ),
          );
        return [
          [
            name,
            {
              state: mail.state,
              list: known,
              notFound: ids.filter((x) => !known.some((e) => e.id === x)),
            },
            id,
          ],
        ];
      }
      if (
        name === "EmailSubmission/get" &&
        !requestCalls.some(
          ([method, args]) =>
            method === "EmailSubmission/set" &&
            writes[method]?.(args)[0]?.created,
        )
      )
        return [["error", { type: "invalidResultReference" }, id]];
      const answers = writes[name];
      if (!answers) return [["error", { type: "unknownMethod" }, id]];
      return answers(args).map((answer, index): MethodCall => [
        index === 0 ? name : "Email/set",
        answer,
        id,
      ]);
    });
}

export class Mail {
  emails: Email[];
  interfere: (write: "create" | "destroy") => void = () => {};
  refuse: (write: "create" | "destroy") => Record<string, unknown> | undefined =
    () => undefined;
  private changes = 1;

  constructor(...emails: Email[]) {
    this.emails = emails;
  }
  get state() {
    return `m${this.changes}`;
  }
  get ids() {
    return this.emails.map((email) => email.id);
  }
  email(id: string) {
    return this.emails.find((email) => email.id === id)!;
  }
  arrive() {
    this.emails.push({ id: `mail${++this.changes}` });
  }
  change(id: string, change: Record<string, unknown>) {
    this.emails = this.emails.map((email) =>
      email.id === id ? { ...email, ...change } : email,
    );
    this.changes++;
  }

  handle = (requestCalls: MethodCall[]): MethodCall[] => {
    const read = mailServer({}, this);
    return requestCalls.flatMap((call) =>
      call[0] === "Email/set"
        ? [this.set(call[1] as Record<string, any>, call[2])]
        : read([call]),
    );
  };

  private set(args: Record<string, any>, id: string): MethodCall {
    this.interfere(args.create ? "create" : "destroy");
    if (args.ifInState !== undefined && args.ifInState !== this.state)
      return ["error", { type: "stateMismatch" }, id];
    const answer: Record<string, unknown> = { oldState: this.state };
    if (args.create) {
      const refusal = this.refuse("create");
      const stored = {
        id: `new${String.fromCharCode(97 + this.changes)}`,
        ...args.create.draft,
      };
      if (!refusal) {
        this.emails.push(stored);
        this.changes++;
      }
      Object.assign(
        answer,
        refusal ?? { created: { draft: { id: stored.id } } },
      );
    }
    if (args.destroy) {
      const refusal = this.refuse("destroy");
      const destroyed = this.ids.filter((id) => args.destroy.includes(id));
      const missing = args.destroy.filter((id: string) => !this.email(id));
      if (!refusal) {
        this.emails = this.emails.filter(({ id }) => !destroyed.includes(id));
        this.changes++;
      }
      Object.assign(
        answer,
        refusal ?? {
          destroyed,
          notDestroyed: Object.fromEntries(
            missing.map((id: string) => [id, { type: "notFound" }]),
          ),
        },
      );
    }
    return ["Email/set", { ...answer, newState: this.state }, id];
  }
}
