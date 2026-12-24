import { z } from "zod";
import type { Item } from "./youtube/normalize.ts";

const text = z.string().trim().min(1).max(200).optional();
const seconds = z.number().int().min(0).optional();
export const filterFields = {
  title_contains: text,
  channel_name_contains: text,
  min_duration_seconds: seconds,
  max_duration_seconds: seconds,
};
export type VideoFilter = z.output<z.ZodObject<typeof filterFields>>;

export function boundsInOrder(filter: VideoFilter): boolean {
  return (
    (filter.min_duration_seconds ?? 0) <=
    (filter.max_duration_seconds ?? Infinity)
  );
}

export function activeFilter(filter: VideoFilter): VideoFilter | null {
  return Object.values(filter).some((wanted) => wanted !== undefined)
    ? filter
    : null;
}

export function matches(filter: VideoFilter, item: Item): boolean {
  const {
    title_contains: title,
    channel_name_contains: channel,
    min_duration_seconds: min,
    max_duration_seconds: max,
    ...unchecked
  } = filter;
  unchecked satisfies Record<string, never>;
  if (!("duration_seconds" in item)) return false;
  const length = item.duration_seconds;
  return (
    (title === undefined || contains(item.title, title)) &&
    (channel === undefined || contains(item.channel_name, channel)) &&
    (min === undefined || (length !== null && length >= min)) &&
    (max === undefined || (length !== null && length <= max))
  );
}

function contains(value: string | null, wanted: string): boolean {
  return value !== null && fold(value).includes(fold(wanted));
}

// NFKC would join the separate jamo of "ㅋㅠ" into "큐".
function fold(value: string): string {
  return value
    .replace(/[^\u3131-\u318e]+/g, (run) => run.normalize("NFKC"))
    .toLowerCase()
    .toUpperCase();
}
