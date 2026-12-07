/**
 * WeChat (iLink Bot) gateway for NeoClaw.
 *
 * Connects NeoClaw to a personal WeChat account through Tencent's official iLink
 * Bot API (product name ClawBot). It long-polls `getupdates` for messages sent
 * to the bot's DM conversation, dispatches them to the agent, and sends replies
 * back via `sendmessage`.
 *
 * Scope of this MVP: TEXT private-chat messages only. Incoming media is noted as
 * a placeholder (not downloaded); outgoing replies are plain text. Access is
 * restricted by an explicit allowlist of iLink user ids (config.allowedUserIds).
 *
 * The transport layer (api/login/send/accounts/types) is ported from cc-weixin
 * (https://github.com/qufei1993/cc-weixin, MIT).
 */

import { logger } from '../../utils/logger.js';
import type { RunResponse } from '../../agents/types.js';
import type { Gateway, InboundMessage, MessageHandler, ReplyFn } from '../types.js';
import { getUpdates } from './api.js';
import { sendText } from './send.js';
import { loadAccount, type AccountData } from './accounts.js';
import { MessageType, MessageItemType } from './types.js';
import type { WeixinMessage, MessageItem } from './types.js';

const log = logger('weixin-gateway');

export interface WeixinConfig {
  /**
   * iLink user ids allowed to talk to the bot. When empty, the gateway runs in
   * "bootstrap" mode: it does not dispatch to the agent, but replies to each
   * sender with their own user id so you can add it here, then restart.
   */
  allowedUserIds?: string[];
}

export class WeixinGateway implements Gateway {
  readonly kind = 'weixin';

  private _config: WeixinConfig;
  private _account: AccountData | null = null;
  private _handler: MessageHandler | null = null;
  private _abort = new AbortController();
  private _stopped = false;

  /** userId → latest context_token (required to reply within a conversation). */
  private readonly _contextTokens = new Map<string, string>();
  /** Deduplication of processed message ids. */
  private readonly _seen = new Set<string>();
  private readonly MAX_SEEN = 10000;
  /** Users already told "you are not authorized" (reply once per process). */
  private readonly _notified = new Set<string>();

  constructor(config: WeixinConfig) {
    this._config = config;
  }

  async start(handler: MessageHandler): Promise<void> {
    this._account = loadAccount();
    if (!this._account?.token) {
      throw new Error(
        'WeChat gateway: not logged in. Run `bun run src/gateway/weixin/cli-login.ts` to scan the QR code first.'
      );
    }
    this._handler = handler;
    this._stopped = false;
    this._abort = new AbortController();

    const allow = this._config.allowedUserIds ?? [];
    log.info(
      `Starting WeChat gateway (userId=${this._account.userId ?? 'unknown'}, allowlist=${allow.length} ids)...`
    );

    await this._pollLoop();
  }

  async stop(): Promise<void> {
    this._stopped = true;
    this._abort.abort();
    this._handler = null;
    this._contextTokens.clear();
    this._seen.clear();
    this._notified.clear();
  }

