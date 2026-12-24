import type { MethodCall } from "./stalwart.ts";

interface Script {
  id: string;
  name: string;
  source: string;
}
interface Reply {
  fromDate: string | null;
  toDate: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
}
type Args = Record<string, any>;

export const replyScriptId = "r1";

// Stalwart 0.15: activating a script keeps the state, and a reply set without isEnabled turns off.
export class Filters {
  scripts: Script[];
  active: string | null;
  reply: Reply | undefined;
  interfere: () => void = () => {};
  private state = 1;
  private uploaded = "";

  constructor(
    initial: {
      scripts?: Script[];
      active?: string;
      reply?: Partial<Reply>;
    } = {},
  ) {
    this.scripts = initial.scripts ?? [];
    this.active = initial.active ?? null;
    if (initial.reply) this.setReply(initial.reply);
  }

  setReply(change: Partial<Reply>) {
    this.reply = {
      fromDate: null,
      toDate: null,
      subject: null,
      textBody: null,
      htmlBody: null,
      ...this.reply,
      ...change,
    };
    if (!this.scripts.some((script) => script.id === replyScriptId))
      this.scripts.push({ id: replyScriptId, name: "vacation", source: "" });
    this.state++;
  }

  source(id: string) {
    return this.scripts.find((script) => script.id === id)?.source;
  }

  handle = (calls: MethodCall[]): MethodCall[] => {
    if (calls.some(([name]) => name.endsWith("/set"))) this.interfere();
    return calls.map(([name, args, id]) => {
      const stale =
        args.ifInState !== undefined && args.ifInState !== `s${this.state}`;
      return stale
        ? ["error", { type: "stateMismatch" }, id]
        : [name, this.answer(name, args), id];
    });
  };

  private answer(name: string, args: Args): Args {
    const state = `s${this.state}`;
    switch (name) {
      case "SieveScript/get": {
        const wanted: string[] =
          args.ids ?? this.scripts.map((script) => script.id);
        const found = this.scripts.filter(({ id }) => wanted.includes(id));
        return {
          state,
          list: found.map(({ id, name }) => ({
            id,
            name,
            blobId: `b-${id}`,
            isActive: id === this.active,
          })),
          notFound: wanted.filter((id) => this.source(id) === undefined),
        };
      }
      case "Blob/get":
        return {
          list: (args.ids as string[]).map((id) => ({
            id,
            "data:asBase64": Buffer.from(
              this.source(id.slice(2)) ?? "",
            ).toString("base64"),
          })),
          notFound: [],
        };
      case "Blob/upload":
        this.uploaded = args.create.script.data[0]["data:asText"];
        return { created: { script: { id: "upload" } } };
      case "SieveScript/set":
        return this.setScripts(args);
      case "VacationResponse/get":
        return this.reply
          ? {
              state,
              list: [
                {
                  id: "singleton",
                  isEnabled: this.active === replyScriptId,
                  ...this.reply,
                },
              ],
              notFound: [],
            }
          : { state, list: [], notFound: ["singleton"] };
      case "VacationResponse/set": {
        const { isEnabled, ...change } = args.update.singleton;
        this.setReply(change);
        if (isEnabled) this.active = replyScriptId;
        else if (this.active === replyScriptId) this.active = null;
        return { updated: { singleton: null } };
      }
      default:
        throw new Error(`no answer for ${name}`);
    }
  }

  private setScripts(args: Args): Args {
    const answer: Args = {};
    for (const [key, { name }] of Object.entries<Args>(args.create ?? {})) {
      const id = `new${this.scripts.length}`;
      this.scripts.push({ id, name, source: this.uploaded });
      this.state++;
      answer.created = { [key]: { id } };
    }
    for (const [id, { name }] of Object.entries<Args>(args.update ?? {})) {
      const script = this.scripts.find((script) => script.id === id)!;
      Object.assign(script, { name, source: this.uploaded });
      this.state++;
      answer.updated = { [id]: { blobId: `b-${id}` } };
    }
    for (const id of args.destroy ?? []) {
      if (id === this.active)
        return { notDestroyed: { [id]: { type: "scriptIsActive" } } };
      this.scripts = this.scripts.filter((script) => script.id !== id);
      this.state++;
      answer.destroyed = [id];
    }
    if (args.onSuccessActivateScript)
      this.active = args.onSuccessActivateScript;
    else if (args.onSuccessDeactivateScript) this.active = null;
    return answer;
  }
}
