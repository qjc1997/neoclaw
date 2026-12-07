/**
 * Send text messages to WeChat users via the iLink Bot API.
 *
 * Ported/trimmed from cc-weixin (MIT) — text only. WeChat renders plain text,
 * so markdown is flattened before sending. Media sending is a later phase.
 */

import { randomUUID } from 'node:crypto';
import { sendMessage } from './api.js';
import { MessageType, MessageState, MessageItemType } from './types.js';

/** Convert markdown to plain text (WeChat doesn't support markdown) */
export function markdownToPlainText(text: string): string {
  return (
    text
      // Code blocks → content only
      .replace(/```[\s\S]*?\n([\s\S]*?)```/g, '$1')
      // Inline code
      .replace(/`([^`]+)`/g, '$1')
      // Bold/italic
      .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/___(.+?)___/g, '$1')
      .replace(/__(.+?)__/g, '$1')
      .replace(/_(.+?)_/g, '$1')
      // Strikethrough
      .replace(/~~(.+?)~~/g, '$1')
      // Headers → text
      .replace(/^#{1,6}\s+/gm, '')
      // Links → text (URL)
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
      // Images → [alt]
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '[$1]')
      // Blockquotes
      .replace(/^>\s+/gm, '')
      // Horizontal rules
      .replace(/^[-*_]{3,}$/gm, '---')
      // Unordered lists
      .replace(/^[\s]*[-*+]\s+/gm, '- ')
      // Ordered lists (preserve)
      .replace(/^[\s]*(\d+)\.\s+/gm, '$1. ')
      // Clean up extra blank lines
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/**
 * WeChat caps a single message's length. Split long text into chunks on
 * paragraph/line boundaries so each sendMessage stays comfortably under the cap.
 */
export function splitForWeixin(text: string, maxLen = 2000): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let buf = '';
  for (const line of text.split('\n')) {
    if (buf.length + line.length + 1 > maxLen) {
      if (buf) chunks.push(buf);
      // A single very long line still needs hard splitting.
      if (line.length > maxLen) {
        for (let i = 0; i < line.length; i += maxLen) chunks.push(line.slice(i, i + maxLen));
        buf = '';
      } else {
        buf = line;
      }
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/** Send a text message (splitting if needed). Returns the last client_id. */
export async function sendText(params: {
  to: string;
  text: string;
  baseUrl: string;
  token: string;
  contextToken: string;
}): Promise<{ messageId: string }> {
  const { to, text, baseUrl, token, contextToken } = params;
  const plainText = markdownToPlainText(text);
  const parts = splitForWeixin(plainText);

  let lastClientId = '';
  for (const part of parts) {
    lastClientId = randomUUID();
    await sendMessage(baseUrl, token, {
      to_user_id: to,
      from_user_id: '',
      client_id: lastClientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      context_token: contextToken,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: part } }],
    });
  }

  return { messageId: lastClientId };
}
