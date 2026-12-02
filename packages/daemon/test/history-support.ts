// F007 fixtures: "the fixture history" the Mac's Messages database holds before the app first links (1,200 rows across
// a one-to-one iMessage chat, a one-to-one SMS chat and the "Hiking Crew" group: texts, some kept only in attributedBody
// and some inline replies, system rows, tapbacks and take-backs, edits, unsends and receipts, every row chat-linked),
// written through a HistoryWriter, which keeps the cloud copy each row it writes should give (a test-side model, built
// from the fixture's own inputs, not from the app's code), and the check that the cloud copy matches it. Built on
// sync-support's FixtureMessages; nothing here opens the real chat.db. Also the stand-in for an app stopped after its
// nth confirmed push call (heldAfterConfirmedCalls), on sync-call-record's script of how the app's calls are answered,
// and a test reader on the cloud copy's chats that keeps each lastMessageAt it saw (withChatsReader, on sync-support's
// withTestReader).
import type { QuerySnapshot, Timestamp } from 'firebase/firestore';
import { expect, vi } from 'vitest';
import { attributedBody } from './attributed-body-fixtures.js';
import { ANSWERED_STATUS, HELD, type SyncCall, type SyncCallRecord } from './sync-call-record.js';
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
 * the chat (its first unless given), its sent time (now unless given), its delivered and read times, and the message it
 * answers as an inline reply.
 */
export type HistoryText = {
  text: string;
  attributedBodyOnly?: boolean;
  fromMe?: boolean;
  from?: string;
  sentAtMs?: number;
  receiptsAtMs?: { deliveredAtMs: number; readAtMs: number };
  inlineReplyTo?: WrittenMessage;
};
/** The fixture history as written: its chats, and its real messages in ROWID order (no system rows or tapbacks). */
export type FixtureHistory = { chats: FixtureChat[]; messages: WrittenMessage[] };
/** Each lastMessageAt a test reader saw on each chat, by chat GUID, in order, as epoch ms (null for none). */
export type ChatsSeen = Map<string, (number | null)[]>;
/** A reaction as the cloud copy stores it on its message. */
type StoredReaction = { from: string; type: TapbackKind; at: Date };
/** A message's expected fields in the cloud copy, as plain values, with its reactions ([] for none). */
type ExpectedMessage = SyncedDocument & { reactions: StoredReaction[] };

// The fixture history's size (F007 specs): 1,200 rows, of them these texts, system rows, tapbacks and take-backs; and
// how many texts are edited, unsent, and have delivered and read times.
const TEXTS = 1_100;
const SYSTEM_ROWS = 40;
const TAPBACKS = 50;
const TAKE_BACKS = 10;
const EDITED = 20;
const UNSENT = 5;
const WITH_RECEIPTS = 300;
// The SMS chat's other person, and the group's name.
export const SMS_FRIEND = '+15552223333';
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
const MINUTE_MS = 60 * 1_000;
const DELIVERED_AFTER_MS = 1_000;
const READ_AFTER_MS = 5_000;
// The tapback kinds the history uses, in turn.
const KINDS: TapbackKind[] = ['love', 'like', 'laugh', 'emphasize', 'question', 'dislike'];
// The fields a stored message is compared on, and a stored chat's.
const MESSAGE_FIELDS = ['chatGuid', 'rowid', 'isFromMe', 'senderHandle', 'senderName', 'service', 'text', 'isOtp', 'sentAt', 'deliveredAt', 'readAt', 'editedAt', 'retractedAt', 'replyToGuid', 'error'];
const CHAT_FIELDS = ['service', 'isGroup', 'displayName', 'participantHandles', 'lastMessageAt'];
// How often the stand-in checks whether the app has made its next call.
const NEXT_CALL_POLL_MS = 5;

/**
 * Writes rows into the fixture chat.db as FixtureMessages does, keeping the cloud copy they should give: each real
 * message's fields and reactions, and each chat's (its lastMessageAt its newest message's sentAt). No Contacts card
 * names anyone, so every stored name is null and a one-to-one chat has no displayName.
 */
export class HistoryWriter {
  private readonly messages = new Map<string, ExpectedMessage>();
  private readonly chats = new Map<string, SyncedDocument>();
  private readonly written: WrittenMessage[] = [];

  constructor(private readonly fixture: FixtureMessages) {}

  /** The real messages written so far, in ROWID order. */
  get texts(): WrittenMessage[] {
    return [...this.written];
  }

