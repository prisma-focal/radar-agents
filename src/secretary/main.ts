import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { loadModels, loadPipeline } from '../config.ts';
import { GitHub } from '../publisher/github.ts';
import { errMsg, log } from '../util/log.ts';
import { PendingActions } from './actions.ts';
import { createBot, deliverNotifications, touchHeartbeat } from './bot.ts';
import { assertSecretaryEnv, secretaryStore } from './permissions.ts';

async function main() {
  assertSecretaryEnv();
  if (!process.env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is not set');
  const chatId = Number(process.env.TELEGRAM_CHAT_ID);
  const models = loadModels();
  const cfg = loadPipeline();
  const modelId = models.roles.secretary;
  const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY, baseURL: process.env.OPENROUTER_BASE_URL || undefined });
  const store = secretaryStore();
  const readToken = process.env.GITHUB_READ_TOKEN;

  const deps = {
    store,
    pending: new PendingActions(),
    model: openrouter.chat(modelId, { usage: { include: true } }),
    modelId,
    github: readToken ? { client: new GitHub(readToken), repo: cfg.website_repo } : undefined,
  };
  const bot = createBot(process.env.TELEGRAM_BOT_TOKEN!, chatId, deps, {
    editor: cfg.editor,
    dailyCapEur: Number(process.env.SECRETARY_DAILY_CAP_EUR ?? 0.5),
    eurPerUsd: cfg.eur_per_usd,
  });

  touchHeartbeat();
  const poll = async () => {
    try {
      await deliverNotifications(deps, (text) => bot.api.sendMessage(chatId, text));
      touchHeartbeat();
    } catch (e) {
      log.error('notification delivery failed', { error: errMsg(e) });
    }
  };
  const timer = setInterval(poll, 15_000);
  await poll();

  const stop = () => {
    clearInterval(timer);
    void bot.stop();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  log.info('secretary starting', { model: modelId, chat: '(configured)', github: !!readToken });
  await bot.start({ drop_pending_updates: false, onStart: (me) => log.info('bot online', { username: me.username }) });
}

main().catch((e) => {
  log.error('secretary crashed', { error: errMsg(e) });
  process.exit(1);
});
