import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

/* ------------------------------------------------------------------ *
 * Schema
 * ------------------------------------------------------------------ */

const dbFile = config.dbPath;
mkdirSync(dirname(dbFile), { recursive: true });

const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS techs (
    id      INTEGER PRIMARY KEY,
    name    TEXT NOT NULL,
    trade   TEXT NOT NULL,
    phone   TEXT NOT NULL,
    on_call INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS slots (
    id      INTEGER PRIMARY KEY,
    trade   TEXT NOT NULL,
    day     TEXT NOT NULL,
    hour    INTEGER NOT NULL,
    tech_id INTEGER NOT NULL,
    booked  INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id           TEXT PRIMARY KEY,
    caller_name  TEXT NOT NULL,
    caller_phone TEXT NOT NULL,
    address      TEXT NOT NULL,
    trade        TEXT NOT NULL,
    issue        TEXT NOT NULL,
    urgency      TEXT NOT NULL,
    day          TEXT NOT NULL,
    hour         INTEGER,
    tech_id      INTEGER,
    value_usd    INTEGER NOT NULL DEFAULT 0,
    status       TEXT NOT NULL DEFAULT 'booked',
    created_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS calls (
    call_sid   TEXT PRIMARY KEY,
    from_number TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at   TEXT,
    outcome    TEXT,
    turns      INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS turns (
    id       INTEGER PRIMARY KEY,
    call_sid TEXT NOT NULL,
    role     TEXT NOT NULL,
    text     TEXT NOT NULL,
    at       TEXT NOT NULL
  );
`);

/* ------------------------------------------------------------------ *
 * Vocabulary
 * ------------------------------------------------------------------ */

export const TRADES = ['plumbing', 'electrical', 'hvac'] as const;
export type Trade = (typeof TRADES)[number];

export const URGENCIES = ['emergency', 'urgent', 'routine'] as const;
export type Urgency = (typeof URGENCIES)[number];

const WINDOW_LABELS: Record<number, string> = {
  8: 'eight to ten in the morning',
  10: 'ten to noon',
  12: 'noon to two in the afternoon',
  14: 'two to four in the afternoon',
  16: 'four to six in the evening',
};

const WINDOW_HUMAN: Record<number, string> = {
  8: '8–10am',
  10: '10am–12pm',
  12: '12–2pm',
  14: '2–4pm',
  16: '4–6pm',
};

export const PRICING: Record<Trade, { dispatch: number; low: number; high: number }> = {
  plumbing: { dispatch: 89, low: 180, high: 450 },
  electrical: { dispatch: 95, low: 150, high: 400 },
  hvac: { dispatch: 99, low: 200, high: 600 },
};

/** Callers say "plumber", "leccy", "A/C". Map loose language onto a trade. */
export function normalizeTrade(raw: string): Trade | null {
  const value = raw.toLowerCase();
  if (/plumb|pipe|drain|leak|water|toilet|boiler/.test(value)) return 'plumbing';
  if (/electr|wiring|socket|fuse|breaker|spark|power/.test(value)) return 'electrical';
  if (/hvac|heat|furnace|air ?con|a\/c|ac\b|cooling|thermostat/.test(value)) return 'hvac';
  return null;
}

export function normalizeUrgency(raw: string): Urgency {
  const value = raw.toLowerCase();
  if (/emerg|now|immediate|burst|flood|smoke|spark|gas/.test(value)) return 'emergency';
  if (/urgent|today|asap|tonight|soon/.test(value)) return 'urgent';
  return 'routine';
}

/** Calendar day in the shop's time zone. toISOString() would give the UTC day. */
export function localIsoDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, '0')}`;
}

/** A window is bookable until an hour before it starts. */
function windowIsOpen(day: string, hour: number, now: Date): boolean {
  const today = localIsoDay(now);
  return day > today || (day === today && hour > now.getHours() + 1);
}

function dayLabel(isoDay: string): string {
  const date = new Date(`${isoDay}T12:00:00`);
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
}

/* ------------------------------------------------------------------ *
 * Seed
 * ------------------------------------------------------------------ */

const TECH_SEED = [
  { name: 'Marcus Bell', trade: 'plumbing', phone: '+15550100011', onCall: 1 },
  { name: 'Lena Fischer', trade: 'plumbing', phone: '+15550100012', onCall: 0 },
  { name: 'Priya Raman', trade: 'electrical', phone: '+15550100013', onCall: 1 },
  { name: 'Tobias Grant', trade: 'electrical', phone: '+15550100014', onCall: 0 },
  { name: 'Dev Okonkwo', trade: 'hvac', phone: '+15550100015', onCall: 1 },
  { name: 'Ana Souza', trade: 'hvac', phone: '+15550100016', onCall: 0 },
];

let seededThrough = '';

/** Keeps the next five days on the board. Runs again when the date changes, so
 *  a long-lived server never runs out of windows. */
function ensureBoard(now: Date = new Date()): void {
  if (seededThrough === localIsoDay(now)) return;
  const techCount = db.prepare('SELECT COUNT(*) AS n FROM techs').get() as { n: number };
  if (techCount.n === 0) {
    const insert = db.prepare(
      'INSERT INTO techs (name, trade, phone, on_call) VALUES (?, ?, ?, ?)',
    );
    for (const tech of TECH_SEED) insert.run(tech.name, tech.trade, tech.phone, tech.onCall);
  }

  const techs = db.prepare('SELECT id, trade FROM techs ORDER BY id').all() as {
    id: number;
    trade: string;
  }[];
  const insert = db.prepare('INSERT INTO slots (trade, day, hour, tech_id) VALUES (?, ?, ?, ?)');
  const hasDay = db.prepare('SELECT 1 FROM slots WHERE day = ? LIMIT 1');

  for (let offset = 0; offset < 5; offset += 1) {
    const date = new Date(now);
    date.setDate(now.getDate() + offset);
    if (date.getDay() === 0) continue; // closed Sundays
    const iso = localIsoDay(date);
    if (hasDay.get(iso)) continue;

    for (const trade of TRADES) {
      const tradeTechs = techs.filter((t) => t.trade === trade);
      if (tradeTechs.length === 0) continue;
      for (const hour of [8, 10, 12, 14, 16]) {
        const tech = tradeTechs[(hour / 2) % tradeTechs.length]!;
        insert.run(trade, iso, hour, tech.id);
      }
    }
  }
  seededThrough = localIsoDay(now);
}

ensureBoard();

/* ------------------------------------------------------------------ *
 * Types
 * ------------------------------------------------------------------ */

export type Slot = {
  slot_id: number;
  day: string;
  day_label: string;
  window: string;
  window_spoken: string;
};

export type Job = {
  id: string;
  caller_name: string;
  caller_phone: string;
  address: string;
  trade: string;
  issue: string;
  urgency: string;
  day: string;
  hour: number | null;
  tech_id: number | null;
  value_usd: number;
  status: string;
  created_at: string;
};

export type BookedJob = Job & {
  tech_name: string;
  when_spoken: string;
  dispatch_fee: number;
  typical_range: string;
};

/* ------------------------------------------------------------------ *
 * Queries
 * ------------------------------------------------------------------ */

export function onCallTech(trade: Trade): { name: string; phone: string } | null {
  const row = db
    .prepare('SELECT name, phone FROM techs WHERE trade = ? AND on_call = 1 LIMIT 1')
    .get(trade) as { name: string; phone: string } | undefined;
  return row ?? null;
}

export function findSlots(
  trade: Trade,
  urgency: Urgency,
  preferredDay: string | null,
  now: Date = new Date(),
): Slot[] {
  ensureBoard(now);
  const rows = db
    .prepare(
      `SELECT s.id, s.day, s.hour, t.name AS tech
         FROM slots s JOIN techs t ON t.id = s.tech_id
        WHERE s.trade = ? AND s.booked = 0
          AND s.day >= ?
          AND (? IS NULL OR s.day = ?)
        ORDER BY s.day, s.hour
        LIMIT 12`,
    )
    .all(trade, localIsoDay(now), preferredDay, preferredDay) as {
    id: number;
    day: string;
    hour: number;
    tech: string;
  }[];

  // Emergencies don't wait for a window: they get the on-call tech.
  const limit = urgency === 'emergency' ? 1 : 3;
  const open = rows.filter((row) => windowIsOpen(row.day, row.hour, now));
  return open.slice(0, limit).map((row) => ({
    slot_id: row.id,
    day: row.day,
    day_label: dayLabel(row.day),
    window: WINDOW_HUMAN[row.hour] ?? `${row.hour}:00`,
    window_spoken: WINDOW_LABELS[row.hour] ?? `${row.hour} hundred hours`,
  }));
}

type BookingInput = {
  callerName: string;
  callerPhone: string;
  address: string;
  trade: Trade;
  issue: string;
  urgency: Urgency;
  slotId: number | null;
};

/** Consuming the window and writing the job succeed or fail together. */
export function bookJob(input: BookingInput): BookedJob {
  db.exec('BEGIN IMMEDIATE');
  try {
    const job = insertJob(input);
    db.exec('COMMIT');
    return job;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insertJob(input: BookingInput): BookedJob {
  const now = new Date().toISOString();
  const pricing = PRICING[input.trade];
  const value = pricing.dispatch + Math.round((pricing.low + pricing.high) / 2);

  let day = localIsoDay(new Date());
  let hour: number | null = null;
  let techId: number | null = null;
  let techName = '';
  let whenSpoken = '';

  // Without this, a routine job with a forgotten slot_id was silently promised
  // to the on-call technician within ninety minutes.
  if (input.urgency !== 'emergency' && input.slotId === null) {
    throw new Error('A non-emergency visit needs a window the caller chose.');
  }

  if (input.urgency === 'emergency' || input.slotId === null) {
    const onCall = onCallTech(input.trade);
    const techRow = db
      .prepare('SELECT id, name FROM techs WHERE trade = ? AND on_call = 1 LIMIT 1')
      .get(input.trade) as { id: number; name: string } | undefined;
    techId = techRow?.id ?? null;
    techName = onCall?.name ?? 'the on-call technician';
    whenSpoken = 'within the next ninety minutes, today';
  } else {
    const slot = db
      .prepare('SELECT id, day, hour, tech_id, trade FROM slots WHERE id = ? AND booked = 0')
      .get(input.slotId) as { id: number; day: string; hour: number; tech_id: number; trade: string } | undefined;

    if (!slot || !windowIsOpen(slot.day, slot.hour, new Date())) {
      throw new Error('That appointment window is no longer available.');
    }
    if (slot.trade !== input.trade) {
      throw new Error(`That window belongs to a ${slot.trade} technician, not ${input.trade}.`);
    }

    db.prepare('UPDATE slots SET booked = 1 WHERE id = ?').run(slot.id);
    day = slot.day;
    hour = slot.hour;
    techId = slot.tech_id;
    const tech = db.prepare('SELECT name FROM techs WHERE id = ?').get(slot.tech_id) as
      | { name: string }
      | undefined;
    techName = tech?.name ?? 'a technician';
    whenSpoken = `${dayLabel(slot.day)}, ${WINDOW_HUMAN[slot.hour] ?? ''}`.trim();
  }

  const job: Job = {
    id: randomUUID().slice(0, 8).toUpperCase(),
    caller_name: input.callerName,
    caller_phone: input.callerPhone,
    address: input.address,
    trade: input.trade,
    issue: input.issue,
    urgency: input.urgency,
    day,
    hour,
    tech_id: techId,
    value_usd: value,
    status: 'booked',
    created_at: now,
  };

  db.prepare(
    `INSERT INTO jobs (id, caller_name, caller_phone, address, trade, issue, urgency, day, hour, tech_id, value_usd, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    job.id,
    job.caller_name,
    job.caller_phone,
    job.address,
    job.trade,
    job.issue,
    job.urgency,
    job.day,
    job.hour,
    job.tech_id,
    job.value_usd,
    job.status,
    job.created_at,
  );

  return {
    ...job,
    tech_name: techName,
    when_spoken: whenSpoken,
    dispatch_fee: pricing.dispatch,
    typical_range: `$${pricing.low} to $${pricing.high}`,
  };
}

export function jobsByPhone(phone: string): BookedJob[] {
  const digits = phone.replace(/\D/g, '').slice(-10);
  // A withheld number would otherwise match every job on the board.
  if (digits.length < 7) return [];
  const rows = db
    .prepare(
      `SELECT j.*, t.name AS tech_name
         FROM jobs j LEFT JOIN techs t ON t.id = j.tech_id
        WHERE replace(replace(j.caller_phone, '+', ''), '-', '') LIKE ?
        ORDER BY j.created_at DESC LIMIT 3`,
    )
    .all(`%${digits}`) as (Job & { tech_name: string | null })[];

  return rows.map((row) => ({
    ...row,
    tech_name: row.tech_name ?? 'a technician',
    when_spoken:
      row.hour === null
        ? 'an emergency window today'
        : `${dayLabel(row.day)}, ${WINDOW_HUMAN[row.hour] ?? ''}`,
    dispatch_fee: PRICING[row.trade as Trade]?.dispatch ?? 0,
    typical_range: 'see pricing',
  }));
}

export function jobById(id: string): BookedJob | null {
  const row = db
    .prepare(
      `SELECT j.*, t.name AS tech_name FROM jobs j LEFT JOIN techs t ON t.id = j.tech_id WHERE j.id = ?`,
    )
    .get(id.toUpperCase()) as (Job & { tech_name: string | null }) | undefined;
  if (!row) return null;
  return {
    ...row,
    tech_name: row.tech_name ?? 'a technician',
    when_spoken:
      row.hour === null
        ? 'an emergency window today'
        : `${dayLabel(row.day)}, ${WINDOW_HUMAN[row.hour] ?? ''}`,
    dispatch_fee: PRICING[row.trade as Trade]?.dispatch ?? 0,
    typical_range: 'see pricing',
  };
}

export function techPhoneFor(jobId: string): string | null {
  const row = db
    .prepare('SELECT t.phone AS phone FROM jobs j JOIN techs t ON t.id = j.tech_id WHERE j.id = ?')
    .get(jobId.toUpperCase()) as { phone: string } | undefined;
  return row?.phone ?? null;
}

export function callExists(callSid: string): boolean {
  return db.prepare('SELECT 1 FROM calls WHERE call_sid = ?').get(callSid) !== undefined;
}

export function startCall(callSid: string, from: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO calls (call_sid, from_number, started_at) VALUES (?, ?, ?)',
  ).run(callSid, from, new Date().toISOString());
}

export function endCall(callSid: string, outcome: string): void {
  db.prepare('UPDATE calls SET ended_at = ?, outcome = ? WHERE call_sid = ?').run(
    new Date().toISOString(),
    outcome,
    callSid,
  );
}

export function addTurn(callSid: string, role: 'caller' | 'agent', text: string): void {
  db.prepare('INSERT INTO turns (call_sid, role, text, at) VALUES (?, ?, ?, ?)').run(
    callSid,
    role,
    text,
    new Date().toISOString(),
  );
  db.prepare('UPDATE calls SET turns = turns + 1 WHERE call_sid = ?').run(callSid);
}

export type DashboardJob = Job & { tech_name: string | null; when_human: string };

export function recentJobs(limit = 25): DashboardJob[] {
  const rows = db
    .prepare(
      `SELECT j.*, t.name AS tech_name FROM jobs j LEFT JOIN techs t ON t.id = j.tech_id
        ORDER BY j.created_at DESC LIMIT ?`,
    )
    .all(limit) as (Job & { tech_name: string | null })[];
  return rows.map((row) => ({
    ...row,
    when_human:
      row.hour === null
        ? 'Emergency · today'
        : `${dayLabel(row.day)} · ${WINDOW_HUMAN[row.hour] ?? ''}`,
  }));
}

export function stats(): {
  callsToday: number;
  jobsToday: number;
  bookedTodayUsd: number;
  callsTotal: number;
  jobsTotal: number;
  bookedTotalUsd: number;
} {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const cutoff = dayStart.toISOString();

  const one = (sql: string, ...params: (string | number)[]) =>
    (db.prepare(sql).get(...params) as { v: number }).v;

  return {
    callsToday: one('SELECT COUNT(*) AS v FROM calls WHERE started_at >= ?', cutoff),
    jobsToday: one('SELECT COUNT(*) AS v FROM jobs WHERE created_at >= ?', cutoff),
    bookedTodayUsd: one('SELECT COALESCE(SUM(value_usd),0) AS v FROM jobs WHERE created_at >= ?', cutoff),
    callsTotal: one('SELECT COUNT(*) AS v FROM calls'),
    jobsTotal: one('SELECT COUNT(*) AS v FROM jobs'),
    bookedTotalUsd: one('SELECT COALESCE(SUM(value_usd),0) AS v FROM jobs'),
  };
}

export function recentCalls(limit = 15): {
  call_sid: string;
  from_number: string;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  turns: number;
}[] {
  return db
    .prepare(
      'SELECT call_sid, from_number, started_at, ended_at, outcome, turns FROM calls ORDER BY started_at DESC LIMIT ?',
    )
    .all(limit) as {
    call_sid: string;
    from_number: string;
    started_at: string;
    ended_at: string | null;
    outcome: string | null;
    turns: number;
  }[];
}

export function transcript(callSid: string): { role: string; text: string; at: string }[] {
  return db
    .prepare('SELECT role, text, at FROM turns WHERE call_sid = ? ORDER BY id ASC')
    .all(callSid) as { role: string; text: string; at: string }[];
}
