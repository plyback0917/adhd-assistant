# ADHD Assistant

An always-on personal assistant for people with ADHD. It watches what happens on your
devices, works out what needs you, and plans your day, without you typing tasks in.

Plan: [Always-on ADHD assistant: architecture and MVP plan](https://claude.ai/artifact/1QyfhthnbwysvCQj446VZL)

## What's here (phase 1: hub + Mac)

| Folder | What it is |
| --- | --- |
| `hub/` | TypeScript service that stores activity, tracks tasks and deadlines, syncs QMplus, triages events with Claude and writes the morning plan |
| `mac/` | Swift menu-bar app that reads screen activity from [Screenpipe](https://screenpi.pe), filters out private apps, and streams it to the hub |

```
Screenpipe (local capture) -> Mac app (filter, group) -> hub /events -> triage -> tasks
QMplus calendar link ---------------------------------> hub (every 2h) ----------> tasks
                                                         hub /plan/today -> morning plan
```

## Run the hub

```bash
cd hub
npm install
cp .env.example .env      # fill in HUB_TOKEN and MOODLE_ICAL_URL
ant auth login            # or set ANTHROPIC_API_KEY
set -a; . ./.env; set +a
npm start                 # http://localhost:8787
npm test                  # unit tests, no API calls
```

Endpoints (all need `Authorization: Bearer $HUB_TOKEN` except `/health`):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/events` | Batch of captured activity from a device |
| GET | `/tasks` | Open tasks with their latest resume point |
| POST | `/tasks/:id/done` | Mark a task done |
| POST | `/resume-points` | Save where you left off on a task |
| GET | `/plan/today` | Write today's plan |
| POST | `/sync/moodle` | Pull QMplus deadlines now |

## Run the Mac app

1. Install and start [Screenpipe](https://screenpi.pe) and grant it Screen Recording and Accessibility.
   Copy its local API key.
2. `cd mac && swift run` (or open `Package.swift` in Xcode and press Run). Requires macOS 14+.
3. Open Settings from the menu-bar icon: hub URL, hub token, Screenpipe key.

Capture runs every 60 seconds. Password managers, banking and private browser windows are
skipped by default; edit the lists in Settings. Pause from the menu bar at any time.

## Privacy

- Screen text is filtered and grouped on the Mac before it is sent; screenshots never leave the Mac.
- The hub only accepts requests carrying your token.
- The assistant never sends messages, deletes anything or spends money on its own.

## Status

Phase 1 scaffold. Not yet built: resume-point detection on the Mac, iMessage reading,
background browsing, notifications/nudges, iPhone app.

## Design tooling for Claude Code

`.claude/` sets up design help for any Claude Code session in this repo:

- **frontend-design** (Anthropic plugin) for building new screens.
- **Impeccable** (`/impeccable critique`, `audit`, `quieter`, `polish`) for reviewing UI. Apache-2.0.
- **web-design-guidelines** (Vercel, MIT, vendored in `.claude/skills/`) to audit `hub/web/` against accessibility and UX rules.

Claude Code asks once to trust the two plugin marketplaces the first time the repo is opened.
Why these were chosen: https://claude.ai/artifact/HhfGn1Nrcb74vZWNkDe6A7
