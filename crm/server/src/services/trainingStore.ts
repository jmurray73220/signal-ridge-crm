import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import prisma from './prisma';
import { LONDON_PLAN } from '../data/londonPlan';

/**
 * State for the LFG training tool (/lfg/ on the marketing site).
 *
 * Standalone by design — nothing here touches CRM data or CRM auth. Everything
 * lives in LfgDocument rows: key "state" holds the whole tool state (races,
 * their days, each race's own PIN hash); key "logo:<raceId>" holds one race
 * logo image.
 *
 * TRAINING_STORE_FILE=<dir or .json path> swaps Postgres for local JSON files —
 * a dev-only escape hatch so the tool can be previewed without touching the
 * shared Railway database (which local dev otherwise writes to directly).
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Day {
  date: string; // YYYY-MM-DD
  plannedMiles: number | null;
  workout: string | null;
  notes: string | null;
  coachNotes: string | null;
  actualMiles: number | null;
  durationSec: number | null;
  feel: number | null; // 1–5
  logNotes: string | null;
  loggedAt: string | null;
  // Structured workout from the plan builder (warm-up, reps, recoveries…).
  steps?: Step[] | null;
  // True for workouts the plan builder suggested; cleared once someone edits it.
  suggested?: boolean;
}

export interface Step {
  k: 'wu' | 'run' | 'rec' | 'cd';
  mi: number;
  p: number | null; // target pace, seconds per mile
  r: number;        // ± seconds around the target
  lbl: string | null;
}

export type LogoStatus = 'none' | 'searching' | 'found' | 'failed' | 'removed';

export interface Race {
  id: string;
  pinHash: string | null; // each race has its own PIN; null = not set yet
  name: string;
  runner?: string | null; // who's running it, so two people can share a race name
  goalSec?: number | null; // goal finish time; the builder sets paces from it
  location: string | null;
  raceDate: string; // YYYY-MM-DD
  distance: number; // miles
  startDate: string; // Monday the plan starts
  createdAt: string;
  // ink: 'light' = a white/light logo that needs a dark tile behind it.
  logo: { status: LogoStatus; imageUrl?: string; pageUrl?: string; ink?: 'light' | 'dark'; updatedAt: string };
  days: Day[];
}

export interface LfgState {
  version: 2;
  races: Race[];
}

export interface LogoDoc {
  mime: string;
  base64: string;
}

// ─── Document store ───────────────────────────────────────────────────────────

interface DocStore {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

function fileStore(target: string): DocStore {
  // Accept either a directory or a legacy ".json" path (use its directory).
  const dir = target.endsWith('.json') ? target.replace(/\.json$/, '') : target;
  const file = (key: string) => path.join(dir, key.replace(/[^a-z0-9_-]/gi, '_') + '.json');
  return {
    async get<T>(key: string) {
      const f = file(key);
      return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as T) : null;
    },
    async set(key, value) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file(key), JSON.stringify(value));
    },
    async del(key) {
      const f = file(key);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    },
  };
}

function prismaStore(): DocStore {
  return {
    async get<T>(key: string) {
      const row = await prisma.lfgDocument.findUnique({ where: { key } });
      return row ? (row.data as unknown as T) : null;
    },
    async set(key, value) {
      const data = value as any;
      await prisma.lfgDocument.upsert({ where: { key }, create: { key, data }, update: { data } });
    },
    async del(key) {
      await prisma.lfgDocument.deleteMany({ where: { key } });
    },
  };
}

export const docs: DocStore = process.env.TRAINING_STORE_FILE
  ? fileStore(path.resolve(process.env.TRAINING_STORE_FILE))
  : prismaStore();

// ─── Dates ────────────────────────────────────────────────────────────────────

const DAY_MS = 86400000;

function toUTC(s: string): number {
  const [y, m, d] = s.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromUTC(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

export function isDate(s: unknown): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromUTC(toUTC(s)) === s;
}

/** Monday on or before the date. */
export function mondayOf(s: string): string {
  const t = toUTC(s);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // Mon=0
  return fromUTC(t - dow * DAY_MS);
}

