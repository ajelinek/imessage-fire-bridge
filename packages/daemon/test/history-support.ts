// F007 fixtures: "the fixture history" the Mac's Messages database holds before the app first links (1,200 rows across
// a one-to-one iMessage chat, a one-to-one SMS chat and the "Hiking Crew" group: texts, some kept only in attributedBody
// and some inline replies, system rows, tapbacks and take-backs, edits, unsends and receipts, every row chat-linked),
// written through a HistoryWriter, which keeps the cloud copy each row it writes should give (a test-side model, built
// from the fixture's own inputs, not from the app's code), and the check that the cloud copy matches it. Built on
// sync-support's FixtureMessages; nothing here opens the real chat.db. Also the stand-in for an app stopped after its
// nth confirmed push call, or a rebuild's nth confirmed call of one procedure (heldAfterConfirmedCalls), on
// sync-call-record's script of how the app's calls are answered, and a test reader on the cloud copy's chats that keeps
// each lastMessageAt it saw (withChatsReader, on sync-support's withTestReader). For the app linked with the fixture
// history written first (linkedWithFixtureHistory), the owner's choosing Rebuild in the alert (chooseRebuildInAlert,
// REBUILD_ALERT) and a new text's reaching the cloud copy once (expectNewTextSyncedOnce). For the rebuild (F007
// TSM002): "the app's history load has finished" (withHistoryLoaded, historyLoaded), "the cloud copy's stray documents"
// (writeStrayDocuments; its forged message, writeForgedMessage), the check that a rebuild replaced them
// (expectCloudCopyRebuilt), "the bridge's other records" (writeOtherRecords, compared field for field by
// expectOtherRecordsUnchanged), "an outbox listener" (withOutboxListener) and the bridge's "sync wiped" lines for the app's
// client (wipedCountsLogged). For the rebuild schedule (F007 TS006): "the Mac's clock", which a step moves forward
// (testClock). For history that moved backwards (F007 TS007), the writer also restores an older backup of chat.db and
// replaces its newest row at the same ROWID, recomputing the cloud copy the remaining rows should give. For the
// privacy check (F007 TS008), the writer can be given the Contacts names and group name its sentinels expect. For F007
// round 2, the app linked with a scenario's own history written first (linkedWithHistory; small-history.ts's), a text
// written with no chat link, which a load skips, and the restart after which a finished load is not rerun
// (afterQuietRestart).
import { randomUUID } from 'node:crypto';
import type { QuerySnapshot, Timestamp } from 'firebase/firestore';
import { expect, onTestFinished, vi } from 'vitest';
import {
  clearClientRecords,
  clientRecordId,
  collectionDocuments,
  connectAsOwner,
  deleteDocuments,
  jwtPayload,
  writeFirestoreDocument,
  type FirestoreDocument,
} from '../../function/test/support.js';
import { attributedBody } from './attributed-body-fixtures.js';
import {
  bridgeLogLinesWithin,
  chooseFromMenu,
  createSendRequest,
  MINUTE_MS,
  REBUILD_ITEM,
  recordCloudCopyLines,
  syncedWithinBudget,
  timestamp,
  UP_TO_DATE,
  waitForUpToDate,
  type AlertStandIn,
  type LaunchedApp,
} from './support.js';
import type { BridgeApp } from '../src/app.js';
import type { MessageSyncPaths } from '../src/sync.js';
import {
  ANSWERED_STATUS,
  HELD,
  stopAndStart,
  tenSecondsAfterLinked,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
  type SyncCallRecord,
} from './sync-call-record.js';
import {
  cloudCopy,
  GROUP_MEMBER,
  JANE,
  withTestReader,
  type FixtureChat,
  type FixtureMessages,
  type SyncedDocument,
  type TapbackKind,
  type WrittenMessage,
} from './sync-support.js';

/**
 * A text as the writer writes it: its text, kept only in attributedBody when given, from the owner or from a member of
 * the chat (its first unless given), its sent time (now unless given), its delivered and read times, the message it
 * answers as an inline reply, its Messages ID (a new one unless given; F007 TS008's sentinels), and chatLink false to
 * write it with no chat link (F007 TS009: a load skips it, so it is not expected stored).
 */
export type HistoryText = {
  text: string;
  guid?: string;
  attributedBodyOnly?: boolean;
  fromMe?: boolean;
  from?: string;
  sentAtMs?: number;
  receiptsAtMs?: { deliveredAtMs: number; readAtMs: number };
  inlineReplyTo?: WrittenMessage;
  chatLink?: boolean;
};
/** The fixture history as written: its chats, and its real messages in ROWID order (no system rows or tapbacks). */
export type FixtureHistory = { chats: FixtureChat[]; messages: WrittenMessage[] };
/** Each lastMessageAt a test reader saw on each chat, by chat GUID, in order, as epoch ms (null for none). */
export type ChatsSeen = Map<string, (number | null)[]>;
/** "The app's history load has finished": sync-call-record's recorded setup, with the fixture history as written and its writer. */
export type LoadedHistory = RecordedLinkedApp & { history: HistoryWriter; fixture: FixtureHistory };
/**
 * "The cloud copy's stray documents", by Messages ID or chat GUID: the forged message, the message whose row was then
 * deleted from chat.db, the "Hiking Crew" chat whose displayName was changed, and the text whose reactions were emptied.
 */
