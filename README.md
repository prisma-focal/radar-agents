<div align="center">

# 📡 radar-agents

**A small team of AI agents that researches and writes _Radar_, a feed of short AI articles from [Prisma Focal](https://prismafocal.pt).**

Each article is short, standalone, written natively in Portuguese (PT-PT) and English, cites its sources, and is reviewed by a human before it goes live.

[![Read Radar](https://img.shields.io/badge/read-prismafocal.pt-0b7285?style=flat-square)](https://prismafocal.pt)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white)
![Node.js ≥ 26](https://img.shields.io/badge/node-%E2%89%A5%2026-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)
![Docker](https://img.shields.io/badge/runs%20on-Docker-2496ed?style=flat-square&logo=docker&logoColor=white)
![Human in the loop](https://img.shields.io/badge/human-in%20the%20loop-f59f00?style=flat-square)

[How it works](#how-it-works) · [The team](#the-agent-team) · [Quick start](#quick-start) · [Operations guide](docs/operations.md)

</div>

---

## Why

Radar is an experiment in running agents in production the honest way: on a cheap self-hosted box, with a hard
spend cap, a full cost breakdown in euros on every article, and a person who has the final say. The agents do the reading,
researching and first drafts. **Nothing is published until a human merges the pull request.**

## How it works

```mermaid
flowchart LR
    A[📰 Feeds] --> S[Scout<br/><sub>daily</sub>]
    S --> P[Planner<br/><sub>tops up the queue</sub>]
    P -->|topics| T{{👤 Telegram<br/>approve / reorder}}
    T --> R[Researcher]
    R --> W[Writer<br/><sub>PT-PT + EN</sub>]
    W --> C[Critic]
    C -->|one rewrite| W
    C -->|pass| PB[Publisher]
    PB --> PR[🔀 One PR per article<br/>on the website]
    PR -->|👤 review comments| RV[Reviser]
    RV -->|commit + replies| PR
    PR -->|👤 merge| L[🌐 Live on prismafocal.pt]
```

1. **Scout** reads a curated list of feeds every day, removes duplicates and scores what's new.
2. **Planner** keeps a small queue of topics topped up and sends new ones to Telegram for approval. One topic = one article.
3. **Researcher** fetches the original sources for the next approved topic and builds a source pack.
4. **Writer** writes a 120-250 word article, Portuguese first, then English, each from the sources (not a translation), citing every claim.
5. **Critic** checks the draft with a model from a _different_ family. It gets one rewrite; a second fail drops the draft.
6. **Publisher** (plain code, no LLM) runs the website's build checks and opens a pull request.
7. **Reviser** reads the editor's review comments on that pull request and applies them: one commit, one reply per comment. Each comment is also kept as a lesson the Writer sees next time.

There's no weekly issue and no fixed calendar. Drafting runs often, and simple limits (a gap between articles, a
weekly maximum, no pile-up of unreviewed PRs) set the pace.

A Telegram **secretary** bot sits alongside: ask it what's pending, what this week cost, or what the critic said.
Every change it proposes needs a tap on **Confirm**.

## The agent team

| Agent | Model (via OpenRouter) | Job |
| --- | --- | --- |
| 🔭 Scout | `deepseek/deepseek-v4.1-flash` | Finds and scores candidate stories |
| 🗂️ Planner | `deepseek/deepseek-v4-pro` | Keeps the topic queue topped up |
| 🔎 Researcher | `deepseek/deepseek-v4-pro` | Reads the original sources (up to 6 fetches per article) |
| ✍️ Writer | `qwen/qwen4-max` | Writes PT-PT and EN natively, every claim cited |
| 🧐 Critic | `deepseek/deepseek-v4-pro` | Pass/fail review with notes |
| 📦 Publisher | plain code | Cost in euros, making-of table, site checks, pull request |
| ✏️ Reviser | `qwen/qwen4-max` | Applies the editor's PR review comments |
| 💬 Secretary | `deepseek/deepseek-v4.1-flash` | The Telegram assistant |

Models are set in [`config/models.yaml`](config/models.yaml). The config loader refuses a Writer and Critic from the
same model family, so a draft is never marked by its own author.

## Guardrails

- 💸 **Hard weekly spend cap** in euros, checked before every model call. Every article discloses its models, tokens, cost and agent time.
- 🧾 **Grounded citations.** The source pack is built by code from pages that were actually fetched, so a citation can't point at something the agents made up.
- 🛡️ **Untrusted input stays data.** Feed items and web pages are labelled as untrusted in every prompt, and the fetch tool only reaches public hosts.
- 🔑 **Split credentials.** Only the pipeline can open pull requests. The chat bot gets a read-only token and refuses to start if it sees a write token.
- 🔒 **Locked-down containers.** Non-root user, read-only filesystem, all capabilities dropped. Only `./data` is writable.
- 👤 **A human merges.** The Publisher never merges and never pushes to `main`.

## Quick start

You need Docker with Compose v2. The first run needs **no API keys**: it uses fixture feeds and canned models, and
nothing leaves your machine.

```sh
git clone https://github.com/prisma-focal/radar-agents.git && cd radar-agents
cp .env.example .env && mkdir -p data
docker compose build

docker compose run --rm radar-cron radar scout --dry-run
docker compose run --rm radar-cron radar plan  --dry-run
docker compose run --rm radar-cron radar draft --dry-run
```

The article that _would_ have become a pull request lands in `data/dry-run/drafts/<week>/<topic>/files/`.

To run it for real, fill in `.env` (OpenRouter, GitHub and Telegram tokens) and start the stack with
`docker compose up -d`. The [operations guide](docs/operations.md) covers every variable, the schedule and pacing limits, the
Telegram commands, backups and the full security model.

## Development

```sh
pnpm install
pnpm test        # offline: no network, no keys
pnpm typecheck
pnpm radar draft --dry-run
```

## Project layout

```
src/
  agents/      Researcher, Writer, Critic and the fetch tool
  stages/      scout, plan, draft: the pipeline
  publisher/   site checks and the GitHub pull request
  secretary/   the Telegram bot and its write permissions
  llm/         model calls, cost accounting, offline fixtures
config/        models, pipeline knobs, sources, style samples
fixtures/      offline feeds and pages for dry runs and tests
docs/          operations guide
```

Weekly decisions made by the pipeline and in chat are logged to [`DECISIONS.md`](DECISIONS.md).

---

<div align="center">

Built by **[Prisma Focal](https://prismafocal.pt)**: AI advisory and team training in Portugal.

**[Read Radar →](https://prismafocal.pt)**

</div>
