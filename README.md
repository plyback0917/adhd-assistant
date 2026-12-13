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
Gmail / Google Calendar / Drive (read-only) ----------> hub (5/10/30 min) -> rules -> alerts + triage -> tasks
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
| GET | `/alerts?unseen=1` | Things that need a look (flight changes, security notices, expiring accounts, due today) |
| POST | `/alerts/:id/seen` | Dismiss an alert |
| GET | `/schedule?days=2` | Upcoming calendar events |
| POST | `/sync/google` | Check Gmail, Calendar and Drive now |
| GET | `/sync/status` | Last run and error for each account sync |
| GET | `/auth/google/start` | Connect Google (open in a browser on the Mac; no token, this Mac only) |

## Connect Google (once)

1. In Google Cloud: create a project, enable the Gmail, Google Calendar and Google Drive APIs,
   set the OAuth consent screen to External and **publish it** (in Testing mode Google expires
   the sign-in every 7 days), and create an OAuth client of type **Desktop app**.
2. Put its id and secret in `hub/.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, restart the hub.
3. Open <http://127.0.0.1:8787/auth/google/start> on the Mac, choose your account, then
   "Advanced > Go to … (unsafe)" (it's your own unverified app) and Allow.

Access is read-only (`gmail.readonly`, `calendar.readonly`, `drive.metadata.readonly`). The token
is stored in `hub/data/google-token.json` (mode 600). If Google revokes it (password change,
6 months unused) the menu shows "Reconnect Google".

How mail is handled: Promotions, Social and newsletters are skipped. Rules catch travel changes,
security notices, payment problems, things expiring and deadlines, and alert straight away.
Everything else that looks personal (and anything from `UNIVERSITY_DOMAINS`) goes to the local
model, a few per poll, which turns requests into tasks. Calendar moves and cancellations in the
next 7 days alert; meetings never become tasks. Notifications: at most 3 per 10 minutes, and
between 23:00 and 07:00 only travel and security alerts pop up. They only fire while the Mac is awake.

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
