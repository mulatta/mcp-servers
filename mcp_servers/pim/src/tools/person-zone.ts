import type { Settings } from "./define.ts";

/** What a description says about an input time_zone that falls back to the setting. */
export const zoneNote = ({ timeZone }: Settings, unless = "") =>
  timeZone
    ? `time_zone is an IANA time zone. Leave it out for the time zone in which the person lives, which is ${timeZone}, and give it only when the person is elsewhere.`
    : `time_zone is the IANA time zone in which the person lives, such as Asia/Seoul. This server has no default for it, so it is required${unless}.`;

export const zoneRule =
  "Give time_zone, the time zone in which the person lives. The operator can set a default in PIM_TIME_ZONE";
