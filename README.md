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
| POST | `/activity/spans` | What's on screen: app, window, site, idle, locked, asleep (from the Mac tracker) |
| POST | `/activity/visits` | New browser history (Chrome; Safari with Full Disk Access) |
| POST | `/activity/speech` | Your own speech, transcribed on the Mac |
| POST | `/location` | Where you are (`lat`/`lon` or a `place` name) |
| GET/PUT/DELETE | `/places` | Named places (home, library, uni) with a radius |
| POST | `/phone/events` | iPhone Shortcuts: `app_open`, `app_close`, `arrive`, `leave`, `focus_on`, `focus_off`, `charger_on`, `sleep`, `wake` |
| GET | `/activity/timeline?date=` | The day as one list of sessions with categories |
| GET | `/activity/summary?date=` | Screen time, focus vs distraction, switches, longest focus, late night |
| GET | `/activity/daily?date=` | The evening summary text |
| GET | `/activity/now` | Recording state and the current best guess |
| GET | `/guesses?date=` / POST `/guesses/:id/answer` | Guesses with confidence; answer yes/no or in words |
| GET/PUT/DELETE | `/activity/categories` | Your own category rules (e.g. title "lecture" -> study) |
| POST | `/capture/pause` `{minutes}` or `{until:"tomorrow"}` / `/capture/resume` / GET `/capture/state` | Pause everything |
| DELETE | `/activity?date=` or `/activity?minutes=15` | Forget a day, or the last N minutes |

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

## Getting to know you (first launch)

Nothing to fill in. The first time the hub runs it sweeps everything that's already connected and
builds a starting picture: the people you're in touch with, courses and deadlines, routines
(lectures, when you usually start and wind down), places, ongoing projects, things you promised,
messages and emails that look like they're waiting on you, and the apps and services you use.

| Source | What's read | Kept |
| --- | --- | --- |
| Gmail | last 12 months, headers and Gmail's snippet (no bodies), promotions and social skipped | who, when, subject; snippets deleted when the sweep ends |
| Google Calendar | 6 months back and ahead, all your calendars except holidays | title, time, place, attendees |
| Google Drive | file list for the last 12 months, folder names | names and dates |
| Google Contacts, Tasks | saved and "other" contacts, open tasks | names, emails, phone numbers, task titles |
| QMplus | deadlines the hub already syncs | |
| Messages (iMessage, SMS) | last 12 months | who, when, direction, and cues like "asked a question" or "said I'll"; **never the text** |
| Apple Notes | titles and folders | **never note bodies**; locked notes skipped |
| Contacts on this Mac | names for phone numbers and emails | |
| Files | documents in Documents, Desktop and Downloads you opened in the last 6 months (Spotlight) | names, folders, dates; never contents |
| Browser history | Chrome, Brave, Edge, Arc, Safari, last 90 days | one row per site per day; banks, health and other excluded sites dropped |
| Apps | names of installed apps | |
| Screenpipe | last 30 days | app and window names per day; never screen text |

