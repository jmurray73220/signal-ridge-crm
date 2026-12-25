import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  docs, readState, mutate, findRace, planRange, mondayOf, blankDay, isLogged, isDate, newId,
  Day, Race, LogoDoc, Step,
} from '../services/trainingStore';
import { startLogoSearch, needsAutoSearch } from '../services/lfgLogo';

/**
 * API for the LFG training tool (/lfg/ on the marketing site).
 *
 * Fully separate from CRM accounts. Anyone can view any race and anyone can
 * create one. Each race has its own 6-digit PIN, chosen when the race is
 * created; editing a race needs that race's PIN. Entering it mints a cookie
 * scoped to that one race ("lfg_<raceId>"), so unlocking one race never
 * unlocks another. The seeded London race gets its PIN from LFG_SET_PIN at
 * deploy (see trainingStore.ts); until then it can't be edited at all.
 */

const router = Router();

const COOKIE_PATH = '/api/training';
const SESSION_DAYS = 90;
const MAX_WEEKS = 52;

// Signing key for LFG sessions, derived so it can never validate a CRM token
// (or vice versa). Without JWT_SECRET, a per-boot random key is used: sessions
// just reset on restart.
const KEY = crypto
  .createHmac('sha256', process.env.JWT_SECRET || crypto.randomBytes(32))
  .update('lfg-race-edit-v1')
  .digest();

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function fail(res: Response, err: unknown) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  throw err;
}

// ─── Per-race PIN sessions ────────────────────────────────────────────────────

const cookieName = (raceId: string) => `lfg_${raceId}`;

/** Ties a session to the PIN it was issued under, so changing the PIN logs out old devices. */
function pinVersion(hash: string): string {
  return crypto.createHash('sha256').update(hash).digest('hex').slice(0, 16);
}

function canEdit(req: Request, race: Race): boolean {
  const token = req.cookies?.[cookieName(race.id)];
  if (!token || !race.pinHash) return false;
  try {
    const p = jwt.verify(token, KEY) as { r?: string; pv?: string };
    return p.r === race.id && p.pv === pinVersion(race.pinHash);
  } catch {
    return false;
  }
}

function issueSession(res: Response, raceId: string, pinHash: string) {
  const token = jwt.sign({ r: raceId, pv: pinVersion(pinHash) }, KEY, { expiresIn: `${SESSION_DAYS}d` });
  res.cookie(cookieName(raceId), token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: COOKIE_PATH,
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  });
}

async function requireEdit(req: Request, res: Response, next: NextFunction) {
  try {
    const race = findRace(await readState(), req.params.id);
    if (!race) return res.status(404).json({ error: 'No such race' });
    if (!canEdit(req, race)) return res.status(401).json({ error: 'Locked', hasPin: !!race.pinHash });
    next();
  } catch (err) {
    next(err);
  }
}

const validPin = (p: unknown): p is string => typeof p === 'string' && /^\d{6}$/.test(p);

// ─── Wrong-PIN throttle ───────────────────────────────────────────────────────
// A 6-digit PIN is only safe if guessing is slow. Per client per race: 5 misses
// per 15 min. Per race overall: 25 misses per hour, which also covers clients
// that rotate IPs or spoof X-Forwarded-For. In-memory is fine for a single
// Railway instance; a restart only resets the window.

const PER_CLIENT_MAX = 5;
const PER_CLIENT_WINDOW = 15 * 60 * 1000;
const PER_RACE_MAX = 25;
const PER_RACE_WINDOW = 60 * 60 * 1000;
const misses = new Map<string, number[]>();

function clientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd || '').split(',')[0].trim();
  return first || req.socket.remoteAddress || 'unknown';
}

function recent(key: string, windowMs: number): number[] {
  const now = Date.now();
  const list = (misses.get(key) || []).filter(t => now - t < windowMs);
  if (list.length) misses.set(key, list); else misses.delete(key);
  return list;
}

function throttled(req: Request, raceId: string): boolean {
  return recent(`c:${raceId}:${clientIp(req)}`, PER_CLIENT_WINDOW).length >= PER_CLIENT_MAX
    || recent(`r:${raceId}`, PER_RACE_WINDOW).length >= PER_RACE_MAX;
}

function recordMiss(req: Request, raceId: string) {
  for (const key of [`c:${raceId}:${clientIp(req)}`, `r:${raceId}`]) {
    misses.set(key, [...(misses.get(key) || []), Date.now()]);
  }
}

// ─── Validation ───────────────────────────────────────────────────────────────

type PlanFields = Pick<Day, 'plannedMiles' | 'workout' | 'notes' | 'coachNotes' | 'steps'>;
type LogFields = Pick<Day, 'actualMiles' | 'durationSec' | 'feel' | 'logNotes'>;