export type StrayDocuments = { forged: string; deletedFromChatDb: string; staleChat: string; emptied: string };
/** "The Mac's clock": the time the app reads as now (its message sync's `now`), which a step moves forward. */
export type TestClock = { now(): number; moveForward(ms: number): void };
/** "The bridge's other records" as read just after the test wrote them: each document as listed, by its path. */
export type OtherRecords = Map<string, FirestoreDocument | undefined>;
/** A reaction as the cloud copy stores it on its message. */
type StoredReaction = { from: string; type: TapbackKind; at: Date };
/** A message's expected fields in the cloud copy, as plain values, with its reactions ([] for none). */
type ExpectedMessage = SyncedDocument & { reactions: StoredReaction[] };
/** A tapback row as written: its ROWID, its sender, its message's Messages ID, its kind, whether it takes one back, and when. */
type TapbackRow = { rowid: number; from: string; target: string; kind: TapbackKind; removed: boolean; at: Date };

// The fixture history's size (F007 specs): 1,200 rows, of them these texts, system rows, tapbacks and take-backs; and
// how many texts are edited, unsent, and have delivered and read times.
const TEXTS = 1_100;
// The bridge's settings document (D03 system/settings), one of "the bridge's other records".
const SETTINGS_PATH = 'system/settings';
const SYSTEM_ROWS = 40;
const TAPBACKS = 50;
const TAKE_BACKS = 10;
const EDITED = 20;
const UNSENT = 5;
const WITH_RECEIPTS = 300;
// The SMS chat's other person, and the group's name.
const SMS_FRIEND = '+15552223333';
export const HIKING_CREW = 'Hiking Crew';
// Every so many texts, one kept only in attributedBody, one inline reply, one tapback (on Jane's newest text) and one
// system row in the group; every so many tapbacks, its take-back right after it.
const ATTRIBUTED_BODY_EVERY = 10;
const INLINE_REPLY_EVERY = 20;
const TAPBACK_EVERY = TEXTS / TAPBACKS;
const SYSTEM_ROW_EVERY = Math.floor(TEXTS / SYSTEM_ROWS);
const TAKE_BACK_EVERY = TAPBACKS / TAKE_BACKS;
// The texts are a minute apart, the newest a minute before the history is written; receipts follow their text by
// seconds.
const DELIVERED_AFTER_MS = 1_000;
const READ_AFTER_MS = 5_000;
// The tapback kinds the history uses, in turn.
const KINDS: TapbackKind[] = ['love', 'like', 'laugh', 'emphasize', 'question', 'dislike'];
// The fields a stored message is compared on, and a stored chat's.
const MESSAGE_FIELDS = ['chatGuid', 'rowid', 'isFromMe', 'senderHandle', 'senderName', 'service', 'text', 'isOtp', 'sentAt', 'deliveredAt', 'readAt', 'editedAt', 'retractedAt', 'replyToGuid', 'error'];
const CHAT_FIELDS = ['service', 'isGroup', 'displayName', 'participantHandles', 'lastMessageAt'];
// How often the stand-in checks whether the app has made its next call.
const NEXT_CALL_POLL_MS = 5;
// From the link, the menu shows the cloud copy up to date within this long; the app's sync calls have then settled once
// none has followed the last answer for this long (the change scan after the load has ended).
const LOAD_BUDGET_MS = 60_000;
const SETTLED_MS = 1_000;
// The stray documents' forged message and stale chat name (F007 specs), and the trusted handles of the other records.
const FORGED_TEXT = 'Forged text';
const STALE_NAME = 'Stale Name';
const TRUSTED_HANDLES = ['+15553334444', 'trusted@example.com'];

/**
 * The names the cloud copy should give (F007 TS008's sentinels): the group's display name ("Hiking Crew" unless
 * given), and the Contacts name of each handle a card names (none unless given).
 */
export type HistoryNames = { groupName?: string; contactNames?: ReadonlyMap<string, string> };

/**
 * Writes rows into the fixture chat.db as FixtureMessages does, keeping the cloud copy they should give: each real
 * message's fields and reactions, and each chat's (its lastMessageAt its newest message's sentAt). A sender's name is
 * the Contacts name the writer was given for its handle (null for none), and a one-to-one chat has no displayName.
 */
export class HistoryWriter {
  private readonly messages = new Map<string, ExpectedMessage>();
  private readonly chats = new Map<string, SyncedDocument>();
  private readonly written: WrittenMessage[] = [];
  private tapbacks: TapbackRow[] = [];

  constructor(
    private readonly fixture: FixtureMessages,
    private readonly names: HistoryNames = {},
  ) {}

  /** The real messages written so far, in ROWID order. */
  get texts(): WrittenMessage[] {
    return [...this.written];
  }