It is gentle on the Mac: one small step at a time at low priority, quick while the Mac is idle,
locked or charging, slow while you're using it, and it stops below 30% battery, when the Mac is
busy, or when recording is paused. Everything is resumable: restarts, sleep and lost Wi-Fi just
pick up where it left off. The local model is used only for a few small questions (how you know
your top people, whether an email really waits on you), at most `BOOTSTRAP_LLM_PER_HOUR` times an
hour and only while the Mac is idle with enough charge. It runs again every week for anything new.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/bootstrap/status` | Progress per source, counts of what was found, a few highlights |
| POST | `/bootstrap/pause` / `/bootstrap/resume` | Pause or resume it |
| POST | `/bootstrap/restart` | Forget what it found and start over |
| GET | `/bootstrap/profile?kind=person` | What it concluded (person, commitment, course, deadline, routine, place, project, open_loop, service), with evidence |
| GET | `/bootstrap/services` | Services you seem to use and how the assistant can read each |

**One Google sign-in covers everything**: Gmail, Calendar, Drive, Contacts and Tasks, all read-only.
If you connected Google before Contacts and Tasks were added, the menu shows "One more Google
sign-in"; it's the same account. In Google Cloud, also enable the **People API** and the
**Google Tasks API** for the project.

**Messages, Notes, Safari and Contacts need Full Disk Access** for the program running the hub.
Until it's granted those sources show "Needs Full Disk Access" and everything else carries on; once
granted they're read automatically within a few hours (or at the next hub restart). Grant it in
System Settings > Privacy & Security > Full Disk Access to the real `node` binary
(`realpath $(which node)`); a Homebrew upgrade of Node changes that path.

## Run the Mac app

1. Install and start [Screenpipe](https://screenpi.pe) and grant it Screen Recording and Accessibility.
   Copy its local API key.
2. `cd mac && swift run` (or open `Package.swift` in Xcode and press Run). Requires macOS 14+.
3. Open Settings from the menu-bar icon: hub URL, hub token, Screenpipe key.

Capture runs every 60 seconds. Password managers, banking and private browser windows are
skipped by default; edit the lists in Settings. Pause from the menu bar at any time.

## Always-on tracking

The assistant watches what you do, see, say and where you go, so it can work out what you're
up to and help without you typing anything in.

| What | How | Cost to the Mac |
| --- | --- | --- |
| App, window title, website, idle, lock, sleep | Native tracker in the Mac app: app switches arrive as events, a 5 s timer reads the title (30 s when idle, stopped while the screen sleeps) | Near zero |
| Browser history | Chrome's history file (Safari with Full Disk Access), read only when it changed | Near zero |
| Screen text | Screenpipe in `low_impact` mode: captures on change, OCR at 1280 px, media kept 2 days | Low |
| Speech | Screenpipe, microphone only, silence skipped, Whisper turbo (quantized) on the GPU in batches. Only the voice named as yours is kept; other people and the Mac's own sound are dropped | Moderate while talking, none in silence |
| Place | iPhone Shortcuts automations (arrive/leave a place) | None on the Mac |
| Phone apps, focus, charger | iPhone Shortcuts automations | None on the Mac |

**Guessing.** Every minute the hub combines the clues: window and site, screen text, your own
speech, place, the calendar, the phone and your open tasks. Rules go first (a document title and
something you said that both match a task is 90% sure). The local model only runs when the
picture changed, the rules are under 80% sure, at most every 5 minutes, and not on low battery.
Each guess has a confidence. Under 60% it asks one quick yes/no in the menu (daytime, at most
every 30 minutes, never in the middle of a focus stretch), and your answers become examples
for later guesses.

**Nudges.** 25 of the last 30 minutes on one distracting site while a class is on or something
is due within 48 h; 90 minutes without a break; still on the laptop after 00:30. At 21:00, a
one-line summary of the day. The morning plan uses yesterday's focus pattern to size work blocks.

**Control.** The menu-bar icon is a red dot while recording and a pause sign when paused. Pause
15 min, 1 h or until 7am, from the Mac or the iPhone (the pause is kept by the hub and survives
restarts; nothing captured during a pause is kept). "Forget the last 15 minutes" deletes it
everywhere. Screenpipe keeps its own 2-day local recording even while paused.

### First run on the Mac

1. Restart Screenpipe with `scripts/start-screenpipe.command` and allow **Microphone** for Terminal.
2. In the menu, a "Which voice is yours?" list appears after you've talked a bit. Tap your line once.
3. Settings > "Turn on" Accessibility for window titles (the app works without it, app names only).

### iPhone (Shortcuts)

The hub stays on 127.0.0.1. To reach it from the phone, install Tailscale on the Mac and the
iPhone and run `tailscale serve --bg 8787` on the Mac; the phone then uses
`https://<mac-name>.<tailnet>.ts.net`. In Shortcuts > Automation, create personal automations
(Run Immediately, notifications off), each running "Get Contents of URL":
POST `<url>/phone/events`, header `Authorization: Bearer <PHONE_TOKEN>`, JSON body
`{"type":"arrive","value":"library"}` (or `leave`, `app_open` with the app name, `focus_on`, `charger_on`, `sleep`, `wake`).
Add places once with `PUT /places {"label":"library","lat":51.5246,"lon":-0.0405}`.

## Privacy

- Everything stays on this Mac: Screenpipe, the hub and the model all run locally. The hub listens on 127.0.0.1 only.
- Password managers, banking and health sites, and private browser windows are never recorded
  (Mac filters first, the hub checks again). URLs are stored without query strings.
- Speech: only your own voice is kept; other people's speech is dropped before it reaches the hub.
- Raw screen text and speech are deleted after 48 hours; the timeline after 30 days
  (`RAW_RETENTION_HOURS`, `ACTIVITY_RETENTION_DAYS`). Deleted rows are overwritten on disk.
  Keep FileVault on (`fdesetup status`) so the database is encrypted at rest.
- Screen text is filtered and grouped on the Mac before it is sent; screenshots never leave the Mac.
- The hub only accepts requests carrying your token.
- The assistant never sends messages, deletes anything or spends money on its own.

## Status

Phase 1 scaffold. Not yet built: resume-point detection on the Mac, iMessage reading,
background browsing, notifications/nudges, iPhone app.