function miles(v: unknown, field: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 200) throw new HttpError(400, `${field} must be between 0 and 200`);
  return Math.round(n * 100) / 100;
}

function text(v: unknown, field: string, max = 2000): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  return v.trim().slice(0, max) || null;
}

const STEP_KINDS = ['wu', 'run', 'rec', 'cd'];

function steps(v: unknown): Step[] | null {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v) || v.length > 80) throw new HttpError(400, 'steps must be a list of up to 80 steps');
  return v.map((s: any) => {
    if (!s || typeof s !== 'object' || !STEP_KINDS.includes(s.k)) throw new HttpError(400, 'Bad workout step');
    const mi = Number(s.mi);
    if (!Number.isFinite(mi) || mi <= 0 || mi > 50) throw new HttpError(400, 'Step distance out of range');
    let p: number | null = null;
    if (s.p !== null && s.p !== undefined) {
      p = Math.round(Number(s.p));
      if (!Number.isFinite(p) || p < 120 || p > 1800) throw new HttpError(400, 'Step pace out of range');
    }
    const r = Math.round(Number(s.r) || 0);
    return { k: s.k, mi: Math.round(mi * 100) / 100, p, r: Math.max(0, Math.min(60, r)), lbl: text(s.lbl, 'step label', 80) };
  });
}

function goalSec(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 300 || n > 24 * 3600) throw new HttpError(400, 'Goal time out of range');
  return n;
}

function parseDayPatch(body: any): Partial<PlanFields & LogFields> {
  const out: Partial<PlanFields & LogFields> = {};
  if ('steps' in body) out.steps = steps(body.steps);
  if ('plannedMiles' in body) out.plannedMiles = miles(body.plannedMiles, 'plannedMiles');
  if ('actualMiles' in body) out.actualMiles = miles(body.actualMiles, 'actualMiles');
  for (const k of ['workout', 'notes', 'coachNotes', 'logNotes'] as const) {
    if (k in body) out[k] = text(body[k], k);
  }
  if ('durationSec' in body) {
    const v = body.durationSec;
    if (v === null || v === '') out.durationSec = null;
    else {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n) || n < 0 || n > 48 * 3600) throw new HttpError(400, 'durationSec out of range');
      out.durationSec = n;
    }
  }
  if ('feel' in body) {
    const v = body.feel;
    if (v === null || v === '') out.feel = null;
    else if ([1, 2, 3, 4, 5].includes(Number(v))) out.feel = Number(v);
    else throw new HttpError(400, 'feel must be 1-5');
  }
  return out;
}

interface RaceFields { name: string; runner: string | null; goalSec: number | null; location: string | null; raceDate: string; distance: number; startDate: string }

function parseRaceFields(body: any, base?: Race): RaceFields {
  const name = 'name' in body ? text(body.name, 'name', 120) : base?.name ?? null;
  if (!name) throw new HttpError(400, 'Race name is required');
  const runner = 'runner' in body ? text(body.runner, 'runner', 60) : base?.runner ?? null;
  if (!base && !runner) throw new HttpError(400, 'Who’s running it?');
  const goal = 'goalSec' in body ? goalSec(body.goalSec) : base?.goalSec ?? null;
  const location = 'location' in body ? text(body.location, 'location', 120) : base?.location ?? null;
  const raceDate = 'raceDate' in body ? body.raceDate : base?.raceDate;
  if (!isDate(raceDate)) throw new HttpError(400, 'Race date is required');
  const startDate = 'startDate' in body ? body.startDate : base?.startDate;
  if (!isDate(startDate)) throw new HttpError(400, 'Training start date is required');
  const distance = 'distance' in body ? miles(body.distance, 'distance') : base?.distance ?? null;
  if (!distance) throw new HttpError(400, 'Race distance is required');
  if (mondayOf(startDate) > raceDate) throw new HttpError(400, 'Training has to start before race day');
  if (planRange(startDate, raceDate).length > MAX_WEEKS * 7) throw new HttpError(400, `Plans are limited to ${MAX_WEEKS} weeks`);
  return { name, runner, goalSec: goal, location, raceDate, distance, startDate: mondayOf(startDate) };
}

/** Give a race exactly the days in its range, keeping existing data. */
function applyRange(race: Race) {
  const range = planRange(race.startDate, race.raceDate);
  const keep = new Set(range);
  const stranded = race.days.filter(d => !keep.has(d.date) && isLogged(d));
  if (stranded.length) {
    throw new HttpError(409, `You have logged runs outside those dates (e.g. ${stranded[0].date}). Keep the plan around them.`);
  }
  const byDate = new Map(race.days.map(d => [d.date, d]));
  race.days = range.map(date => byDate.get(date) || blankDay(date));
}

