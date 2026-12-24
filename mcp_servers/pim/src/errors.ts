import type { Recipient } from "./tools/recipients.ts";

const messages = {
  AUTH_REQUIRED:
    "The mail server refused this server's password; it may have been revoked. The operator must issue a new one and restart the server.",
  NOT_FOUND:
    "The requested item does not exist or is not visible to this account. The ID of another kind of item, such as a thread_id for an email, does not count. The server gives an email a new ID when it joins two conversations, so search again if the ID is from an earlier result.",
  RESULT_TOO_LARGE:
    "The result would have details.size bytes, and clients take at most details.limit in one answer, so nothing of it is returned. For pim_get_email, leave include_html out or give max_body_bytes. For another tool, ask for less. What does not fit has to be opened in another client.",
  NOT_AN_ATTACHMENT:
    "The email has no attachment with this blob_id. Take blob_id from the attachments that pim_get_email lists for the same email. Nothing was changed.",
  ATTACHMENT_TOO_LARGE:
    "The attachment is larger than max_bytes, or than this server returns, so nothing of it is returned. details.size is its size in bytes. Call again with a max_bytes of at least that size. When it is above details.limit, this server cannot return it, and the account's owner has to open it in a mail client.",
  INVALID_REQUEST: "The mail server rejected the request as invalid.",
  CURSOR_INVALID: "Cursor does not match this request.",
  PARTICIPANTS_REFUSED:
    "Events and tasks with participants are not changed or deleted: this server sends no scheduling messages, so the other people would keep the old version. Nothing was changed.",
  OCCURRENCE_REFUSED:
    "The ID names one occurrence of a recurring event or task, which cannot be written alone. Pass the ID of the whole series instead: the base_event_id of an event, or the task_id from pim_get_task. Nothing was changed.",
  ALL_DAY_REFUSED:
    "An all-day event starts at T00:00:00, lasts whole days and has no time_zone, and this change would break that. Give a start and a duration that fit, or set all_day to false together with a time_zone. Nothing was changed.",
  TIME_REFUSED:
    "The event would start or end at a local time that comes twice or never, because the clocks of its time_zone change, or its calendar file has a start or an end that the mail server cannot read, or would lose with this change. Give the start in UTC, together with time_zone Etc/UTC, or another duration. If pim_get_event shows no start or no duration, give start, duration and time_zone in one call. Nothing was changed.",
  LOCATION_REFUSED:
    "The event has several locations, or one with more than a name, and a new location would drop them. Leave location out. Nothing was changed.",
  EXCEPTIONS_REFUSED:
    "Single dates of this recurring event or task were cancelled, changed or added. They would stay at the old time while the series moves, so a cancelled date would come back. For an all-day series only its calendar file shows them, and this error also means that the file could not be read or begins with such a date. Leave start, time_zone, all_day and recurrence out. If the call has none of them, call again once, and otherwise the person can change it in a calendar app. Nothing was changed.",
  CONTACT_ENTRY_REFUSED:
    "replaces has to equal one current value of its field exactly, as pim_get_contact shows it, and a value cannot be in the field twice. Read the contact again. If the card already holds the same value twice, change it in another client. Nothing was changed.",
  CONTACT_NAME_REFUSED:
    "The display name of this contact is not just its name parts in order, or nothing would be left of the name. Give the whole display name in name as well. Nothing was changed.",
  CONTACT_VALUE_REPEATED:
    "The card holds this value a second time, as a translation or as another display name, or it has a postal label on a line of its own that can belong to this address. The old value would stay there. Change the contact in another client. Nothing was changed.",
  BIRTHDAY_REFUSED:
    "The contact has several birthdays, one that is a moment or words instead of a date, one in a calendar other than the Gregorian one, or one with a birthplace that would be lost. Leave birthday out. Nothing was changed.",
  NOT_IN_ADDRESS_BOOK:
    "The contact is not in from_address_book_id. Read its address_book_ids. Nothing was changed.",
  CONTACT_UID_TAKEN:
    "The address book already holds another card with the same UID, which is a copy of this contact. Nothing was changed.",
  CONTACT_UID_MISSING:
    "A group names its members by UID, and one of these contacts has none. Nothing was changed.",
  NOT_A_GROUP:
    "The contact is not a group card. List the groups with pim_search_contacts and kind group. Nothing was changed.",
  RECURRENCE_REFUSED:
    "The start and the recurrence of this event would not fit each other. The start must be on a day that the recurrence names, and not after until. A stored rule moves with a new start, time_zone or all_day only if it has a count and no part that the recurrence input lacks. If its end is at a local time that a clock change skips or repeats, it cannot stay through any change. If it sets hours, minutes or seconds, it takes no new duration. An event that ends in another time zone than it starts in, such as a flight, takes no recurrence, because the mail server would end its later dates at a wrong time: create each date as an event of its own. Otherwise, give a recurrence that fits in the same call. Nothing was changed.",
  RECURRENCE_TOO_LONG:
    "The mail server shows at most 3000 dates of a series, and none are written later than 130 years after the start. Give a smaller count or an earlier until, or leave both out for the longest series. Nothing was changed.",
  CLOCK_CHANGE_REFUSED:
    "On details.date this series would start or end at a local time that the clocks of its time zone skip or repeat. The mail server would then show none of its dates, or that one at a wrong time. Give another start or duration, or end the series before that date. Nothing was changed.",
  EMAIL_REMINDER_REFUSED:
    "The entry has a reminder by email, which the mail server would send at another time after this change. Its times, recurrence and reminders therefore stay, and so does the progress of a task without a date. The person can remove that reminder in the calendar app that set it. Nothing was changed.",
  REPEATING_TASK_REFUSED:
    "The task repeats, and its due and progress belong to single dates, which this server cannot write alone. The person can complete or move a date in the app that wrote the task. Its title, description, priority and calendar can change here. Nothing was changed.",
  DUE_REFUSED:
    "The due of this task is at a local time that comes twice when the clocks of its time_zone change, and the mail server would drop it with any change. Give pim_update_task a due at another time in the same time_zone, or null, before or together with this change. If the task repeats or has a reminder by email, it takes no new due either, and only the person can change it, in the app that wrote it. Nothing was changed.",
  START_REFUSED:
    "The task has a start or a duration of its own, which this change would contradict. Give a due after the start, in the same time_zone and as a time or a date like the start, or null. If the task has a duration, only the app that wrote it can change its due. Nothing was changed.",
  NOT_A_DRAFT:
    "The email is not a draft in the Drafts mailbox. Nothing was changed.",
  SEND_UNFINISHED:
    "Another call is sending this draft now, or an earlier one began to and its end is not known, so it may have been sent. It is not sent again. A call that is still running ends within a minute. After that, look for the email in Sent and ask the account's owner. Only when the owner confirms that it was not sent, make a new draft with pim_update_draft and send that. Nothing was changed.",
  NOT_IN_TRASH:
    "Only emails that are solely in Trash or Junk can be destroyed. Trash them first. Nothing was changed.",
  TRASH_REFUSED:
    "The mailbox is Trash or Junk. The mail server deletes an email that is in one of them for good after a while, also from its other mailboxes. Move it there instead, with pim_trash_emails or pim_move_emails. Nothing was changed.",
  MAILBOX_NOT_EMPTY:
    "The mailbox still holds emails or child mailboxes. Nothing was changed.",
  SCRIPT_ACTIVE:
    "The script is active, so it is not overwritten. Save the source as a new script under another name, then make that one active with pim_activate_sieve_script. Nothing was changed.",
  SCRIPT_INCLUDES:
    "The active script contains the word include, and saving or deleting a script that it includes changes at once how mail is filtered. The account's owner first has to remove the include, or accept that mail is not filtered while the script is deactivated. Nothing was changed.",
  VACATION_SCRIPT:
    'The script named "vacation" belongs to the vacation reply. Change the reply with pim_set_vacation. Nothing was changed.',
  VACATION_TEXT_REQUIRED:
    "The vacation reply cannot be on without a text. Call again with text_body. Nothing was changed.",
  STATE_CHANGED:
    "Data that this call checks changed twice while it ran, through another client or new mail. Nothing was changed. Call again.",
  RECIPIENTS_REFUSED:
    "The mail server refused every recipient, so nobody gets this email. It is in Drafts as details.email_id: correct that draft instead of writing a new one.",
  PARTLY_APPLIED:
    "Part of this change applied before a later step failed. Do not repeat the call. details names the steps that applied, the step that failed and the IDs.",
  IDENTITY_REQUIRED:
    "No identity of this account has the From address of this draft, so the mail server would send it under another address without saying so. Choose one from pim_list_identities: give it as identity_id to send with From as it is, or to pim_update_draft to change From as well. Nothing was changed.",
  DRAFT_CONTENT_REFUSED:
    "The draft holds something that this tool would lose or send wrongly: several headers of one name, a named group of addresses, a header such as Reply-To or a priority, parts other than one text, one HTML version of it and attachments with the usual headers, or a body to keep whose encoding or charset the mail server cannot read. Change it in the mail client that wrote it, or write a new draft with pim_create_draft. Nothing was changed.",
  EDIT_REFUSED:
    "One of the edits does not fit, so nothing was changed. details.edit is its place in edits, counted from 0, and details.found is how often the body in details.body has old after the edits before it. It has to be once. Take in more words around the change when it is there several times. When it is not in the html, it can be split there by formatting or a line break, or stand only in an address or a description: read the HTML with pim_get_email and include_html, and give one edit for each body with in.",
  HTML_BODY_REQUIRED:
    "The draft has an HTML body, which would still show the old text. Call again with html_body as the HTML version of the new text, or with html_body null to remove the HTML and its formatting, or give edits in place of text_body to change only some words. Nothing was changed.",
  NOBODY_TO_ANSWER:
    "The email names nobody but this account, so reply_all has nobody to answer. Give to. Nothing was changed.",
  ATTACHMENTS_REQUIRED:
    "The draft has an attached email. The mail server can store it in the new draft only as a file of the type application/octet-stream whose name ends in .eml. To accept that, call again with attachments as the whole list, naming each part to keep with the email_id of this draft and its blob_id. Without a part in the list, it is removed. Nothing was changed.",
  WRITE_REJECTED:
    "The mail server refused the change. When details has a size, the request had that many bytes, more than the mail server takes in one, which is 10 MB by default. Nothing was changed.",
  RATE_LIMITED: "The mail server rate limited this request. Try again later.",
  UPSTREAM_CHANGED: "The mail server returned an unsupported response.",
  UPSTREAM_UNAVAILABLE: "The mail server is currently unavailable.",
  TIMEOUT: "Request timed out.",
  WRITE_OUTCOME_UNKNOWN:
    "The change was sent but its result is unknown. Read the target before retrying; repeating a create or send can duplicate it.",
} as const;
export type ErrorCode = keyof typeof messages;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(messages, value);
}

