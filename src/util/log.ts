/** One JSON object per line on stdout/stderr, so `docker compose logs -f` stays greppable. */
// Keep stdout pure JSON: the AI SDK's own console warnings (e.g. generateObject deprecation) are off.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

type Level = 'debug' | 'info' | 'warn' | 'error';

let quiet = process.env.RADAR_LOG_QUIET === '1';
export const setQuiet = (q: boolean) => {
  quiet = q;
};

function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (quiet && level !== 'error') return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

export const log = {
  debug: (msg: string, f?: Record<string, unknown>) => process.env.RADAR_DEBUG && emit('debug', msg, f),
  info: (msg: string, f?: Record<string, unknown>) => emit('info', msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => emit('warn', msg, f),
  error: (msg: string, f?: Record<string, unknown>) => emit('error', msg, f),
};

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