/** Public shape of a race: never includes the PIN hash. */
function publicRace(r: Race, req: Request, withDays: boolean) {
  const { pinHash, days, ...rest } = r;
  const planned = days.reduce((a, d) => a + (d.plannedMiles || 0), 0);
  const run = days.reduce((a, d) => a + (d.actualMiles || 0), 0);
  return {
    ...rest,
    hasPin: !!pinHash,
    canEdit: canEdit(req, r),
    totals: { planned: Math.round(planned * 10) / 10, run: Math.round(run * 10) / 10 },
    ...(withDays ? { days } : {}),
  };
}

async function sendRace(req: Request, res: Response, id: string) {
  const race = findRace(await readState(), id);
  if (!race) return res.status(404).json({ error: 'No such race' });
  res.json({ race: publicRace(race, req, true) });
}

// ─── Read ─────────────────────────────────────────────────────────────────────

router.get('/races', wrap(async (req, res) => {
  const s = await readState();
  res.set('Cache-Control', 'no-store');
  res.json({
    races: [...s.races]
      .sort((a, b) => a.raceDate.localeCompare(b.raceDate))
      .map(r => publicRace(r, req, false)),
  });
}));

router.get('/races/:id', wrap(async (req, res) => {
  const s = await readState();
  const race = findRace(s, req.params.id);
  if (!race) return res.status(404).json({ error: 'No such race' });
  if (needsAutoSearch(race)) await startLogoSearch(race.id);
  res.set('Cache-Control', 'no-store');
  await sendRace(req, res, race.id);
}));

