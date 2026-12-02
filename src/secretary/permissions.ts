import { P } from '../state.ts';
import { DATA_DIR } from '../config.ts';
import { Store } from '../util/store.ts';

/**
 * The secretary's permission boundary, in one place so it can be tested.
 *
 * 1. Only one Telegram chat (TELEGRAM_CHAT_ID) is answered; everything else is dropped silently.
 * 2. On disk it may write only topics, decisions and control files.
 * 3. It must never hold the publisher's or the radar-agents write token.
 */

export function isSecretaryWritable(rel: string): boolean {
  return rel === P.topics || rel === `${P.topics}.lock` || rel === P.decisions || rel.startsWith(`${P.control}/`);
}

export const secretaryStore = (root = DATA_DIR) => new Store(root, { writable: isSecretaryWritable });

const FORBIDDEN_ENV = ['PUBLISHER_GITHUB_TOKEN', 'RADAR_AGENTS_GITHUB_TOKEN'];

export function assertSecretaryEnv(env: NodeJS.ProcessEnv = process.env) {
  const leaked = FORBIDDEN_ENV.filter((k) => env[k]);
  if (leaked.length) throw new Error(`the secretary must not hold write tokens: unset ${leaked.join(', ')}`);
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  if (!/^-?\d+$/.test(env.TELEGRAM_CHAT_ID ?? '')) throw new Error('TELEGRAM_CHAT_ID must be a numeric chat id');
}

/** Minimal shape of a grammY context, so the guard is testable without Telegram. */
export type ChatCtx = { chat?: { id: number }; from?: { id: number; is_bot?: boolean } };

/** True only for the configured private chat with you (chat id == your user id in a 1:1 chat). */
export function isAuthorized(ctx: ChatCtx, allowedChatId: number): boolean {
  return ctx.chat?.id === allowedChatId && !ctx.from?.is_bot;
}

export function authGuard(allowedChatId: number, onReject?: (ctx: ChatCtx) => void) {
  return async (ctx: ChatCtx, next: () => Promise<void>) => {
    if (!isAuthorized(ctx, allowedChatId)) {
      onReject?.(ctx);
      return; // no reply: don't reveal the bot to strangers
    }
    await next();
  };
}
