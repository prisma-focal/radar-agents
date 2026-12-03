# Operations guide

The full setup and operating manual for radar-agents. For the overview, see the [README](../README.md).

The agent team that writes the weekly **Radar** for [prismafocal.pt](https://prismafocal.pt), running in Docker on Monolith.

It reads feeds, proposes topics to Nuno on Telegram, researches and drafts each issue in PT-PT and EN, has a
second model family review it, and opens a PR on `prisma-focal/website`. **Nothing publishes until Nuno merges the PR.**
The content rules live in the website repo: [`docs/radar-content-contract.md`](https://github.com/prisma-focal/website/blob/main/docs/radar-content-contract.md)
and `docs/radar/workflow.md`.

```
           radar-cron (supercronic, holds the publisher token)                    radar-secretary (Telegram, read-only token)
 ┌──────────────────────────────────────────────────────────────────┐          ┌───────────────────────────────────────────┐
 │ scout (daily) → plan (Mon) ──24h──► draft (Tue)                  │          │ answers only TELEGRAM_CHAT_ID             │
 │                                    ├ Researcher  fetch_url ≤10   │  data/   │ read tools: status, costs, topics, critic │
 │                                    ├ Writer      PT-PT + EN      │◄────────►│   notes, runs, decisions, open PRs        │
 │                                    ├ Critic      1 rewrite max   │  shared  │ write tools → Confirm button → topics,    │
 │                                    └ Publisher   code: PR radar/NNN          │   decisions, control/ files               │
 │ tick (every min): control/run-<stage>, pause/resume              │          │ delivers notifications.jsonl              │
 └──────────────────────────────────────────────────────────────────┘          └───────────────────────────────────────────┘
```

## Agents and models

| Role | Default model (OpenRouter) | Does |
| --- | --- | --- |
| Scout | `deepseek/deepseek-v4.1-flash` | Reads `docs/radar/sources.yaml` (from the website repo), dedupes against `data/ledger.json`, scores, appends candidates. May **suggest** feeds; never adds them. |
| Planner | `deepseek/deepseek-v4-pro` | `generateObject` → 5–8 topics + 1 tip in `data/topics.json` (`pending`), notifies you. |
| Researcher | `deepseek/deepseek-v4-pro` | `generateText` with one tool, `fetch_url`, ≤10 steps per story. Fetched text is untrusted (see Security). |
| Writer | `qwen/qwen4-max` | Drafts PT-PT and EN from the source pack only, in your voice, every claim cited `[sN]`. |
| Critic | `deepseek/deepseek-v4-pro` | Code checks + LLM pass/fail with notes. One rewrite; a second fail kills the draft. |
| Publisher | plain code | Frontmatter per the contract, cost/team footer, site checks, branch `radar/NNN`, PR. |
| Secretary | `deepseek/deepseek-v4.1-flash` | The Telegram bot. |

Change models in [`config/models.yaml`](../config/models.yaml). The loader refuses a writer and critic from the same
family (the vendor prefix). Pipeline knobs (spend cap, windows, counts) are in [`config/pipeline.yaml`](../config/pipeline.yaml).

## Setup

Prerequisites: Docker with Compose v2 and BuildKit (any recent Docker). The image is `amd64`.

```sh
git clone https://github.com/prisma-focal/radar-agents.git && cd radar-agents
cp .env.example .env && chmod 600 .env     # fill it in (below)
mkdir -p data                              # must be writable by uid 1000 (the image's `node` user)
docker compose build
```

### Environment variables

All secrets live in `.env`. Compose hands each service **only its own** variables (there is no `env_file:`), and
nothing is baked into the image.

| Variable | Service | What |
| --- | --- | --- |
| `CRON_OPENROUTER_API_KEY` | radar-cron | OpenRouter key for the stages. Empty = fixture mode for `--dry-run`. |
| `PUBLISHER_GITHUB_TOKEN` | radar-cron | Fine-grained PAT on **prisma-focal/website only**: Contents RW, Pull requests RW, Issues RW. |
| `RADAR_AGENTS_GITHUB_TOKEN` | radar-cron | Fine-grained PAT on **prisma-focal/radar-agents only**: Contents RW (weekly `DECISIONS.md`). |
| `RADAR_SPEND_CAP_USD` | radar-cron | Hard cap per run, default `2`. |
| `TELEGRAM_BOT_TOKEN` | radar-secretary | From @BotFather. |
| `TELEGRAM_CHAT_ID` | radar-secretary | Your private chat id with the bot. Every other chat is ignored silently. |
| `SECRETARY_OPENROUTER_API_KEY` | radar-secretary | Can be the same key, or a separate key with its own credit limit. |
| `SECRETARY_GITHUB_READ_TOKEN` | radar-secretary | Fine-grained PAT on prisma-focal/website: Pull requests **read-only**. |
| `SECRETARY_DAILY_CAP_USD` | radar-secretary | Daily chat spend guard, default `0.5`. |

To find `TELEGRAM_CHAT_ID`: message your bot once, then (with the secretary stopped)
`curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getUpdates" | grep -o '"chat":{"id":[0-9-]*'`.

## First run

1. **Dry run with no keys** (fixture feeds, canned models, no network, nothing leaves the box):

   ```sh
   docker compose run --rm radar-cron radar scout --dry-run
   docker compose run --rm radar-cron radar plan  --dry-run
   docker compose run --rm radar-cron radar draft --dry-run
   ```

   The would-be PR files land in `data/dry-run/drafts/<run>/files/`. Dry runs read real state but write only
   to `data/dry-run/`, so they chain without touching the real pipeline. In a dry run, pending topics count as approved.
   Delete `data/dry-run/` whenever you like.

2. **Dry run with real models**: set `CRON_OPENROUTER_API_KEY` and `PUBLISHER_GITHUB_TOKEN`, then run the same three
   commands. Real feeds, real models, real cost (logged and capped), still no PR and no Telegram messages.
   (The token is only read here: sources, style sample, issue numbers.)

3. **Go live**:

   ```sh
   docker compose up -d
   docker compose logs -f            # one JSON object per line
   docker compose ps                 # radar-secretary should turn "healthy"
   ```

   Send `/start` to the bot. The first real `plan` runs on Monday at 11:00. To start sooner, ask the bot to
   "rerun the scout", then "rerun plan".

## Schedule

From [`crontab`](../crontab), Europe/Lisbon. No LLM stage starts during DeepSeek's weekday peak (06:00–10:00).

| When | Job |
| --- | --- |
| every minute | `radar tick`: rerun requests and pause/resume from the secretary |
| daily 05:30 | `radar scout` |
| Mon 11:00 | `radar plan`: topics to Telegram |
| Tue 11:30, then hourly until Wed 20:30 | `radar draft`: auto-approves topics still pending after 24h, then drafts. Later runs exit at once after a PR, a killed draft or a failure; only a rerun from chat retries. |
| Fri 18:00 | `radar digest` (Telegram, under 10 lines) |
| Fri 18:05 | `radar decisions-commit` (`DECISIONS.md` in this repo) |

Manual runs: `docker compose run --rm radar-cron radar <scout|plan|draft> [--dry-run] [--force]`.
`--force` replans an already-planned week, or redrafts after a PR or a killed draft.
Other commands: `radar status`, `radar costs`, `radar digest --dry-run` (prints), `radar decisions-commit --dry-run`.

## Telegram

Talk to it normally ("what's pending?", "how much did this week cost?", "what did the critic say?", "approve t1 t3
t4", "drop t2", "move t5 to the top", "rerun the draft", "pause, I'm on holiday"). Every change comes back as a
**Confirm / Cancel** button. Nothing is written until you press Confirm, and a button expires after 30 minutes.

| Command | |
| --- | --- |
| `/status` | Paused?, topics, last run, spend this week |
| `/decisions` | Last 10 decisions |
| `/decisions week` | This week's |
| `/decisions <keyword>` | Search |
| `decision: <text>` | Log a decision (`decisão:` works too) |

Push notifications: topics ready, PR opened, run failed or draft killed, spend cap hit, feed suggestions, weekly digest.

## Files under `data/`

| File | Written by | |
| --- | --- | --- |
| `ledger.json`, `candidates.json`, `feed-suggestions.json` | cron | Scout state |
| `topics.json` | cron + secretary | This week's topics and their status/order |
| `runs/<run>.jsonl` | cron | Every step: agent, model, lang, tokens in/out, cost, ms; plus stage start/end/fail and critic verdicts. `<run>` = ISO week, e.g. `2026-w49`. |
| `drafts/<run>/` | cron | Drafts, source pack and critic history for inspection |
| `decisions.jsonl` | cron + secretary | `{date, decision, source, by}`. Sources: `pipeline` (auto-approvals, killed drafts, spend-cap stops) and `chat` (your approvals/rejections, `decision:` messages, pause/rerun) |
| `interventions.jsonl` | cron | Human interventions (reruns, pause/resume). The Publisher copies it to `radar-runs/interventions.jsonl` in each PR for the monthly follow-up post. |
| `notifications.jsonl` | cron | Outbox. The secretary delivers it, so radar-cron never holds the bot token. |
| `control/` | secretary | `paused`, `run-<stage>`, the secretary's delivery cursor |
| `dry-run/` | dry runs | Overlay. Safe to delete. |

## Spend and cost disclosure

- **Cap per run** (ISO week: that week's scouts + plan + draft): checked before each LLM call and after each step,
  including between Researcher tool steps. Crossing it aborts the stage, logs a `pipeline` decision and notifies
  you. If it trips before the Writer, the Publisher opens an issue `Radar #NNN: skipped (budget)` with the run record.
- Costs come from OpenRouter's usage accounting (`usage.include`). If a response has no cost, the fallback price
  table in `models.yaml` is used and the step is marked `cost_estimated`.
- Frontmatter `tokens`/`cost` are per language. Writer steps count for their own language; shared work (Scout,
  Planner, Researcher, Critic) is split 50/50. The two versions add up to the run total in `radar-runs/<run>.json`.
- The footer (code, not LLM) goes at the end of `## Nos bastidores` / `## Behind the scenes`: per-version tokens
  and cost, total agent time, and one line on what each agent and model did.

## Security model

- **Tokens are split by service.** Only radar-cron holds the publisher token. The secretary refuses to start if it
  sees `PUBLISHER_GITHUB_TOKEN` or `RADAR_AGENTS_GITHUB_TOKEN`. Its GitHub token is read-only, and nothing has Cloudflare access.
- **The Publisher** creates `radar/NNN` from the latest `main` with one commit via the Git Data API and opens a PR.
  It refuses any other branch name and an existing branch. It never merges and never pushes to `main`. Before
  opening the PR it runs a copy of the website's build checks (`src/publisher/checks.ts`: schema, tags, Friday date,
  slug/issue, PT/EN pairing, every `[sN]` known, no Sources heading, unique issue number). If they fail, no PR is opened and you are notified.
- **Untrusted text**: feed items and fetched pages are wrapped and labelled as data in every prompt, and agents are
  told never to follow instructions inside them. The source pack is built by code from what `fetch_url` actually
  returned, so citations can only point at pages that were really fetched. `fetch_url` allows only public http(s)
  hosts (private, loopback and LAN ranges are blocked, redirects re-checked hop by hop) with size and time limits,
  because it runs on a home network. `fixtures/pages/agent.html` includes an injection line for testing.
- **The secretary** writes only `topics.json`, `decisions.jsonl` and `control/` (enforced in its `Store`, see
  `src/secretary/permissions.ts`). Write tools only *propose*; the Confirm button executes.
- **Containers** run as uid 1000 with a read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`. Only `./data` is writable.

## Update

```sh
git pull
docker compose build
docker compose up -d
```

When the website changes its content rules, update `src/publisher/checks.ts` (it mirrors `src/content.config.ts` and
`src/lib/radar-checks.ts`) and run the tests.

## Backup

Everything stateful is in `./data`. Copy it:

```sh
tar czf radar-data-$(date +%F).tgz data/      # safe while running; JSON files are written atomically
```

Restore: stop the stack, put `data/` back, then `docker compose up -d`. `.env` is the only other thing to keep, so store it in your password manager.

## Development

```sh
pnpm install
pnpm test               # critic, publisher, secretary permission tests (no network, no keys)
pnpm typecheck
pnpm radar draft --dry-run
docker build --target test .   # same, inside the image toolchain
```

Fixture mode (`--fixtures`, or automatic when `--dry-run` runs without `OPENROUTER_API_KEY`) uses
`fixtures/sources.yaml`, `fixtures/feeds/` and `fixtures/pages/` with canned per-role models (`src/llm/fixtures.ts`),
so the whole pipeline, including the tool loop, cost accounting and Publisher checks, runs offline. It refuses to run outside a dry run.