  /** Writes this text into this chat; it is expected stored as written, unless written with no chat link. */
  text(chat: FixtureChat, options: HistoryText): WrittenMessage {
    const { fromMe = false, from, inlineReplyTo, chatLink = true } = options;
    const message = textRow(options);
    const previous = this.written.at(-1);
    const written =
      inlineReplyTo === undefined || previous === undefined
        ? this.fixture.write(chat, message)
        : this.fixture.writeLinked(chat, { previous, inlineReplyTo }, message);
    if (chatLink) this.expect(chat, written, { ...options, from: fromMe ? null : (from ?? chat.handles[0]?.id ?? null) });
    return written;
  }

  /**
   * This member gives this message a tapback of this kind, quoting its text; with removed, takes back their tapback of
   * that kind.
   */
  tapback(chat: FixtureChat, from: string, target: WrittenMessage, { kind, removed = false }: { kind: TapbackKind; removed?: boolean }): void {
    const expected = this.messages.get(target.guid) as ExpectedMessage;
    const row = this.fixture.tapback(chat, from, target, { quoting: String(expected['text']), kind, removed });
    const tapback = { rowid: row.rowid, from, target: target.guid, kind, removed, at: new Date(row.sentAtMs) };
    this.tapbacks.push(tapback);
    expected.reactions = withTapback(expected.reactions, tapback);
  }

  /** This member writes a system row in the group (a photo change, or a rename to its own name); none is stored. */
  systemRow(group: FixtureChat, index: number): void {
    if (index % 2 === 0) this.fixture.changePhoto(group, JANE);
    else this.fixture.rename(group, GROUP_MEMBER, HIKING_CREW);
  }

  /** This message is edited to this text; it is expected stored with it and its edit time. */
  edit(message: WrittenMessage, text: string): void {
    const editedAtMs = this.fixture.edit(message, { text });
    Object.assign(this.messages.get(message.guid) as ExpectedMessage, { text, editedAt: new Date(editedAtMs) });
  }

  /** This message is unsent as this macOS writes it; it is expected stored with no text and its unsend time. */
  unsend(message: WrittenMessage): void {
    const unsentAtMs = this.fixture.unsend(message);
    Object.assign(this.messages.get(message.guid) as ExpectedMessage, { text: null, retractedAt: new Date(unsentAtMs) });
  }

  /**
   * Messages deletes this message (FixtureMessages.delete): it is no longer expected, and its chat's lastMessageAt is its
   * newest remaining message's sent time.
   */
  delete(message: WrittenMessage): void {
    this.fixture.delete(message);
    this.forgetRows((rowid) => rowid === message.rowid);
  }

  /**
   * chat.db is replaced by an older backup holding only its first `rows` rows (FixtureMessages.restoreOlderBackup, F007
   * TS007): the later rows are no longer expected, as delete has it.
   */
  restoreOlderBackup(rows: number): void {
    this.fixture.restoreOlderBackup(rows);
    this.forgetRows((rowid) => rowid > rows);
  }

  /**
   * chat.db's newest row (whatever it is) is replaced, at the same ROWID, by this text with a new Messages ID from the
   * chat's first member, sent now (F007 TS007): the row it replaces is no longer expected, and the text is.
   */
  replaceNewestRow(chat: FixtureChat, text: string): WrittenMessage {
    const newest = this.fixture.newestRowid();
    this.fixture.delete({ rowid: newest });
    this.forgetRows((rowid) => rowid === newest);
    const written = this.fixture.write(chat, { text, columns: { ROWID: newest } });
    this.expect(chat, written, { text, from: chat.handles[0]?.id ?? null });
    return written;
  }

  /** The Messages ID of the first text expected stored with a reaction of this kind. */
  reactedWith(kind: TapbackKind): string | undefined {
    return [...this.messages].find(([, expected]) => expected.reactions.some(({ type }) => type === kind))?.[0];
  }

