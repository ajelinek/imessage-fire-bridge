// F006 fixtures beyond F005's sync-support: chat.db rows written with the links Messages sets between a chat's messages
// (TSM005's inline replies). No fixture opens the real chat.db.
import type { FixtureChat, FixtureMessages, MessageOptions, WrittenMessage } from './sync-support.js';

/**
 * A message's links to earlier ones in its chat: the chat's previous message, which Messages names on most rows
 * (reply_to_guid), and for an inline reply the message it answers (thread_originator_guid).
 */
export type MessageLinks = { previous: WrittenMessage; inlineReplyTo?: WrittenMessage };

/**
 * Writes a message into this chat as sync-support's write does, linked as Messages links it: reply_to_guid the
 * previous message's Messages ID, and thread_originator_guid the answered message's for an inline reply (none for a
 * plain text).
 */
export function writeLinked(messages: FixtureMessages, chat: FixtureChat, { previous, inlineReplyTo }: MessageLinks, options: MessageOptions): WrittenMessage {
  const links = { reply_to_guid: previous.guid, ...(inlineReplyTo === undefined ? {} : { thread_originator_guid: inlineReplyTo.guid }) };
  return messages.write(chat, { ...options, columns: { ...options.columns, ...links } });
}
