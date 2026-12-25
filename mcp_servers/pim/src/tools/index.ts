import { getAttachment } from "./attachments.ts";
import { getEvent, listCalendars, searchEvents } from "./calendar.ts";
import { createEvent, deleteEvent, updateEvent } from "./calendar-write.ts";
import {
  createAddressBook,
  createCalendar,
  updateAddressBook,
  updateCalendar,
} from "./collections.ts";
import {
  addContactsToGroup,
  createContact,
  createContactGroup,
  deleteContact,
  moveContact,
  removeContactsFromGroup,
  updateContact,
} from "./contact-write.ts";
import { getContact, listAddressBooks, searchContacts } from "./contacts.ts";
import type { Tool } from "./define.ts";
import {
  createDraft,
  deleteDraft,
  sendDraft,
  sendEmail,
  updateDraft,
} from "./drafts.ts";
import { listMailboxes } from "./mailboxes.ts";
import {
  addEmailsToMailbox,
  createMailbox,
  deleteMailbox,
  destroyEmails,
  moveEmails,
  removeEmailsFromMailbox,
  reportNotSpam,
  reportSpam,
  setEmailFlags,
  trashEmails,
  updateMailbox,
} from "./mail-write.ts";
import { getTask, listTasks } from "./tasks.ts";
import {
  completeTask,
  createTask,
  deleteTask,
  updateTask,
} from "./task-write.ts";
import { getEmail, getThread, listIdentities, searchEmails } from "./mail.ts";
import {
  activateSieveScript,
  deleteSieveScript,
  getSieveScript,
  getVacation,
  listSieveScripts,
  saveSieveScript,
  setVacation,
  validateSieveScript,
} from "./settings.ts";

export const tools: Tool[] = [
  listMailboxes,
  searchEmails,
  getEmail,
  getAttachment,
  getThread,
  listIdentities,
  listCalendars,
  searchEvents,
  getEvent,
  listTasks,
  getTask,
  listAddressBooks,
  searchContacts,
  getContact,
  getVacation,
  listSieveScripts,
  getSieveScript,
  setEmailFlags,
  moveEmails,
  addEmailsToMailbox,
  removeEmailsFromMailbox,
  createMailbox,
  updateMailbox,
  deleteMailbox,
  reportSpam,
  reportNotSpam,
  trashEmails,
  destroyEmails,
  createDraft,
  updateDraft,
  deleteDraft,
  sendDraft,
  sendEmail,
  validateSieveScript,
  saveSieveScript,
  activateSieveScript,
  deleteSieveScript,
  setVacation,
  createCalendar,
  updateCalendar,
  createEvent,
  updateEvent,
  deleteEvent,
  createTask,
  updateTask,
  completeTask,
  deleteTask,
  createAddressBook,
  updateAddressBook,
  createContact,
  updateContact,
  moveContact,
  deleteContact,
  createContactGroup,
  addContactsToGroup,
  removeContactsFromGroup,
];