  /** Checks the cloud copy holds exactly the messages and chats written, each with the fields expected of it. */
  async expectCloudCopyMatches(): Promise<void> {
    const [messages, chats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
    const storedMessages = new Map([...messages].map(([guid, document]) => [guid, { ...fieldsOf(document, MESSAGE_FIELDS), reactions: storedReactions(document) }]));
    expect(storedMessages).toEqual(this.messages);
    expect(new Map([...chats].map(([guid, document]) => [guid, fieldsOf(document, CHAT_FIELDS)]))).toEqual(this.chats);
  }

  // Rows gone from chat.db: their messages and tapbacks are no longer expected, each message's reactions are those its
  // remaining tapbacks give, and each chat that lost a message has its newest remaining one's sent time as lastMessageAt.
  private forgetRows(gone: (rowid: number) => boolean): void {
    const chats = new Set<string>();
    for (const [guid, expected] of this.messages) {
      if (!gone(expected['rowid'] as number)) continue;
      chats.add(expected['chatGuid'] as string);
      this.messages.delete(guid);
    }
    this.written.splice(0, this.written.length, ...this.written.filter(({ rowid }) => !gone(rowid)));
    this.tapbacks = this.tapbacks.filter(({ rowid }) => !gone(rowid));
    for (const [guid, expected] of this.messages) expected.reactions = this.tapbacks.filter(({ target }) => target === guid).reduce(withTapback, []);
    for (const chatGuid of chats) {
      const sentAts = [...this.messages.values()].filter((expected) => expected['chatGuid'] === chatGuid).map((expected) => (expected['sentAt'] as Date).getTime());
      Object.assign(this.chats.get(chatGuid) as SyncedDocument, { lastMessageAt: new Date(Math.max(...sentAts)) });
    }
  }

  // The message's expected fields (from the owner, or from this sender), and its chat's lastMessageAt moved up to it.
  private expect(chat: FixtureChat, written: WrittenMessage, { text, from, receiptsAtMs, inlineReplyTo }: Omit<HistoryText, 'from'> & { from: string | null }): void {
    const at = (ms: number | undefined): Date | null => (ms === undefined ? null : new Date(ms));
    this.messages.set(written.guid, {
      chatGuid: chat.guid,
      rowid: written.rowid,
      isFromMe: from === null,
      senderHandle: from,
      senderName: from === null ? null : (this.names.contactNames?.get(from) ?? null),
      service: chat.service,
      text,
      isOtp: false,
      sentAt: new Date(written.sentAtMs),
      deliveredAt: at(receiptsAtMs?.deliveredAtMs),
      readAt: at(receiptsAtMs?.readAtMs),
      editedAt: null,
      retractedAt: null,
      replyToGuid: inlineReplyTo?.guid ?? null,
      error: 0,
      reactions: [],
    });
    const handles = chat.handles.map(({ id }) => id);
    const isGroup = chat.guid.includes(';+;');
    this.chats.set(chat.guid, { service: chat.service, isGroup, displayName: isGroup ? (this.names.groupName ?? HIKING_CREW) : null, participantHandles: handles, lastMessageAt: new Date(written.sentAtMs) });
    this.written.push(written);
  }
}

// The row a text is written as: its text (kept only in attributedBody when asked), its Messages ID when given, its
// sender, its sent, delivered and read times, and whether its chat link is written.
function textRow({ text, guid, attributedBodyOnly = false, fromMe = false, from, sentAtMs, receiptsAtMs, chatLink }: HistoryText): Parameters<FixtureMessages['write']>[1] {
  const body = attributedBodyOnly ? { text: null, attributedBody: attributedBody(text) } : { text };
  const columns = guid === undefined ? {} : { columns: { guid } };
  return { ...body, ...columns, fromMe, from, sentAtMs, deliveredAtMs: receiptsAtMs?.deliveredAtMs, readAtMs: receiptsAtMs?.readAtMs, chatLink };
}

/**
 * Writes the fixture history (F007 specs) in one transaction into Jane's one-to-one iMessage chat, a new one-to-one SMS
 * chat with SMS_FRIEND and a new "Hiking Crew" group of Jane and GROUP_MEMBER: 1,100 texts in turn across the three
 * chats, a minute apart (every 10th kept only in attributedBody, every 20th an inline reply to its chat's previous
 * text, 300 with delivered and read times, every other one from the owner), 40 system rows in the group, 50 tapbacks
 * from Jane on her chat's newest text (every 5th taken back right after), then 20 texts edited and 5 unsent.
 */
function writeFixtureHistory(history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat): FixtureHistory {
  const sms = fixture.oneToOneChat(SMS_FRIEND, 'SMS');
  const crew = fixture.groupChat([JANE, GROUP_MEMBER], 'iMessage', HIKING_CREW);
  const chats = [jane, sms, crew];
  const firstSentAtMs = Date.now() - (TEXTS + 1) * MINUTE_MS;
  const texts: WrittenMessage[] = [];
  fixture.transaction(() => {
    const newest = new Map<FixtureChat, WrittenMessage>();
    for (let index = 0; index < TEXTS; index += 1) {
      const chat = chats[index % chats.length] as FixtureChat;
      const written = history.text(chat, historyText(index, firstSentAtMs + index * MINUTE_MS, chat === crew, newest.get(chat)));
      texts.push(written);
      newest.set(chat, written);
      if (index % SYSTEM_ROW_EVERY === SYSTEM_ROW_EVERY - 1 && index < SYSTEM_ROWS * SYSTEM_ROW_EVERY) history.systemRow(crew, index);
      if (index % TAPBACK_EVERY === TAPBACK_EVERY - 1) writeTapback(history, jane, newest.get(jane) as WrittenMessage, (index + 1) / TAPBACK_EVERY - 1);
    }
    for (let edit = 0; edit < EDITED; edit += 1) history.edit(texts[5 + edit * 50] as WrittenMessage, `${textAt(5 + edit * 50)} (edited)`);
    for (let unsend = 0; unsend < UNSENT; unsend += 1) history.unsend(texts[30 + unsend * 200] as WrittenMessage);
  });
  return { chats, messages: history.texts };
}

// The history's text at this index, sent at this time (in the group, every 4th from its second member; the previous
// text in its chat, when there is one, is what an inline reply answers).
function historyText(index: number, sentAtMs: number, inGroup: boolean, previousInChat: WrittenMessage | undefined): HistoryText {
  return {
    text: textAt(index),
    attributedBodyOnly: index % ATTRIBUTED_BODY_EVERY === ATTRIBUTED_BODY_EVERY - 1,
    fromMe: index % 2 === 1,
    from: inGroup && index % 4 === 2 ? GROUP_MEMBER : undefined,
    sentAtMs,
    receiptsAtMs: index < WITH_RECEIPTS ? { deliveredAtMs: sentAtMs + DELIVERED_AFTER_MS, readAtMs: sentAtMs + READ_AFTER_MS } : undefined,
    inlineReplyTo: index % INLINE_REPLY_EVERY === INLINE_REPLY_EVERY - 1 ? previousInChat : undefined,
  };
}

// The history's nth tapback, from Jane on this text of hers, of the next kind in turn; every 5th is taken back right
// after.
function writeTapback(history: HistoryWriter, jane: FixtureChat, target: WrittenMessage, nth: number): void {
  const tapback = { kind: KINDS[nth % KINDS.length] as TapbackKind };
  history.tapback(jane, JANE, target, tapback);
  if (nth % TAKE_BACK_EVERY === TAKE_BACK_EVERY - 1) history.tapback(jane, JANE, target, { ...tapback, removed: true });
}

// These reactions once this tapback row is applied: a tapback replaces its sender's own reaction (or is added), and a
// take-back removes its sender's reaction of that kind.
function withTapback(reactions: StoredReaction[], { from, kind, removed, at }: TapbackRow): StoredReaction[] {
  const others = reactions.filter((reaction) => reaction.from !== from);
  const own = reactions.find((reaction) => reaction.from === from);
  if (removed) return own?.type === kind ? others : reactions;
  const reaction = { from, type: kind, at };
  return own === undefined ? [...others, reaction] : reactions.map((stored) => (stored === own ? reaction : stored));
}

// The history's text at this index (from 0).
function textAt(index: number): string {
  return `History text ${index + 1}`;
}

// These fields of a stored document (null for one it lacks).
function fieldsOf(document: SyncedDocument, fields: string[]): SyncedDocument {
  return Object.fromEntries(fields.map((field) => [field, document[field] ?? null]));
}

// A stored message's reactions ([] for none).
function storedReactions(document: SyncedDocument): unknown[] {
  return (document['reactions'] as unknown[] | undefined) ?? [];
}

/**
 * The stand-in for "the app is stopped after its nth confirmed push call", up to the stop itself: the app's next call
 * after its nth is held at the stand-in, so it never reaches the bridge (as if the app had stopped before making it),
 * and once the app has made it (so it has saved what its nth call confirmed: it saves before reading on), the first n
 * are checked confirmed. Gives that held call, which is not one of the app's push calls; the caller then stops the app,
 * which abandons it. Fails if the app had made more than n calls before this, or makes no next one within `budgetMs`.
 * Given a procedure (F007 TS005: "its nth confirmed wipe call of the rebuild"), only the app's calls of that procedure
 * from now on count.
 */
export async function heldAfterConfirmedCalls(syncCalls: SyncCallRecord, confirmed: number, budgetMs: number, procedure?: string): Promise<SyncCall> {
  const from = procedure === undefined ? 0 : syncCalls.calls.length;
  const counted = (upTo?: number): SyncCall[] => syncCalls.calls.slice(from, upTo).filter((call) => procedure === undefined || call.procedure === procedure);
  expect(counted().length).toBeLessThanOrEqual(confirmed);
  let held: SyncCall | undefined;
  syncCalls.answerWith((_index, call) => {
    if (held !== undefined || counted(syncCalls.calls.indexOf(call)).length < confirmed) return undefined;
    held = call;
    return HELD;
  });
  const next = await vi.waitFor(() => held ?? expect.fail('the app has not made its next call yet'), { timeout: budgetMs, interval: NEXT_CALL_POLL_MS });
  expect(counted().slice(0, confirmed).map(({ status }) => status)).toEqual(Array.from({ length: confirmed }, () => ANSWERED_STATUS));
  return next;
}

/**
 * Runs the body with a test reader on the cloud copy's chats (signed in as the owner) that keeps each lastMessageAt it
 * saw on each chat, from its first snapshot on; closes the reader however the body ends.
 */
export function withChatsReader<T>(body: (seen: ChatsSeen) => Promise<T>): Promise<T> {
  const seen: ChatsSeen = new Map();
  const record = (snapshot: QuerySnapshot): void => {
    for (const { type, doc } of snapshot.docChanges()) {
      if (type === 'removed') continue;
      const at = (doc.get('lastMessageAt') as Timestamp | null | undefined)?.toMillis() ?? null;
      seen.set(doc.id, [...(seen.get(doc.id) ?? []), at]);
    }
  };
  return withTestReader('chats', record, () => body(seen));
}

/**
 * What a test finds written before the app first links: the history as written (the fixture history unless the scenario
 * writes its own), and its writer.
 */
export type WrittenHistory<Written extends FixtureHistory = FixtureHistory> = { history: HistoryWriter; fixture: Written };
/** How a scenario writes its history into the Mac's Messages database (writeFixtureHistory, or small-history.ts's). */
export type HistoryWrite<Written extends FixtureHistory> = (history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat) => Written;

/**
 * Runs the steps with the Mac's Messages database holding the history `write` writes before the app first links (with
 * no connected app but this Mac), and the app linked as sync-call-record's recorded setup has it, with the scenario's
 * own sync settings (`messageSync`, e.g. F007 TS006's clock); `alsoBeforeLink` gives what the test also starts
 * recording on the app, or scripts on its sync calls, or the apps it connects (F007 TS011's Claude Code), before it
 * links, which the steps get with the history as written.
 */
export async function linkedWithHistory<Written extends FixtureHistory, Extra extends object>(
  write: HistoryWrite<Written>,
  steps: (linked: RecordedLinkedApp, setup: WrittenHistory<Written> & Extra) => Promise<void>,
  messageSync: Partial<MessageSyncPaths>,
  alsoBeforeLink: (app: BridgeApp, syncCalls: SyncCallRecord) => Extra | Promise<Extra>,
): Promise<void> {
  await clearClientRecords();
  let setup: (WrittenHistory<Written> & Extra) | undefined;
  await withRecordedLinkedApp(
    (linked) => steps(linked, setup as WrittenHistory<Written> & Extra),
    messageSync,
    {},
    async (mac, jane, { app }, syncCalls) => {
      const history = new HistoryWriter(mac.messages);
      const fixture = write(history, mac.messages, jane);
      setup = { history, fixture, ...(await alsoBeforeLink(app, syncCalls)) };
    },
  );
}

/** linkedWithHistory with the fixture history. */
export function linkedWithFixtureHistory<Extra extends object>(
  steps: (linked: RecordedLinkedApp, setup: WrittenHistory & Extra) => Promise<void>,
  messageSync: Partial<MessageSyncPaths>,
  alsoBeforeLink: (app: BridgeApp) => Extra,
): Promise<void> {
  return linkedWithHistory(writeFixtureHistory, steps, messageSync, alsoBeforeLink);
}

/**
 * The app is restarted (making the scenario's change, if any, while it is stopped): 10 seconds after the menu shows
 * "Linked" again, the cloud-copy lines the menu showed since the restart are only "Cloud copy up to date", and the app
 * has made no push call since the restart (a finished load is not rerun); then the next steps run on the restarted app.
 */
export async function afterQuietRestart(
  restart: Parameters<typeof stopAndStart>[0],
  syncCalls: SyncCallRecord,
  next: (restarted: LaunchedApp) => Promise<void>,
  whilePaused: () => void = () => undefined,
): Promise<void> {
  let lines: (string | undefined)[] = [];
  await stopAndStart(restart, {
    whilePaused: () => Promise.resolve(whilePaused()),
    beforeStart: ({ app }) => (lines = recordCloudCopyLines(app)),
    resumed: async (restartedAtMs, restarted) => {
      await tenSecondsAfterLinked(restarted);
      expect(lines).toEqual([UP_TO_DATE]);
      expect(syncCalls.calls.filter(({ atMs }) => atMs >= restartedAtMs)).toEqual([]);
      await next(restarted);
    },
  });
}

/**
 * Runs the steps once "the app's history load has finished": the Mac's Messages database holds the fixture history,
 * written before the app first links (linkedWithFixtureHistory, with the scenario's own sync settings `messageSync`),
 * its menu shows the cloud copy up to date and its sync calls have settled.
 */
export function withHistoryLoaded(steps: (loaded: LoadedHistory) => Promise<void>, messageSync: Partial<MessageSyncPaths> = {}): Promise<void> {
  return linkedWithFixtureHistory(
    async (linked, written) => {
      await historyLoaded(linked);
      await steps({ ...linked, ...written });
    },
    messageSync,
    () => ({}),
  );
}

/** "The app's history load has finished": its menu shows the cloud copy up to date and its sync calls have settled. */
export async function historyLoaded({ launched, syncCalls }: Pick<RecordedLinkedApp, 'launched' | 'syncCalls'>): Promise<void> {
  await waitForUpToDate(launched.app, LOAD_BUDGET_MS);
  await syncCallsSettled(syncCalls);
}

// Every sync call the app made is answered, and none has followed the last answer for a while.
async function syncCallsSettled({ calls }: SyncCallRecord): Promise<void> {
  await vi.waitFor(
    () => {
      const answered = calls.map(({ answeredAtMs }) => answeredAtMs);
      expect(answered).not.toContain(undefined);
      expect(Date.now() - Math.max(...(answered as number[]))).toBeGreaterThan(SETTLED_MS);
    },
    { timeout: LOAD_BUDGET_MS, interval: 100 },
  );
}

/**
 * Writes "the cloud copy's stray documents" as an administrator, once the history load has finished: a forged message
 * in no chat.db row, a message whose row is then deleted from chat.db (through the writer, so it is no longer expected),
 * "Hiking Crew"'s chat with its displayName changed to "Stale Name", and a stored text with a love tapback whose
 * reactions are emptied; checks the cloud copy holds each.
 */
export async function writeStrayDocuments(history: HistoryWriter, { chats, messages }: FixtureHistory): Promise<StrayDocuments> {
  const [jane, , crew] = chats as [FixtureChat, FixtureChat, FixtureChat];
  const emptied = history.reactedWith('love') as string;
  const deleted = messages.find(({ guid }) => guid !== emptied) as WrittenMessage;
  const forged = await writeForgedMessage(jane);
  await writeFirestoreDocument(`chats/${encodeURIComponent(crew.guid)}`, { displayName: { stringValue: STALE_NAME } });
  await writeFirestoreDocument(`messages/${emptied}`, { reactions: { arrayValue: {} } });
  history.delete(deleted);
  const [storedMessages, storedChats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
  const seen = [storedMessages.get(forged)?.['text'], storedMessages.has(deleted.guid), storedChats.get(crew.guid)?.['displayName'], storedMessages.get(emptied)?.['reactions']];
  expect(seen).toEqual([FORGED_TEXT, true, STALE_NAME, []]);
  return { forged, deletedFromChatDb: deleted.guid, staleChat: crew.guid, emptied };
}

/** Writes "a forged message" as an administrator: a message in this chat that is in no chat.db row. Gives its ID. */
export async function writeForgedMessage(chat: FixtureChat): Promise<string> {
  const forged = `FORGED-${randomUUID().toUpperCase()}`;
  await writeFirestoreDocument(`messages/${forged}`, { chatGuid: { stringValue: chat.guid }, rowid: { integerValue: '999999' }, text: { stringValue: FORGED_TEXT } });
  return forged;
}

/**
 * The cloud copy matches the Mac's Messages database (every text written meanwhile included), and every stray document
 * is gone or replaced by what chat.db holds.
 */
export async function expectCloudCopyRebuilt({ history }: Pick<LoadedHistory, 'history'>, { forged, deletedFromChatDb, staleChat, emptied }: StrayDocuments): Promise<void> {
  // And the cloud copy matches the Mac's Messages database, every text written meanwhile included.
  await history.expectCloudCopyMatches();
  // And the forged message and the message deleted from chat.db are gone, "Hiking Crew" has its display name from
  // chat.db, and the emptied text has its love again.
  const [messages, chats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
  expect([messages.has(forged), messages.has(deletedFromChatDb)]).toEqual([false, false]);
  expect(chats.get(staleChat)?.['displayName']).not.toBe(STALE_NAME);
  expect((messages.get(emptied)?.['reactions'] as { type: string }[] | undefined)?.map(({ type }) => type)).toContain('love');
}

/**
 * Writes "the bridge's other records" as an administrator: one open send request in the outbox, system/settings and
 * system/trustedUsers with two trusted handles; and, through the bridge's own sign-in, a registration and a sign-in code
 * of a test app that makes no call afterwards. Gives each as read just after; the system documents are deleted once the
 * test ends.
 */
export async function writeOtherRecords(): Promise<OtherRecords> {
  // Scheduled, not queued: a linked app with message sync sends a queued request (F012), changing it.
  const request = await createSendRequest('scheduled');
  const updatedAt = timestamp(Date.now());
  const settings = { sendsPaused: { booleanValue: false }, maxAttempts: { integerValue: '15' }, defaultPhoneRegion: { stringValue: 'US' }, updatedAt };
  await writeFirestoreDocument(SETTINGS_PATH, settings);
  await writeFirestoreDocument('system/trustedUsers', { entries: { arrayValue: { values: TRUSTED_HANDLES.map((handle, index) => trustedEntry(handle, index, updatedAt)) } }, updatedAt });
  onTestFinished(async () => deleteDocuments(await collectionDocuments('system')));
  const idle = await connectAsOwner();
  const code = `oauthCodes/${String(jwtPayload(idle.approval.code)['jti'])}`;
  const records = await documentsAt([`outbox/${request.id}`, SETTINGS_PATH, 'system/trustedUsers', `oauthClients/${clientRecordId(idle.clientId)}`, code]);
  expect([...records.values()]).not.toContain(undefined);
  return records;
}

// A trusted list entry (D03 trustedUsers) for this handle: a phone, or an email.
function trustedEntry(handle: string, index: number, addedAt: { timestampValue: string }): object {
  const contact = handle.includes('@') ? { email: { stringValue: handle } } : { phone: { stringValue: handle } };
  return { mapValue: { fields: { id: { stringValue: `trusted-${index}` }, fullName: { stringValue: `Trusted ${index}` }, ...contact, addedAt } } };
}

/**
 * Each of the bridge's other records is unchanged, field for field (its create and update times included), except that
 * a wipe call increments system/settings' data.syncEpoch (F011), with its updatedAt: its other fields are unchanged, and
 * data holds nothing else.
 */
export async function expectOtherRecordsUnchanged(records: OtherRecords): Promise<void> {
  const current = await documentsAt([...records.keys()]);
  const data = current.get(SETTINGS_PATH)?.fields?.['data'] as { mapValue?: { fields?: object } } | undefined;
  expect(Object.keys(data?.mapValue?.fields ?? {}).filter((field) => field !== 'syncEpoch')).toEqual([]);
  expect(withoutSyncEpoch(current)).toEqual(withoutSyncEpoch(records));
}

// The records with system/settings' fields a wipe call writes (data.syncEpoch and updatedAt, so its update time) left out.
function withoutSyncEpoch(records: OtherRecords): Map<string, object | undefined> {
  const settings = records.get(SETTINGS_PATH);
  if (settings === undefined) return records;
  const { data: _epoch, updatedAt: _updated, ...fields } = settings.fields ?? {};
  const { updateTime: _time, ...unchanged } = settings;
  return new Map<string, object | undefined>([...records, [SETTINGS_PATH, { ...unchanged, fields }]]);
}

// The documents at these paths, as their collections list them (undefined for one that is gone).
async function documentsAt(paths: string[]): Promise<OtherRecords> {
  const collections = [...new Set(paths.map((path) => path.split('/')[0] as string))];
  const listed = (await Promise.all(collections.map((name) => collectionDocuments(name)))).flat();
  return new Map(paths.map((path) => [path, listed.find(({ name }) => name.endsWith(`/documents/${path}`))]));
}

/**
 * Runs the body with "an outbox listener": an administrator listener on the outbox, opened before the body, giving the
 * body every snapshot it got after its first (each a change); closed however the body ends.
 */
export function withOutboxListener<T>(body: (changes: QuerySnapshot[]) => Promise<T>): Promise<T> {
  const changes: QuerySnapshot[] = [];
  let first = true;
  const record = (snapshot: QuerySnapshot): void => {
    if (!first) changes.push(snapshot);
    first = false;
  };
  return withTestReader('outbox', record, () => body(changes));
}

/**
 * The bridge's "sync wiped" lines for the app's client: one per wipe call, each with its messages and chats counts;
 * gives each line's total.
 */
export function wipedCountsLogged(logOffset: number, clientId: string, wipeCalls: number): Promise<number[]> {
  const line = new RegExp(`sync wiped: messages=(\\d+) chats=(\\d+) client=${clientId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
  return bridgeLogLinesWithin(logOffset, (lines) => {
    const counts = lines.flatMap((text) => {
      const match = line.exec(text);
      return match === null ? [] : [Number(match[1]) + Number(match[2])];
    });
    expect(counts).toHaveLength(wipeCalls);
    return counts;
  });
}

/** "The Mac's clock", starting at the real time; moving it forward moves the time the app reads as now. */
export function testClock(): TestClock {
  let aheadMs = 0;
  return {
    now: () => Date.now() + aheadMs,
    moveForward: (ms) => {
      aheadMs += ms;
    },
  };
}

/** The rebuild alert (F007 overview "Rebuild alert"), deliberately not imported from the app's menu. */
export const REBUILD_ALERT = {
  type: 'warning',
  message: 'Rebuild the cloud copy?',
  detail:
    'Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed.',
  buttons: ['Cancel', 'Rebuild'],
  defaultId: 0,
  cancelId: 0,
};

/**
 * The owner chooses "Rebuild Cloud Copy…" from the menu, the alert shows once as the overview words it, and (after
 * `beforeChoosing`, which gives what a step sets up first) the owner chooses Rebuild; resolves once the app has acted on
 * the menu choice, with when Rebuild was chosen and what `beforeChoosing` gave.
 */
export async function chooseRebuildInAlert<Setup = undefined>(app: BridgeApp, alerts: AlertStandIn, beforeChoosing?: () => Setup): Promise<{ chosenAtMs: number; setup: Setup }> {
  const rebuilding = chooseFromMenu(app, REBUILD_ITEM);
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  expect(alerts.shown[0]).toEqual(REBUILD_ALERT);
  const setup = beforeChoosing?.() as Setup;
  const chosenAtMs = Date.now();
  alerts.choose('Rebuild');
  await rebuilding;
  return { chosenAtMs, setup };
}

/** A new text, "+15551234567" texting the owner this text, is in the cloud copy within 5 seconds, exactly once. */
export async function expectNewTextSyncedOnce({ history, jane }: Pick<LoadedHistory, 'history' | 'jane'>, text: string): Promise<void> {
  const written = history.text(jane, { text });
  await syncedWithinBudget('messages', written.guid, written.writtenAtMs);
  expect([...(await cloudCopy('messages')).values()].filter(({ text: stored }) => stored === text)).toHaveLength(1);
}
