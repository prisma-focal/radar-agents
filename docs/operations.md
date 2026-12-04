# Operations guide

The full setup and operating manual for radar-agents. For the overview, see the [README](../README.md).

The agent team that writes **Radar**, the feed of short AI articles on [prismafocal.pt](https://prismafocal.pt), running in Docker on Monolith.

It reads feeds, keeps a rolling queue of topics that Nuno approves on Telegram, and turns each topic into one short
standalone article (120-250 words) in PT-PT and EN. A second model family reviews it, and each article gets its own PR
on `prisma-focal/website`. There is no weekly issue and no fixed calendar: Radar is at least weekly, not weekly by definition. **Nothing publishes until Nuno merges the PR.**
The content rules live in the website repo: [`docs/radar-content-contract.md`](https://github.com/prisma-focal/website/blob/main/docs/radar-content-contract.md)
and `docs/radar/workflow.md`.

```
           radar-cron (supercronic, holds the publisher token)                    radar-secretary (Telegram, read-only token)
 ┌──────────────────────────────────────────────────────────────────┐          ┌───────────────────────────────────────────┐
 │ scout (daily) → plan (daily, tops up queue) ─72h─► draft (2-hourly) │          │ answers only TELEGRAM_CHAT_ID             │
 │                    one topic per run ├ Researcher  fetch_url ≤6  │  data/   │ read tools: status, costs, topics, critic │
 │                                    ├ Writer      PT-PT, then EN  │◄────────►│   notes, runs, decisions, open PRs        │
 │                                    ├ Critic      1 rewrite max   │  shared  │ write tools → Confirm button → topics,    │
 │                                    └ Publisher   code: PR radar/NNN          │   decisions, control/ files               │
 │ tick (every min): control/run-<stage>, pause/resume              │          │ delivers notifications.jsonl              │
 └──────────────────────────────────────────────────────────────────┘          └───────────────────────────────────────────┘
```

## Agents and models

| Role | Default model (OpenRouter) | Does |
| --- | --- | --- |
| Scout | `deepseek/deepseek-v4.1-flash` | Reads `docs/radar/sources.yaml` (from the website repo), dedupes against `data/ledger.json`, scores, appends candidates. May **suggest** feeds; never adds them. |
| Planner | `deepseek/deepseek-v4-pro` | `generateObject` → tops the queue in `data/topics.json` up to `queue.target` open topics (at most `queue.max_new_per_plan` per run), each tagged news, tools, productivity or numbers. A tip is just a `productivity` topic. Notifies you. |
| Researcher | `deepseek/deepseek-v4-pro` | `generateText` with one tool, `fetch_url`, ≤6 steps per article. Fetched text is untrusted (see Security). |
| Writer | `qwen/qwen4-max` | Writes one 120-250 word article, PT-PT first and then EN, each written natively from the source pack (not translated), in your voice, every claim cited `[sN]`. |
| Critic | `deepseek/deepseek-v4-pro` | Code checks (citations, length, no headings, "real" used at most once, no CJK) + LLM pass/fail with notes, including literal-translation Portuguese. One rewrite; a second fail kills the draft. |
| Publisher | plain code | Frontmatter per the contract (`kind: article`, `cost_eur`, the `team` table data), site checks, branch `radar/NNN`, PR. |
| Reviser | `qwen/qwen4-max` | Applies your review comments on an open `radar/NNN` PR (see below). |
| Secretary | `deepseek/deepseek-v4.1-flash` | The Telegram bot. |

Change models in [`config/models.yaml`](../config/models.yaml). The loader refuses a writer and critic from the same
family (the vendor prefix). Pipeline knobs (spend cap and EUR rate, queue size, pacing limits, article length) are in [`config/pipeline.yaml`](../config/pipeline.yaml).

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
| `RADAR_SPEND_CAP_EUR` | radar-cron | Hard cap per ISO week in euros, default `3`. |
| `TELEGRAM_BOT_TOKEN` | radar-secretary | From @BotFather. |
| `TELEGRAM_CHAT_ID` | radar-secretary | Your private chat id with the bot. Every other chat is ignored silently. |
| `SECRETARY_OPENROUTER_API_KEY` | radar-secretary | Can be the same key, or a separate key with its own credit limit. |
| `SECRETARY_GITHUB_READ_TOKEN` | radar-secretary | Fine-grained PAT on prisma-focal/website: Pull requests **read-only**. |
| `SECRETARY_DAILY_CAP_EUR` | radar-secretary | Daily chat spend guard in euros, default `0.5`. |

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
   (The token is only read here: sources, style sample, article numbers.)

3. **Go live**:

   ```sh
   docker compose up -d
   docker compose logs -f            # one JSON object per line
   docker compose ps                 # radar-secretary should turn "healthy"
   ```

   Send `/start` to the bot. The first real `plan` runs at 11:00 the next day. To start sooner, ask the bot to
   "rerun the scout", then "rerun plan".

## Schedule and pacing

From [`crontab`](../crontab), Europe/Lisbon. No LLM stage starts during DeepSeek's weekday peak (06:00–10:00).
Radar has no publishing calendar: jobs run often and the limits in `config/pipeline.yaml` set the pace.

| When | Job |
| --- | --- |
| every minute | `radar tick`: rerun requests and pause/resume from the secretary |
| daily 05:30 | `radar scout` |
| daily 11:00 | `radar plan`: tops the queue up to `queue.target` open topics (a no-op when full); new topics go to Telegram |
| every 2h, 11:30–21:30 | `radar draft`: auto-approves topics pending for 72h, then writes **one** article if the pacing limits allow |
| every 15 min, 07:00–23:45 | `radar revise`: applies your PR review comments (see Reviewing a PR) |
| Fri 18:00 | `radar digest` (Telegram, under 10 lines) |
| Fri 18:05 | `radar decisions-commit` (`DECISIONS.md` in this repo) |

Pacing limits (`articles:` in `pipeline.yaml`): at least `min_hours_between` (20h) between two draft attempts, at most
`max_per_week` (5) articles a week, and no new draft while `max_open_prs` (2) Radar PRs wait for your review.
A failed or killed topic leaves the queue; the next run moves on to the next approved topic.

Manual runs: `docker compose run --rm radar-cron radar <scout|plan|draft> [--dry-run] [--force]`.
`--force` plans even when the queue is full, or drafts now ignoring the pacing limits (and, with nothing approved, retries the last failed topic). A rerun from chat always uses `--force`.
Other commands: `radar status`, `radar costs`, `radar digest --dry-run` (prints), `radar decisions-commit --dry-run`.

## Reviewing a PR

Review the PR on GitHub as usual: comment on a line ("corta esta frase", "proponho: …") or leave a general comment.
You don't edit the files yourself. Once you've stopped commenting for `revise.quiet_minutes` (15 min), the Reviser:

1. reads every new comment from the logins in `editor_github`, plus both article files and their sources (re-fetched);
2. applies them in one call: your proposed wording almost verbatim, content changes in both languages, cuts made
   cleanly. It never adds a fact the sources don't support, even if a comment states it: it says so in its reply;
3. runs the same checks as the Publisher (citations, 120-250 words, no headings, the site's rules), with one retry;
4. pushes one commit to the PR branch (never forced, never `main`) and replies to each comment, starting with
   "🤖 **Radar Reviser:**". The replies use the publisher token, so on GitHub they show that token's owner;
5. adds its tokens and cost to the article's disclosure and a `reviser` row to the making-of table;
6. keeps each comment in `data/editor-feedback.jsonl`. The Writer sees the latest `editor_lessons` (12) of them as
   lessons when it drafts the next article.

If the checks still fail, nothing is committed: it explains on the PR and notifies you. Comment again, or edit by hand.
Replying to one of its replies with a new instruction counts as a new comment. Merge when you're happy.

## Telegram

Talk to it normally ("what's pending?", "how much did this week cost?", "what did the critic say?", "approve t1 t3
t4", "drop t2", "move t5 to the top", "put t3 back in the queue", "rerun the draft", "pause, I'm on holiday"). Every change comes back as a
**Confirm / Cancel** button. Nothing is written until you press Confirm, and a button expires after 30 minutes.

| Command | |
| --- | --- |
| `/status` | Paused?, topic queue, last run, spend this week (€) |
| `/decisions` | Last 10 decisions |
| `/decisions week` | This week's |
| `/decisions <keyword>` | Search |
| `decision: <text>` | Log a decision (`decisão:` works too) |

Push notifications: new topics, PR opened, run failed or draft killed, spend cap hit, feed suggestions, the Friday digest.

## Files under `data/`

| File | Written by | |
| --- | --- | --- |
| `ledger.json`, `candidates.json`, `feed-suggestions.json` | cron | Scout state |
| `topics.json` | cron + secretary | The rolling topic queue: status, order, tag, and for written topics the attempt, PR and number. A file from the old weekly pipeline is converted on read. |
| `runs/<run>.jsonl` | cron | Every step: agent, model, lang, tokens in/out, cost, ms; plus stage start/end/fail and critic verdicts. `<run>` = ISO week, e.g. `2026-w49`. |
| `drafts/<run>/` | cron | Drafts, source pack and critic history for inspection |
| `decisions.jsonl` | cron + secretary | `{date, decision, source, by}`. Sources: `pipeline` (auto-approvals, killed drafts, spend-cap stops) and `chat` (your approvals/rejections, `decision:` messages, pause/rerun) |
| `editor-feedback.jsonl` | cron | Every review comment the Reviser applied: the line, your comment. The Writer's lessons. |
| `interventions.jsonl` | cron | Human interventions (reruns, pause/resume). The Publisher copies it to `radar-runs/interventions.jsonl` in each PR for an occasional follow-up post. |
| `notifications.jsonl` | cron | Outbox. The secretary delivers it, so radar-cron never holds the bot token. |
| `control/` | secretary | `paused`, `run-<stage>`, the secretary's delivery cursor |
| `dry-run/` | dry runs | Overlay. Safe to delete. |

## Spend and cost disclosure

- **Everything is in euros.** OpenRouter bills in USD; `eur_per_usd` in `pipeline.yaml` converts for caps, messages,
  PRs and frontmatter (`cost_eur`). The run ledger (`data/runs/`) keeps the raw USD.
- **Weekly cap** (`spend_cap_eur`, every scout, plan and draft in that ISO week): checked before each LLM call and after each step,
  including between Researcher tool steps. Crossing it aborts the stage, logs a `pipeline` decision and notifies
  you. If it trips before the Writer, the Publisher opens an issue `Radar #NNN: skipped (budget)` with the run record.
- Costs come from OpenRouter's usage accounting (`usage.include`). If a response has no cost, the fallback price
  table in `models.yaml` is used and the step is marked `cost_estimated`.
- **Per article:** its own research, writing and review, plus the scouting and planning done since the previous
  attempt, so every step is counted in exactly one article. Frontmatter `tokens`/`cost_eur` are per language: Writer
  steps count for their own language; shared work is split 50/50. The two versions add up to the total in
  `radar-runs/NNN-slug.json`.
- **The making-of table** is data, not prose: the Publisher writes `team` (role, model, what it did, in the post's
  language), `agent_minutes` and `critic_rounds` to the frontmatter, and the site renders the table.

## Security model

- **Tokens are split by service.** Only radar-cron holds the publisher token. The secretary refuses to start if it
  sees `PUBLISHER_GITHUB_TOKEN` or `RADAR_AGENTS_GITHUB_TOKEN`. Its GitHub token is read-only, and nothing has Cloudflare access.
- **The Publisher** creates `radar/NNN` from the latest `main` with one commit via the Git Data API and opens a PR.
  It refuses any other branch name and an existing branch. It never merges and never pushes to `main`. Before
  opening the PR it runs a copy of the website's build checks (`src/publisher/checks.ts`: schema, tags,
  slug/number, PT/EN pairing, every `[sN]` known, no Sources heading, unique number). If they fail, no PR is opened and you are notified.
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
