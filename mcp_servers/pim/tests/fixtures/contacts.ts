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

/** A JMAP handler that holds these cards and accepts writes. */
export const contactCards =
  (...cards: Card[]): JmapHandler =>
  (calls) =>
    calls.map(([name, args, id]): MethodCall => {
      if (name === "ContactCard/get") {
        const wanted = args.ids as string[];
        const list = cards.filter((card) => wanted.includes(card.id));
        const ids = cards.map((card) => card.id);
        return [
          name,
          {
            list: list.map((card) => shown(card, args.properties)),
            notFound: wanted.filter((one) => !ids.includes(one)),
          },
          id,
        ];
      }
      const update = Object.keys((args.update ?? {}) as object);
      return [
        name,
        {
          ...(args.create ? { created: { new: { id: "k9" } } } : {}),
          updated: Object.fromEntries(update.map((one) => [one, null])),
        },
        id,
      ];
    });