  /**
   * Proactively message a user. iLink requires a conversation `context_token`,
   * which only exists after that user has messaged the bot, so this can only
   * reach users we've heard from in this process. No-ops otherwise.
   */
  async send(chatId: string, response: RunResponse): Promise<void> {
    if (!this._account?.token) return;
    const contextToken = this._contextTokens.get(chatId);
    if (!contextToken) {
      log.warn(`WeChat send: no context_token for ${chatId}; cannot send proactively.`);
      return;
    }
    try {
      await sendText({
        to: chatId,
        text: response.text,
        baseUrl: this._account.baseUrl,
        token: this._account.token,
        contextToken,
      });
    } catch (err) {
      log.error(`WeChat send failed for ${chatId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ── Poll loop ───────────────────────────────────────────────

  private async _pollLoop(): Promise<void> {
    const account = this._account!;
    let cursor = '';
    let consecutiveErrors = 0;
    let pollHealthy = false;

    while (!this._abort.signal.aborted && !this._stopped) {
      try {
        const resp = await getUpdates(account.baseUrl, account.token, cursor, this._abort.signal);

        if (resp.errcode === -14) {
          log.warn('WeChat session expired (errcode -14). Pausing 30s — re-login may be needed.');
          await this._sleep(30000);
          continue;
        }
        if (resp.ret !== 0 && resp.ret !== undefined) {
          throw new Error(`getUpdates ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg ?? ''}`);
        }

        if (!pollHealthy) {
          log.info(resp.msgs?.length ? 'WeChat polling OK' : 'WeChat polling OK (connected, waiting for messages)');
          pollHealthy = true;
        }
        consecutiveErrors = 0;
        if (resp.get_updates_buf) cursor = resp.get_updates_buf;

        for (const msg of resp.msgs ?? []) {
          this._handleMessage(msg);
        }
      } catch (err: unknown) {
        if (this._abort.signal.aborted) break;
        pollHealthy = false;
        consecutiveErrors++;
        log.warn(`WeChat poll error (${consecutiveErrors}): ${err instanceof Error ? err.message : err}`);
        if (consecutiveErrors >= 3) {
          await this._sleep(30000);
          consecutiveErrors = 0;
        } else {
          await this._sleep(2000);
        }
      }
    }
    log.info('WeChat poll loop stopped.');
  }

  private _handleMessage(msg: WeixinMessage): void {
    if (msg.message_type !== MessageType.USER) return;
    const fromUserId = msg.from_user_id;
    if (!fromUserId) return;

    if (msg.context_token) this._contextTokens.set(fromUserId, msg.context_token);
    const contextToken = msg.context_token ?? this._contextTokens.get(fromUserId) ?? '';

    // Dedup
    const msgId = String(msg.message_id ?? '');
    if (msgId) {
      if (this._seen.has(msgId)) return;
      this._seen.add(msgId);
      if (this._seen.size > this.MAX_SEEN) this._seen.clear();
    }

    // Access control
    const allow = this._config.allowedUserIds ?? [];
    const authorized = allow.length > 0 && allow.includes(fromUserId);
    if (!authorized) {
      this._replyUnauthorized(fromUserId, contextToken, allow.length === 0);
      return;
    }

    const text = this._extractText(msg.item_list);
    log.info(`WeChat message ${msgId || '(no id)'} from ${fromUserId}: ${text ? `${text.length} chars` : 'no text, ignored'}`);
    if (!text) return;

    const inbound: InboundMessage = {
      id: msgId || `${fromUserId}:${Date.now()}`,
      text,
      chatId: fromUserId,
      authorId: fromUserId,
      gatewayKind: this.kind,
      meta: { contextToken, fromUserId },
    };

    const reply: ReplyFn = async (response) => {
      const account = this._account;
      if (!account?.token) return;
      const body = response.isError ? `⚠️ ${response.text}` : response.text;
      try {
        await sendText({
          to: fromUserId,
          text: body,
          baseUrl: account.baseUrl,
          token: account.token,
          contextToken: this._contextTokens.get(fromUserId) || contextToken,
        });
      } catch (err) {
        log.error(`WeChat reply failed for ${fromUserId}: ${err instanceof Error ? err.message : err}`);
      }
    };

    if (!this._handler) return;
    // Fire-and-forget: the dispatcher owns per-conversation queueing. Blocking
    // the poll loop on agent completion would stall message intake.
    this._handler(inbound, reply).catch((err) => {
      log.error(`WeChat handler error for ${fromUserId}: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** Flatten item_list to text; media becomes a bracketed placeholder (MVP). */
  private _extractText(items?: MessageItem[]): string {
    if (!items) return '';
    const parts: string[] = [];
    for (const item of items) {
      if (item.type === MessageItemType.TEXT && item.text_item?.text) {
        parts.push(item.text_item.text);
      } else if (item.type === MessageItemType.VOICE) {
        // iLink may include a server-side transcription on the voice item.
        if (item.voice_item?.text) parts.push(`[语音] ${item.voice_item.text}`);
        else parts.push('[语音]（暂不支持识别内容）');
      } else if (item.type === MessageItemType.IMAGE) {
        parts.push('[图片]（当前版本暂不处理图片内容）');
      } else if (item.type === MessageItemType.FILE) {
        parts.push(`[文件] ${item.file_item?.file_name ?? ''}（当前版本暂不处理文件内容）`);
      } else if (item.type === MessageItemType.VIDEO) {
        parts.push('[视频]（当前版本暂不处理视频内容）');
      }
    }
    return parts.join('\n').trim();
  }

  private _replyUnauthorized(fromUserId: string, contextToken: string, bootstrap: boolean): void {
    if (this._notified.has(fromUserId)) return;
    this._notified.add(fromUserId);
    log.info(`WeChat message from ${bootstrap ? 'un-allowlisted' : 'unauthorized'} user: ${fromUserId}`);
    const account = this._account;
    if (!account?.token || !contextToken) return;
    const msg = bootstrap
      ? `✅ 已连接，但尚未设置白名单。你的 user_id 是：\n${fromUserId}\n\n把它加入 NeoClaw 配置 weixin.allowedUserIds 后重启即可对话。`
      : `⛔ 未授权。你的 user_id 是：\n${fromUserId}`;
    sendText({ to: fromUserId, text: msg, baseUrl: account.baseUrl, token: account.token, contextToken }).catch(
      (err) => log.warn(`WeChat failed to send unauthorized notice: ${err instanceof Error ? err.message : err}`)
    );
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
