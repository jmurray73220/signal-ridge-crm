# Signal Ridge CRM — Working Notes for Claude

Project context that's not obvious from reading the code or git log. Keep this short — it's loaded every session.

## Run locally

```
cd crm
npm run dev
```

Spins up server (`:3001`), client (`:5173/crm/`), and workflow client (`:5174/workflow/`) concurrently. Or double-click `launch.bat` at repo root.

## Deploy

Railway auto-deploys on push to `main`. Builds from `Dockerfile` per `railway.json`. Start: `node crm/server/dist/src/index.js`. No manual CLI step needed — just `git push origin main`.

The Postgres DB is the same one in dev and prod (Railway, hosted). `prisma migrate dev` writes to that prod DB. Be aware: every local migration lands in production immediately. Stop the dev server before running migrations or Prisma client regen will fail with EPERM.

## Repo layout

- `crm/client/` — Vite + React + TS, Tailwind. UI lives at `/crm/`.
- `crm/server/` — Express + Prisma + TS. Postgres on Railway.
- `crm/workflow-client/` — separate Vite app at `/workflow/`.
- `crm/server/prisma/schema.prisma` — single source of truth for the data model.

## Active feature: Client Briefing

The briefing wizard at `crm/client/src/components/ClientBriefingWizard.tsx` is the most recently overhauled piece. Five-step flow:
1. Client & Office
2. Reference Briefings — pick which past briefings to draw from
3. Meeting Details
4. Objectives & Talking Points (server pre-fills these from the references via `briefingApi.extractDraft`)
5. Review & Generate

Past briefings are uploaded on the **Past Briefings** tab on either an Office or a Client detail page (single underlying record visible from both). Storage: `BriefingDocument` table. Text extraction at upload time via `mammoth` (.docx) or `pdf-parse` (.pdf), stored on the row.

### Non-obvious decisions

- **Reference filter** is by `clientId` only, NOT also by `officeId`. Same client across multiple offices means the pool draws from all of them.
- **Bio section is conditional**: only emitted when the office's display name resolves to a current Member of Congress via the `findMember` lookup in `crm/server/src/services/memberLookup.ts`. Committees / staff orgs get no Bio.
- **Portrait lookup chain**:
  - Legislator data: `https://raw.githubusercontent.com/unitedstates/congress-legislators/main/legislators-current.yaml` parsed with `js-yaml`. The old theunitedstates.io mirror is HTTP 410 Gone since spring 2026 — do not use.
  - Senate portraits: `https://www.senate.gov/senators/PortraitImages/{BIOGUIDE}.jpg`
  - House portraits: `https://clerk.house.gov/images/members/{lowercase_bioguide}.jpg`
  - Match key: last name + chamber (sen/rep) + 2-letter state.
- **Pre-fill is non-destructive**: the extract-draft endpoint only fills empty fields in the wizard. If the user typed something, the pre-fill won't overwrite it.
- **Tag bank** suggests previously-used tags. Free-text tags accepted via Enter or the "+ Add 'X' as new tag" affordance. Client/Initiative names aren't auto-suggested as tags — use the structured fields for those.

## Open items / queued work

- **Drop `memberName`** on `Entity` entirely. The display `name` is sufficient now. Migration + scrub references in: client edit modal, server controllers, briefing prompt context, types.
- **Phase 3 — match Schumer briefing layout**: the file at `Client Briefing - Sen Schumer.docx` (repo root) is the layout target. Rewrite `crm/server/src/services/briefingDocx.ts` to match — font, sizing, portrait positioning (likely top-right with text-wrap), section spacing.

## Useful gotchas

- `[portrait] …` log lines in the dev terminal show whether the portrait lookup succeeded for a generation (looking up → match → fetched bytes).
- Migrations folder is `crm/server/prisma/migrations/`. Each one's `migration.sql` is committed; the Prisma client is regenerated on `npm install` and on `prisma migrate dev`.
- The `dutyboundpac-web` folder lives at `~/Documents/dutyboundpac-web` — that's a separate project (Cloudflare Pages + wrangler) with its own working notes if you stumble onto it.

## LFG training tool (marketing easter egg)

Typing `lfg` on any marketing page (outside a form field), or tapping the header site name 5 times quickly on a phone, opens `/lfg/`, a race-training app. Fully separate from the CRM (no CRM accounts, own signing key). Plain HTML/JS in `marketing/lfg/` (`lfg.js` app, `builder.js` plan builder); API in `crm/server/src/routes/training.ts`; state in the `LfgDocument` table via `services/trainingStore.ts` (key `state` = all races + days + PIN hashes as one JSON doc; `logo:<raceId>` = logo bytes). Seeded with the owner's London Marathon (id `london`, **Sat Apr 24, 2027**) from `src/data/londonPlan.ts` (generated from `London Marathon.xlsx`, corrected to 2027 dates; the xlsx is not committed).

- **Multiple races, one PIN per race.** Anyone can view any race and anyone can create one; the creator sets that race's 6-digit PIN at creation. Editing needs that race's PIN; unlocking sets an httpOnly cookie `lfg_<raceId>` (path `/api/training`, 90 days) that works for that race only. Changing a PIN logs out other devices. Throttle per race: 5 misses/15 min per client, 25/hr overall (in-memory).
- **`LFG_SET_PIN=<raceId>:<6 digits>`** (owner-only, Railway env): sets a race's PIN on boot. Used once at deploy to give `london` its PIN, and to reset a forgotten PIN. Remove the variable after it boots. A race with no PIN can't be edited at all.
- **Logos:** looked up automatically. First the race's English Wikipedia infobox (`logo`/`image` field) via the MediaWiki API; if none, Claude (`claude-opus-5-5`, web search + fetch, server-side refusal fallback beta enabled) proposes URLs, with Wikimedia API resolution and an official-page scrape as fallbacks. Server downloads with an SSRF guard, sniffs real image bytes, stores them in Postgres; SVGs served with a sandbox CSP. All-white SVGs get `ink: 'light'` (dark tile).
- **Plan builder** (client-side, `builder.js`): current + peak weekly miles, weekly increase % (default 10), run days, long-run day/cap, workout day, cutback cadence, taper weeks. Warns when the peak isn't reachable (suggests the % needed) or the increase is over 15%. Applies from today on via `PUT /races/:id/plan`; logged runs are never overwritten.
- **Workouts** (`workouts.js`): goal time → Daniels VDOT paces; speed day (mixed ¼-½-1-½ intervals, Yasso 800s, mile repeats, hills, 400/800/1600 ladder, halves + MP mile) and tempo day (progression, alternator, MP blocks) rotate by phase, sized to the week (fast work ~8–10%, race pace ~20%); some long runs finish at race pace. Days get `steps` (wu/run/rec/cd with pace ± range) and `suggested: true`; editing the workout clears `suggested`. Modeled on the owner’s coached Indy plan (not committed; it has the coach’s contact info). Races also have `runner` (required on create; London = Jon) and optional `goalSec`.
- `TRAINING_STORE_FILE=<dir>` swaps Postgres for local JSON files. Dev-only preview without touching the shared DB. Locally also set `MARKETING_PATH` to the repo's `marketing/` folder.
- `/api/training` is mounted before the catch-all `/api` router (which requires CRM auth).
- `?today=YYYY-MM-DD` on `/lfg/` previews any day of a cycle.
- **TODO: Strava sync.** Garmin auto-syncs to Strava; replace manual logging with Strava API (OAuth refresh token, pull runs → actualMiles/durationSec). Caveat: Strava API terms restrict showing a user's data to other viewers, and this page is public. Official Garmin Connect Developer Program is the alternative (business application, approval wait).