export type Step =
  | "store_draft"
  | "delete_old_draft"
  | "claim_draft"
  | "release_draft"
  | "submit"
  | "check_recipients"
  | "file_in_sent"
  | "return_to_drafts";

export interface WriteDetails {
  applied: Step[];
  stopped_at: Step;
  reason?: ErrorCode;
  recipients?: Recipient[];
  [id: `${string}_id`]: string;
}

export interface SizeDetails {
  size: number;
  limit?: number;
}

export interface EditDetails {
  edit: number;
  body: "text" | "html";
  found: number;
}

type Details = WriteDetails | SizeDetails | EditDetails | { date: string };

export class SafeError extends Error {
  readonly code: ErrorCode;
  readonly details: Details | undefined;
  constructor(code: ErrorCode, details?: Details) {
    super(messages[code]);
    this.code = code;
    this.details = details;
    this.name = "SafeError";
  }
}

export function safeError(error: unknown): SafeError {
  return error instanceof SafeError
    ? new SafeError(error.code, error.details)
    : new SafeError("UPSTREAM_UNAVAILABLE");
}

const unknownOutcome: readonly ErrorCode[] = [
  "WRITE_OUTCOME_UNKNOWN",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_CHANGED",
  "TIMEOUT",
];

export function stoppedWrite(
  cause: unknown,
  details: WriteDetails | undefined,
  sent = true,
): SafeError {
  const error = safeError(cause);
  if (sent && unknownOutcome.includes(error.code))
    return new SafeError("WRITE_OUTCOME_UNKNOWN", details);
  return details?.applied.length
    ? new SafeError("PARTLY_APPLIED", { ...details, reason: error.code })
    : error;
}

export function errorResult(error: unknown) {
  const { code, message, details } = safeError(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ code, message, details }),
      },
    ],
  };
}