export function addDays(s: string, n: number): string {
  return fromUTC(toUTC(s) + n * DAY_MS);
}

/** Inclusive list of dates from the Monday of start to the Sunday of the race week. */
export function planRange(startDate: string, raceDate: string): string[] {
  const from = toUTC(mondayOf(startDate));
  const to = toUTC(addDays(mondayOf(raceDate), 6));
  const out: string[] = [];
  for (let t = from; t <= to; t += DAY_MS) out.push(fromUTC(t));
  return out;
}

// ─── Builders ─────────────────────────────────────────────────────────────────

export function blankDay(date: string): Day {
  return {
    date, plannedMiles: null, workout: null, notes: null, coachNotes: null,
    actualMiles: null, durationSec: null, feel: null, logNotes: null, loggedAt: null,
  };
}

export function isLogged(d: Day): boolean {
  return d.actualMiles != null;
}

export function newId(): string {
  return crypto.randomBytes(6).toString('hex');
}

function seedState(): LfgState {
  const now = new Date().toISOString();
  const race: Race = {
    id: 'london',
    pinHash: null, // set once at deploy via LFG_SET_PIN (see below)
    name: 'London Marathon',
    runner: 'Jon',
    location: 'London',
    raceDate: '2027-04-24',
    distance: 26.2,
    startDate: LONDON_PLAN[0].date,
    createdAt: now,
    logo: { status: 'none', updatedAt: now },
    days: LONDON_PLAN.map(d => ({ ...blankDay(d.date), ...d })),
  };
  return { version: 2, races: [race] };
}

// ─── Load / mutate ────────────────────────────────────────────────────────────

let seeded: Promise<void> | null = null;

async function ensureSeeded(): Promise<void> {
  if (!seeded) {
    seeded = (async () => {
      const existing = await docs.get<LfgState>('state');
      // (Version 1 only ever existed in local dev, so it is simply re-seeded.)
      if (!existing || existing.version !== 2) await docs.set('state', seedState());
      else {
        // London predates the runner field.
        const london = existing.races.find(r => r.id === 'london');
        if (london && london.runner === undefined) { london.runner = 'Jon'; await docs.set('state', existing); }
      }
      // Owner-only PIN setter, used to give the seeded London race its PIN at
      // deploy and to reset a forgotten PIN: LFG_SET_PIN=<raceId>:<6 digits>.
      // Set it in Railway, let it boot once, then delete the variable.
      const set = process.env.LFG_SET_PIN?.match(/^([a-z0-9]+):(\d{6})$/i);
      if (set) {
        const s = (await docs.get<LfgState>('state'))!;
        const race = s.races.find(r => r.id === set[1]);
        if (race) {
          race.pinHash = await bcrypt.hash(set[2], 10);
          await docs.set('state', s);
          console.log(`[lfg] PIN set for race "${race.id}" by LFG_SET_PIN — remove the variable now`);
        } else {
          console.log(`[lfg] LFG_SET_PIN: no race with id "${set[1]}"`);
        }
      } else if (process.env.LFG_SET_PIN) {
        console.log('[lfg] LFG_SET_PIN ignored: expected <raceId>:<6 digits>');
      }
    })().catch(err => { seeded = null; throw err; });
  }
  return seeded;
}

export async function readState(): Promise<LfgState> {
  await ensureSeeded();
  return (await docs.get<LfgState>('state'))!;
}

// Writes are serialized so two quick taps can't clobber each other's changes.
let chain: Promise<unknown> = Promise.resolve();

export function mutate<T>(fn: (s: LfgState) => T | Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const s = await readState();
    const result = await fn(s);
    await docs.set('state', s);
    return result;
  });
  chain = run.catch(() => undefined);
  return run;
}

export function findRace(s: LfgState, id: string): Race | undefined {
  return s.races.find(r => r.id === id);
}
