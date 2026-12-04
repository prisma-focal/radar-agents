import fs from 'node:fs';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import type { ModelMessage } from 'ai';
import { P, type Notification } from '../state.ts';
import { formatDecision, listDecisions, recordDecision } from '../records.ts';
import { statusView } from '../views.ts';
import { errMsg, log } from '../util/log.ts';
import { authGuard } from './permissions.ts';
import { execute, PendingActions } from './actions.ts';
import { chat, DailyBudget, type SecretaryDeps } from './agent.ts';

export const HEARTBEAT = process.env.SECRETARY_HEARTBEAT ?? '/tmp/secretary-heartbeat';

/** Handlers that don't need the LLM. Exported for tests. */
export function handleDecisionsCommand(deps: Pick<SecretaryDeps, 'store'>, arg: string): string {
  const list = listDecisions(deps.store, arg.trim() || undefined);
  if (!list.length) return arg ? `No decisions match "${arg}".` : 'No decisions yet.';
  return list.map(formatDecision).join('\n');
}

export function handleDecisionMessage(deps: Pick<SecretaryDeps, 'store'>, text: string, by: string): string | undefined {
  const m = /^decis(?:ion|ão):\s*(.+)$/is.exec(text.trim());
  if (!m) return undefined;
  recordDecision(deps.store, m[1].trim(), 'chat', by);
  return `Logged: ${m[1].trim()}`;
}

export function createBot(token: string, chatId: number, deps: SecretaryDeps, opts: { editor: string; dailyCapEur: number; eurPerUsd: number }) {
  const bot = new Bot(token);
  const history: ModelMessage[] = [];
  const budget = new DailyBudget(opts.dailyCapEur / opts.eurPerUsd, `€${opts.dailyCapEur}`);
  const pending = deps.pending;

  bot.use(authGuard(chatId, (ctx) => log.warn('ignored update from unauthorised chat', { chat: ctx.chat?.id, from: ctx.from?.id })) as never);

  bot.command('start', (ctx) => ctx.reply('Radar secretary here. Ask me about status, costs, topics, PRs. Commands: /status, /decisions [week|keyword].'));
  bot.command('status', (ctx) => ctx.reply(JSON.stringify(statusView(deps.store), null, 2)));
  bot.command('decisions', (ctx) => ctx.reply(handleDecisionsCommand(deps, String(ctx.match ?? ''))));

  bot.callbackQuery(/^(ok|no):(\w+)$/, async (ctx) => {
    const [, verb, id] = ctx.match as RegExpMatchArray;
    if (verb === 'no') {
      pending.cancel(id);
      await ctx.answerCallbackQuery({ text: 'Cancelled' });
      await ctx.editMessageText(`✖ Cancelled: ${ctx.callbackQuery.message?.text?.replace(/^Confirm: /, '') ?? ''}`);
      return;
    }
    const p = pending.take(id);
    if (!p) {
      await ctx.answerCallbackQuery({ text: 'Expired or already handled' });
      return;
    }
    try {
      const done = execute(deps.store, p.action, opts.editor);
      await ctx.answerCallbackQuery({ text: 'Done' });
      await ctx.editMessageText(`✅ ${done}`);
    } catch (e) {
      await ctx.answerCallbackQuery({ text: 'Failed' });
      await ctx.editMessageText(`⚠️ ${p.summary} failed: ${errMsg(e)}`);
    }
  });

  bot.on('message:text', async (ctx: Context) => {
    const text = ctx.message!.text!;
    const logged = handleDecisionMessage(deps, text, opts.editor);
    if (logged) return void (await ctx.reply(logged));
    await ctx.replyWithChatAction('typing');
    try {
      const { reply, proposed } = await chat(deps, history, text, budget);
      await ctx.reply(reply.slice(0, 4000));
      for (const p of proposed) {
        await ctx.reply(`Confirm: ${p.summary}`, { reply_markup: new InlineKeyboard().text('✅ Confirm', `ok:${p.id}`).text('✖ Cancel', `no:${p.id}`) });
      }
    } catch (e) {
      log.error('secretary chat failed', { error: errMsg(e) });
      await ctx.reply(`Sorry, that failed: ${errMsg(e)}`);
    }
  });

  bot.catch((err) => log.error('bot error', { error: errMsg(err.error) }));
  return bot;
}

/**
 * Deliver new lines of data/notifications.jsonl (written by radar-cron). The cursor lives in
 * data/control/secretary-cursor.json. On first start it skips the backlog rather than replaying it.
 */
export async function deliverNotifications(deps: Pick<SecretaryDeps, 'store'>, send: (text: string) => Promise<unknown>) {
  const all = deps.store.readJsonl<Notification>(P.notifications);
  const cursor = deps.store.readJson<{ count: number } | null>(P.secretaryCursor, null);
  if (!cursor) {
    deps.store.writeJson(P.secretaryCursor, { count: all.length });
    return 0;
  }
  let sent = 0;
  for (const n of all.slice(cursor.count)) {
    const icon = { topics_ready: '📋', pr_opened: '🔀', revised: '✏️', run_failed: '❌', spend_cap: '💸', digest: '🗓', feed_suggestions: '📡', info: 'ℹ️' }[n.kind];
    await send(`${icon} ${n.text}`.slice(0, 4000));
    sent++;
    deps.store.writeJson(P.secretaryCursor, { count: cursor.count + sent });
  }
  return sent;
}

export function touchHeartbeat() {
  fs.writeFileSync(HEARTBEAT, new Date().toISOString());
}