router.get('/races/:id/logo', wrap(async (req, res) => {
  const logo = await docs.get<LogoDoc>(`logo:${req.params.id}`);
  if (!logo) return res.status(404).end();
  res.set({
    'Content-Type': logo.mime,
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    // Fetched from the open web; an SVG must never run script on this origin.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  res.send(Buffer.from(logo.base64, 'base64'));
}));

// ─── Create a race (sets its PIN) ─────────────────────────────────────────────

router.post('/races', wrap(async (req, res) => {
  const body = req.body || {};
  if (!validPin(body.pin)) return res.status(400).json({ error: 'Choose a 6-digit PIN for this race' });
  let race: Race;
  try {
    const f = parseRaceFields(body);
    const now = new Date().toISOString();
    race = {
      id: newId(), pinHash: await bcrypt.hash(body.pin, 10),
      ...f, createdAt: now, logo: { status: 'none', updatedAt: now }, days: [],
    };
    applyRange(race);
    const raceDay = race.days.find(d => d.date === race.raceDate)!;
    raceDay.plannedMiles = race.distance;
    raceDay.workout = race.name;
    await mutate(s => { s.races.push(race); });
  } catch (err) { return fail(res, err); }
  issueSession(res, race.id, race.pinHash!);
  await startLogoSearch(race.id);
  await sendRace(req, res, race.id);
}));

// ─── PIN: unlock / lock / change ──────────────────────────────────────────────

router.post('/races/:id/unlock', wrap(async (req, res) => {
  const race = findRace(await readState(), req.params.id);
  if (!race) return res.status(404).json({ error: 'No such race' });
  if (!race.pinHash) return res.status(409).json({ error: 'This race doesn’t have a PIN yet' });
  if (throttled(req, race.id)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const pin = String(req.body?.pin ?? '');
  if (!validPin(pin) || !(await bcrypt.compare(pin, race.pinHash))) {
    recordMiss(req, race.id);
    return res.status(401).json({ error: 'Wrong PIN' });
  }
  misses.delete(`c:${race.id}:${clientIp(req)}`);
  issueSession(res, race.id, race.pinHash);
  res.json({ ok: true });
}));

router.post('/races/:id/lock', (req, res) => {
  if (!/^[a-z0-9]{1,32}$/i.test(req.params.id)) return res.status(404).json({ error: 'No such race' });
  res.clearCookie(cookieName(req.params.id), { path: COOKIE_PATH });
  res.json({ ok: true });
});

router.post('/races/:id/pin', requireEdit, wrap(async (req, res) => {
  const { current, next: nextPin } = req.body || {};
  if (!validPin(nextPin)) return res.status(400).json({ error: 'New PIN must be 6 digits' });
  const id = req.params.id;
  if (throttled(req, id)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const race = findRace(await readState(), id)!;
  if (!validPin(current) || !(await bcrypt.compare(current, race.pinHash!))) {
    recordMiss(req, id);
    return res.status(401).json({ error: 'Current PIN is wrong' });
  }
  const hash = await bcrypt.hash(nextPin, 10);
  await mutate(s => { findRace(s, id)!.pinHash = hash; });
  issueSession(res, id, hash);
  res.json({ ok: true });
}));

// ─── Edit / delete a race ─────────────────────────────────────────────────────

router.patch('/races/:id', requireEdit, wrap(async (req, res) => {
  const id = req.params.id;
  let researchLogo = false;
  try {
    await mutate(s => {
      const race = findRace(s, id)!;
      const f = parseRaceFields(req.body || {}, race);
      researchLogo = f.name !== race.name && race.logo.status !== 'removed';
      const oldRaceDay = race.raceDate;
      Object.assign(race, f);
      applyRange(race);
      // Keep the race-day entry on the race day when the date moves.
      if (oldRaceDay !== race.raceDate) {
        const old = race.days.find(d => d.date === oldRaceDay);
        if (old && !isLogged(old) && old.workout === race.name) { old.plannedMiles = null; old.workout = null; }
      }
      const rd = race.days.find(d => d.date === race.raceDate)!;
      if (!isLogged(rd)) { rd.plannedMiles = race.distance; rd.workout = race.name; }
    });
  } catch (err) { return fail(res, err); }
  // A different race name deserves a different logo — unless the owner removed it.
  if (researchLogo) await startLogoSearch(id);
  await sendRace(req, res, id);
}));

router.delete('/races/:id', requireEdit, wrap(async (req, res) => {
  const id = req.params.id;
  await mutate(s => { s.races = s.races.filter(r => r.id !== id); });
  await docs.del(`logo:${id}`);
  res.clearCookie(cookieName(id), { path: COOKIE_PATH });
  res.json({ ok: true });
}));

// ─── Logo ─────────────────────────────────────────────────────────────────────

router.post('/races/:id/logo/search', requireEdit, wrap(async (req, res) => {
  await startLogoSearch(req.params.id);
  await sendRace(req, res, req.params.id);
}));

router.delete('/races/:id/logo', requireEdit, wrap(async (req, res) => {
  await mutate(s => {
    findRace(s, req.params.id)!.logo = { status: 'removed', updatedAt: new Date().toISOString() };
  });
  await docs.del(`logo:${req.params.id}`);
  await sendRace(req, res, req.params.id);
}));

// ─── Days & plans ─────────────────────────────────────────────────────────────

router.patch('/races/:id/days/:date', requireEdit, wrap(async (req, res) => {
  try {
    const patch = parseDayPatch(req.body || {});
    const day = await mutate(s => {
      const race = findRace(s, req.params.id)!;
      const d = race.days.find(x => x.date === req.params.date);
      if (!d) throw new HttpError(404, 'That day isn’t in the plan');
      Object.assign(d, patch);
      // Editing the workout makes it the runner's own, not a suggestion.
      if ('workout' in patch || 'notes' in patch || 'steps' in patch) d.suggested = false;
      if ('actualMiles' in patch) d.loggedAt = patch.actualMiles == null ? null : d.loggedAt ?? new Date().toISOString();
      if (d.actualMiles == null) { d.durationSec = null; d.feel = null; }
      return d;
    });
    res.json({ day });
  } catch (err) { return fail(res, err); }
}));

/** Builder output: replaces plan fields on the given dates, never on logged days. */
router.put('/races/:id/plan', requireEdit, wrap(async (req, res) => {
  try {
    const incoming = req.body?.days;
    if (!incoming || typeof incoming !== 'object') throw new HttpError(400, 'days is required');
    const goal = 'goalSec' in (req.body || {}) ? goalSec(req.body.goalSec) : undefined;
    const result = await mutate(s => {
      const race = findRace(s, req.params.id)!;
      if (goal !== undefined) race.goalSec = goal;
      let applied = 0, skipped = 0;
      for (const d of race.days) {
        const p = incoming[d.date];
        if (!p || typeof p !== 'object') continue;
        if (isLogged(d)) { skipped++; continue; }
        d.plannedMiles = miles(p.plannedMiles, 'plannedMiles');
        d.workout = text(p.workout, 'workout');
        d.notes = text(p.notes, 'notes');
        d.coachNotes = text(p.coachNotes, 'coachNotes');
        d.steps = steps(p.steps);
        d.suggested = p.suggested === true && !!d.workout;
        applied++;
      }
      return { applied, skipped };
    });
    const race = findRace(await readState(), req.params.id)!;
    res.json({ ...result, race: publicRace(race, req, true) });
  } catch (err) { return fail(res, err); }
}));

export default router;