  /** Writes this text into this chat; it is expected stored as written. */
  text(chat: FixtureChat, options: HistoryText): WrittenMessage {
    const { text, attributedBodyOnly = false, fromMe = false, from, sentAtMs, receiptsAtMs, inlineReplyTo } = options;
    const body = attributedBodyOnly ? { text: null, attributedBody: attributedBody(text) } : { text };
    const message = { ...body, fromMe, from, sentAtMs, deliveredAtMs: receiptsAtMs?.deliveredAtMs, readAtMs: receiptsAtMs?.readAtMs };
    const previous = this.written.at(-1);
    const written =
      inlineReplyTo === undefined || previous === undefined
        ? this.fixture.write(chat, message)
        : this.fixture.writeLinked(chat, { previous, inlineReplyTo }, message);
    this.expect(chat, written, { ...options, from: fromMe ? null : (from ?? chat.handles[0]?.id ?? null) });
    return written;
  }

  /**
   * This member gives this message a tapback of this kind, quoting its text; with removed, takes back their tapback of
   * that kind.
   */
  tapback(chat: FixtureChat, from: string, target: WrittenMessage, { kind, removed = false }: { kind: TapbackKind; removed?: boolean }): void {
    const expected = this.messages.get(target.guid) as ExpectedMessage;
    const row = this.fixture.tapback(chat, from, target, { quoting: String(expected['text']), kind, removed });
    const others = expected.reactions.filter((reaction) => reaction.from !== from);
    const own = expected.reactions.find((reaction) => reaction.from === from);
    if (removed) {
      if (own?.type === kind) expected.reactions = others;
      return;
    }
    const reaction = { from, type: kind, at: new Date(row.sentAtMs) };
    expected.reactions = own === undefined ? [...others, reaction] : expected.reactions.map((stored) => (stored === own ? reaction : stored));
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

  /** Checks the cloud copy holds exactly the messages and chats written, each with the fields expected of it. */
  async expectCloudCopyMatches(): Promise<void> {
    const [messages, chats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
    const storedMessages = new Map([...messages].map(([guid, document]) => [guid, { ...fieldsOf(document, MESSAGE_FIELDS), reactions: storedReactions(document) }]));
    expect(storedMessages).toEqual(this.messages);
    expect(new Map([...chats].map(([guid, document]) => [guid, fieldsOf(document, CHAT_FIELDS)]))).toEqual(this.chats);
  }

  // The message's expected fields (from the owner, or from this sender), and its chat's lastMessageAt moved up to it.
  private expect(chat: FixtureChat, written: WrittenMessage, { text, from, receiptsAtMs, inlineReplyTo }: Omit<HistoryText, 'from'> & { from: string | null }): void {
    const at = (ms: number | undefined): Date | null => (ms === undefined ? null : new Date(ms));
    this.messages.set(written.guid, {
      chatGuid: chat.guid,
      rowid: written.rowid,
      isFromMe: from === null,
      senderHandle: from,
      senderName: null,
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
    this.chats.set(chat.guid, { service: chat.service, isGroup, displayName: isGroup ? HIKING_CREW : null, participantHandles: handles, lastMessageAt: new Date(written.sentAtMs) });
    this.written.push(written);
  }
}

/**
 * Writes the fixture history (F007 specs) in one transaction into Jane's one-to-one iMessage chat, a new one-to-one SMS
 * chat with SMS_FRIEND and a new "Hiking Crew" group of Jane and GROUP_MEMBER: 1,100 texts in turn across the three
 * chats, a minute apart (every 10th kept only in attributedBody, every 20th an inline reply to its chat's previous
 * text, 300 with delivered and read times, every other one from the owner), 40 system rows in the group, 50 tapbacks
 * from Jane on her chat's newest text (every 5th taken back right after), then 20 texts edited and 5 unsent.
 */
export function writeFixtureHistory(history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat): FixtureHistory {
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
 */
export async function heldAfterConfirmedCalls(syncCalls: SyncCallRecord, confirmed: number, budgetMs: number): Promise<SyncCall> {
  const made = syncCalls.calls.length;
  expect(made).toBeLessThanOrEqual(confirmed);
  syncCalls.answerWith((index) => (made + index === confirmed ? HELD : undefined));
  const held = await vi.waitFor(() => syncCalls.calls[confirmed] ?? expect.fail('the app has not made its next call yet'), { timeout: budgetMs, interval: NEXT_CALL_POLL_MS });
  expect(syncCalls.calls.slice(0, confirmed).map(({ status }) => status)).toEqual(Array.from({ length: confirmed }, () => ANSWERED_STATUS));
  return held;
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
