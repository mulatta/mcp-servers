import { isDeepStrictEqual } from "node:util";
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

const threadsOf = (emails: Email[], ids: string[]) =>
  ids.map((id) => ({
    id,
    emailIds: emails
      .filter((email) => email.threadId === id)
      .map((email) => email.id),
  }));

function withIds(args: Record<string, any>, answers: MethodCall[]) {
  const reference = args["#ids"];
  if (!reference) return args;
  const [, source] = answers.find(([, , id]) => id === reference.resultOf)!;
  const key = reference.path.split("/").at(-1);
  const list = source.list as Record<string, string | string[]>[];
  return { ...args, ids: [...new Set(list.flatMap((item) => item[key]!))] };
}

type Write = "create" | "update" | "destroy";
type Patch = Record<string, unknown>;

export class Mail {
  emails: Email[];
  submitted: string[] = [];
  uploads: Record<string, { type: string; bytes: Buffer }> = {};
  deliveryStatus: Record<string, unknown> = {};
  interfere: (write: Write) => void = () => {};
  betweenCheckAndWrite: (write: Write) => void = () => {};
  refuse: (
    write: Write,
    args: Record<string, any>,
  ) => Record<string, unknown> | undefined = () => undefined;
  replacedAnswers: Answers = {};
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
    const made: Record<string, string> = {};
    const answered: MethodCall[] = [];
    for (const [name, args, id] of requestCalls)
      answered.push(
        ...this.answer([name, withIds(args, answered), id], made, read),
      );
    return answered;
  };

  private answer(
    call: MethodCall,
    made: Record<string, string>,
    read: (requestCalls: MethodCall[]) => MethodCall[],
  ): MethodCall[] {
    const [name, args, id] = call as [string, Record<string, any>, string];
    const answers = this.replacedAnswers[name]?.(args);
    if (answers)
      return answers.map((answer, index) => [
        index === 0 ? name : "Email/set",
        answer,
        id,
      ]);
    if (name === "Blob/upload") return [[name, this.upload(args), id]];
    if (name === "Email/set") return [this.set(args, id, made)];
    if (name === "EmailSubmission/set") return this.submit(args, id, made);
    if (name === "EmailSubmission/get")
      return made.send
        ? [
            [
              name,
              {
                list: [{ deliveryStatus: this.deliveryStatus }],
                notFound: [],
              },
              id,
            ],
          ]
        : [["error", { type: "invalidResultReference" }, id]];
    if (name === "Thread/get")
      return [[name, { list: threadsOf(this.emails, args.ids) }, id]];
    return read([call]);
  }

  private upload({ create }: Record<string, any>) {
    const created = Object.entries(
      create as Record<
        string,
        { type: string; data: [{ "data:asBase64": string }] }
      >,
    ).map(([key, { type, data }]) => {
      const bytes = Buffer.from(data[0]["data:asBase64"], "base64");
      const id = `up${Object.keys(this.uploads).length + 1}`;
      this.uploads[id] = { type, bytes };
      return [key, { id, type, size: bytes.length }];
    });
    return { created: Object.fromEntries(created) };
  }

  private submit(
    args: Record<string, any>,
    id: string,
    made: Record<string, string>,
  ): MethodCall[] {
    const wanted: string = args.create.send.emailId;
    const emailId = wanted === "#draft" ? made.draft! : wanted;
    this.submitted.push(emailId);
    made.send = `s${this.submitted.length}`;
    const update = { [emailId]: args.onSuccessUpdateEmail["#send"] };
    return [
      ["EmailSubmission/set", { created: { send: { id: made.send } } }, id],
      this.set({ update }, id, made),
    ];
  }

  private patch(id: string, patch: Patch) {
    const old = this.email(id);
    const email = structuredClone(old) as Record<string, any>;
    for (const [pointer, value] of Object.entries(patch)) {
      const [property, key] = pointer.split("/") as [string, string];
      email[property] = { ...email[property] };
      if (value === null) delete email[property][key];
      else email[property][key] = value;
    }
    if (!isDeepStrictEqual(email, old)) this.change(id, email);
  }

  private set(
    args: Record<string, any>,
    id: string,
    made: Record<string, string>,
  ): MethodCall {
    const write = args.create ? "create" : args.update ? "update" : "destroy";
    this.interfere(write);
    if (args.ifInState !== undefined && args.ifInState !== this.state)
      return ["error", { type: "stateMismatch" }, id];
    const oldState = this.state;
    this.betweenCheckAndWrite(write);
    const before = this.state;
    const answer: Record<string, unknown> = { oldState };
    if (args.create) {
      const refusal = this.refuse("create", args);
      const stored = {
        id: `new${String.fromCharCode(97 + this.changes)}`,
        headers: [],
        ...args.create.draft,
      };
      if (!refusal) {
        this.emails.push(stored);
        this.changes++;
        made.draft = stored.id;
      }
      Object.assign(
        answer,
        refusal ?? { created: { draft: { id: stored.id } } },
      );
    }
    if (args.update) {
      const refusal = this.refuse("update", args);
      const updates = Object.entries(args.update as Record<string, Patch>);
      if (!refusal) for (const [id, patch] of updates) this.patch(id, patch);
      Object.assign(
        answer,
        refusal ?? {
          updated: Object.fromEntries(updates.map(([id]) => [id, null])),
        },
      );
    }
    if (args.destroy) {
      const refusal = this.refuse("destroy", args);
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
    // Stalwart answers with the state it checked when the call itself changed nothing.
    const newState = this.state === before ? oldState : this.state;
    return ["Email/set", { ...answer, newState }, id];
  }
}
