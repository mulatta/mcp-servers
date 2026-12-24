import type { JmapHandler, MethodCall } from "./stalwart.ts";

type Card = { id: string } & Record<string, unknown>;

// Stalwart shows vCard only when a request names it.
function shown(card: Card, properties: unknown) {
  const { vCard, ...rest } = card;
  if (!Array.isArray(properties)) return rest;
  return Object.fromEntries(
    Object.entries(card).filter(([name]) => properties.includes(name)),
  );
}

type Filter = {
  operator?: string;
  conditions?: Filter[];
  uid?: string;
};
interface Holding {
  cards: Card[];
  maxResults?: number;
  state?: (query: number) => string;
}

/** A JMAP handler that holds these cards and accepts writes. */
export const contactCards = (...cards: Card[]): JmapHandler =>
  contactStore({ cards });

export const contactStore = ({
  cards,
  maxResults = 5000,
  state = () => "s1",
}: Holding): JmapHandler => {
  let queries = 0;
  const matches = (card: Card, filter: Filter): boolean =>
    filter.conditions
      ? filter.conditions[filter.operator === "OR" ? "some" : "every"]((one) =>
          matches(card, one),
        )
      : card.uid === filter.uid;
  const query = (args: Record<string, unknown>) => {
    const found = cards.filter((card) => matches(card, args.filter as Filter));
    const position = (args.position as number | undefined) ?? 0;
    const limit = Math.min(args.limit as number, maxResults);
    return {
      ids: found.slice(position, position + limit).map((card) => card.id),
      position,
      total: found.length,
      queryState: state(++queries),
      ...(found.length > limit ? { limit } : {}),
    };
  };
  return (calls) => {
    const answers: MethodCall[] = [];
    for (const [name, args, id] of calls) {
      const reference = args["#ids"] as { resultOf: string } | undefined;
      const wanted = (args.ids ??
        answers.find(([, , call]) => call === reference?.resultOf)?.[1]
          .ids) as string[];
      const list = cards.filter((card) => wanted?.includes(card.id));
      const update = Object.keys((args.update ?? {}) as object);
      const ids = cards.map((card) => card.id);
      answers.push([
        name,
        name === "ContactCard/get"
          ? {
              list: list.map((card) => shown(card, args.properties)),
              notFound: wanted.filter((one) => !ids.includes(one)),
            }
          : name === "ContactCard/query"
            ? query(args)
            : {
                ...(args.create ? { created: { new: { id: "k9" } } } : {}),
                updated: Object.fromEntries(update.map((one) => [one, null])),
              },
        id,
      ]);
    }
    return answers;
  };
};
