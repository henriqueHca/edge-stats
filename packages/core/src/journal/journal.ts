/*
  Trade journal persistence and the views built from it.

  Layout under <dataDir>/journal/ (plain JSON, yours to back up or edit):
    fills.json     every imported fill, deduplicated by id
    notes.json     what you wrote per trade, keyed by trade id
    settings.json  zone, contract multipliers and costs, setup and tag lists

  Trades are not stored: they are rebuilt from the fills (and cached until
  a file changes), so fixing a multiplier or importing a missing fill
  re-prices history. A trade's id is its first fill's id (a reversal's
  second trade adds "-r"), so notes stay attached across re-imports.

  Writes go through a temp file and a rename, so a crash mid-write leaves
  the previous version intact.
*/
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import type { EdgeStatsConfig } from "../config";
import { defaultSessionKey } from "../config";
import { makeSessionResolver } from "../calendar";
import type { SessionWindow } from "../calendar/types";
import { contractSeriesName, type Store } from "../store/store";
import { sqlNum, sqlPath, sqlStr } from "../util/sql";
import { asNum, asStr, extent } from "../util/values";
import { buildTradeTags, writeTradeTags, type TradeFill } from "../trades";
import type { ReportedTrip } from "./csv";
import {
  buildRoundTrips,
  contractFor,
  dailyResults,
  defaultJournalSettings,
  equityCurve,
  filterTrips,
  groupSummaries,
  isContractCode,
  journalSymbol,
  setupOf,
  summarize,
  withNotes,
  type DayResult,
  type EquityPoint,
  type GroupSummary,
  type JournalFill,
  type JournalFilter,
  type JournalGroupBy,
  type JournalSettings,
  type JournalSummary,
  type JournalTrip,
  type RoundTrip,
  type TripNote,
} from "./trips";

export function journalDir(dataDir: string): string {
  return join(dataDir, "journal");
}

const fillSchema = z.object({
  id: z.string(),
  symbol: z.string(),
  rawSymbol: z.string(),
  side: z.enum(["buy", "sell"]),
  quantity: z.number().positive(),
  price: z.number(),
  fee: z.number(),
  executedAt: z.string(),
  source: z.string(),
  layout: z.enum(["fills", "round-trips"]).optional(),
  orderId: z.string().optional(),
});

export const tripNoteSchema = z
  .object({
    setup: z.string().max(80).optional(),
    tags: z.array(z.string().max(60)).max(30).optional(),
    notes: z.string().max(10_000).optional(),
    rating: z.number().int().min(1).max(5).optional(),
    stopPoints: z.number().positive().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();

const contractSchema = z.object({
  multiplier: z.number().positive().optional(),
  feePerContract: z.number().min(0).optional(),
});

export const journalSettingsSchema = z.object({
  timeZone: z.string(),
  contracts: z.record(z.string(), contractSchema),
  setups: z.array(z.string()),
  tags: z.array(z.string()),
});

function readJson<T>(path: string, schema: z.ZodType<T>, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return schema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Writes per journal file in this process, so caches never trust an mtime alone. */
const writes = new Map<string, number>();

function written(path: string): void {
  writes.set(path, (writes.get(path) ?? 0) + 1);
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
  written(path);
}

/** fills.json: one fill per line, still plain JSON to read or edit, a third the size. */
function writeFills(path: string, fills: JournalFill[]): void {
  const tmp = `${path}.tmp`;
  const lines = fills.map((f) => `    ${JSON.stringify(f)}`).join(",\n");
  writeFileSync(tmp, `{\n  "version": 1,\n  "fills": [\n${lines}\n  ]\n}\n`);
  renameSync(tmp, path);
  written(path);
}

/** A file's identity for caching: this process's writes, size and mtime. */
function stamp(path: string): string {
  let st = "none";
  try {
    const s = statSync(path);
    st = `${s.size}:${s.mtimeMs}`;
  } catch {
    // missing file
  }
  return `${writes.get(path) ?? 0}:${st}`;
}

export interface JournalData {
  fills: JournalFill[];
  notes: Record<string, TripNote>;
  settings: JournalSettings;
}

function loadFills(dataDir: string): JournalFill[] {
  return readJson(
    join(journalDir(dataDir), "fills.json"),
    z.object({ fills: z.array(fillSchema) }),
    { fills: [] },
  ).fills;
}

function loadNotes(dataDir: string): Record<string, TripNote> {
  return readJson(
    join(journalDir(dataDir), "notes.json"),
    z.object({ notes: z.record(z.string(), tripNoteSchema) }),
    { notes: {} },
  ).notes as Record<string, TripNote>;
}

/** The journal settings alone (no fills read): zone, multipliers, lists. */
export function loadJournalSettings(dataDir: string): JournalSettings {
  const stored = readJson(
    join(journalDir(dataDir), "settings.json"),
    journalSettingsSchema.partial(),
    {} as Partial<JournalSettings>,
  );
  return { ...defaultJournalSettings(), ...stored };
}

export function loadJournal(dataDir: string): JournalData {
  return {
    fills: loadFills(dataDir),
    notes: loadNotes(dataDir),
    settings: loadJournalSettings(dataDir),
  };
}

export interface ImportFillsResult {
  added: number;
  duplicates: number;
  /** Orders already in the journal that this export lists further along (a partial fill that completed), updated in place. */
  updated: number;
  total: number;
  symbols: string[];
  /**
   * Trades the journal had that this file's trades replace, per symbol and
   * day: the same trade from a less precise export (an order list beats an
   * operations report), or a trade an earlier export of either kind caught
   * still open that this file has complete.
   */
  replaced: {
    symbol: string;
    date: string;
    /** Fills removed from the journal. */
    removed: number;
    /** This file's fills that took their place. */
    added: number;
    /** Notes moved to the replacing trade (the trade it was matched with, same direction). */
    notesMoved: number;
    /** Notes that found no replacing trade (they stay in notes.json, on the old id). */
    notesLost: number;
  }[];
  /** This file's trades left out: the journal already has them from a more precise or more complete export. */
  kept: { symbol: string; date: string; skipped: number }[];
  /**
   * This file's trades that overlap in time a trade from another kind of
   * export without being the same trade (side, quantity, prices or times
   * differ), counted on this file's side. Both are kept, so the day may
   * count a trade twice: check it, and undo the import if it does
   * (removeJournalSource).
   */
  conflicts: { symbol: string; date: string; trades: number }[];
}

const LAYOUT_RANK = { fills: 2, "round-trips": 1 } as const;

function layoutRank(layout: JournalFill["layout"]): number {
  return layout === undefined ? 0 : LAYOUT_RANK[layout];
}

/**
 * Two exports of one trade agree to within this: a report prints entry and
 * exit to the minute (an order list to the millisecond), so the same fill
 * can read up to 59 s apart; the margin covers clock rounding on top.
 */
const MATCH_TOLERANCE_MS = 90_000;

interface Segment {
  /** Fills of this trade; a reversing fill belongs to both trades it splits into. */
  fills: JournalFill[];
  start: number;
  end: number;
  /** Calendar day in the journal's time zone (a B3 session never crosses midnight). */
  day: string;
  /** Holds a fill this import brings. */
  fresh: boolean;
  /** Ended flat. An open segment is a trade the export caught in progress (or a position held overnight). */
  closed: boolean;
  first: "buy" | "sell";
  bought: number;
  sold: number;
  /** Quantity × price of the buys and of the sells, for the average prices. */
  buyValue: number;
  sellValue: number;
  /** The trade's id as buildRoundTrips names it; null for the part of a position carried in from another day. */
  id: string | null;
  dropped: boolean;
}

/**
 * Split one symbol's fills of one export kind (time order) into trades, cut
 * the way buildRoundTrips cuts them: a trade opens when the position leaves
 * zero and ends when it returns, and a fill that reverses the position ends
 * one trade and opens the next (it belongs to both). A trade never crosses
 * a calendar day here (the position carries over, the trade does not), so
 * days compare on their own.
 */
function segments(
  fills: JournalFill[],
  fresh: Set<JournalFill>,
  tsOf: (f: JournalFill) => number,
  dayOf: (ms: number) => string,
): Segment[] {
  const out: Segment[] = [];
  const open = (f: JournalFill, t: number, day: string, id: string | null): Segment => {
    const seg: Segment = {
      fills: [],
      start: t,
      end: t,
      day,
      fresh: false,
      closed: false,
      first: f.side,
      bought: 0,
      sold: 0,
      buyValue: 0,
      sellValue: 0,
      id,
      dropped: false,
    };
    out.push(seg);
    return seg;
  };
  const take = (seg: Segment, f: JournalFill, t: number, qty: number): void => {
    seg.fills.push(f);
    seg.end = t;
    if (fresh.has(f)) seg.fresh = true;
    if (f.side === "buy") {
      seg.bought += qty;
      seg.buyValue += qty * f.price;
    } else {
      seg.sold += qty;
      seg.sellValue += qty * f.price;
    }
  };
  let cur: Segment | null = null;
  let pos = 0;
  for (const f of fills) {
    const t = tsOf(f);
    const d = dayOf(t);
    if (cur !== null && cur.day !== d) cur = null;
    cur ??= open(f, t, d, pos === 0 ? f.id : null);
    const dir = f.side === "buy" ? 1 : -1;
    let qty = f.quantity;
    if (pos !== 0 && Math.sign(pos) !== dir) {
      const closing = Math.min(qty, Math.abs(pos));
      take(cur, f, t, closing);
      pos += dir * closing;
      qty -= closing;
      if (Math.abs(pos) < 1e-9) {
        pos = 0;
        cur.closed = true;
        cur = qty > 1e-9 ? open(f, t, d, `${f.id}-r`) : null;
      }
    }
    if (qty > 1e-9 && cur !== null) {
      take(cur, f, t, qty);
      pos += dir * qty;
    }
  }
  return out;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= MATCH_TOLERANCE_MS;
const sameQty = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

/**
 * Average prices agree: a report prints them rounded to the cent, and two
 * trades a tick apart differ by far more than 0.002% of the price (5 points
 * of WIN at 180,000 is 0.003%; one cent of a R$ 30 stock is 0.03%).
 */
function samePrice(value: number, qty: number, otherValue: number, otherQty: number): boolean {
  if (qty <= 0) return true;
  const a = value / qty;
  const b = otherValue / otherQty;
  return Math.abs(a - b) <= Math.max(0.011, 2e-5 * Math.max(a, b));
}

/** The same trade in two exports: same side first, same quantities and average prices, same times (within the tolerance). */
function sameTrade(a: Segment, b: Segment): boolean {
  return (
    a.closed === b.closed &&
    a.first === b.first &&
    sameQty(a.bought, b.bought) &&
    sameQty(a.sold, b.sold) &&
    near(a.start, b.start) &&
    near(a.end, b.end) &&
    samePrice(a.buyValue, a.bought, b.buyValue, b.bought) &&
    samePrice(a.sellValue, a.sold, b.sellValue, b.sold)
  );
}

/** `part` is `whole` caught in progress: an open trade that started with it and holds no more than it. */
function inProgressOf(part: Segment, whole: Segment): boolean {
  return (
    !part.closed &&
    whole.closed &&
    part.first === whole.first &&
    near(part.start, whole.start) &&
    part.bought <= whole.bought + 1e-9 &&
    part.sold <= whole.sold + 1e-9 &&
    part.end <= whole.end + MATCH_TOLERANCE_MS
  );
}

/**
 * A trade of the less precise export overlaps one of the more precise in
 * time. A report prints minutes, so its trade may have run until a minute
 * after its printed exit: a report trade printed 10:00-10:00 overlaps a
 * list trade at 10:00:20-10:00:50.
 */
const timeOverlap = (low: Segment, high: Segment): boolean =>
  low.start <= high.end && high.start <= low.end + 60_000;

/**
 * Merge fills into the journal.
 *
 * - A fill already present (same id) is a duplicate.
 * - In an order list (one row per order, with its status and executed
 *   quantity) a row naming an order already in the journal updates it when
 *   this export shows it further along: an order exported while partially
 *   executed, then again once complete, counts once, with its final
 *   quantity and price, and keeps its id (so the trade's note stays).
 * - The same trades can arrive in two kinds of export: an operations
 *   report (one row per operation, minute times, rounded averages) and an
 *   order list (one row per order, to the millisecond). Their fills never
 *   share ids, so each kind's fills are cut into trades the way
 *   buildRoundTrips cuts them (flat to flat, a reversal splitting two
 *   trades, within a calendar day) and paired one to one, closest first,
 *   wherever one side is new:
 *   - the same trade (side, quantities, average prices, entry and exit
 *     within 90 s) in both: the less precise one goes, replaced in the
 *     journal or left out of this import;
 *   - a trade one export caught still open, which the other has complete:
 *     the open one goes, whichever kind it came from;
 *   - trades that overlap in time without being the same: both stay and
 *     the import reports a conflict to check;
 *   - trades only one export has stay, so a midday order list and an
 *     evening report add up to the whole day.
 *   Exports of the same kind always merge (two accounts, or a morning and
 *   an afternoon file). A replaced trade's note moves to the trade it was
 *   paired with, when both start in the same direction.
 */
export function importJournalFills(
  dataDir: string,
  incoming: JournalFill[],
  opts: { layout?: "fills" | "round-trips"; timeZone?: string } = {},
): ImportFillsResult {
  const dir = journalDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const { fills: existing, notes, settings } = loadJournal(dataDir);
  const zone = opts.timeZone ?? settings.timeZone;
  const tagged = incoming.map((f) => (opts.layout ? { ...f, layout: opts.layout } : f));
  const tsCache = new Map<JournalFill, number>();
  const tsOf = (f: JournalFill): number => {
    let t = tsCache.get(f);
    if (t === undefined) {
      t = Date.parse(f.executedAt);
      tsCache.set(f, t);
    }
    return t;
  };

  const dayCache = new Map<number, string>();
  const dayFmt = new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
  // Cached per quarter hour: every zone's offset is a multiple of 15 minutes,
  // so a quarter hour never straddles midnight (an hour would in +05:30).
  const dayOf = (ms: number): string => {
    if (!Number.isFinite(ms)) return "";
    const slot = Math.floor(ms / 900_000);
    let d = dayCache.get(slot);
    if (d === undefined) {
      d = dayFmt.format(ms);
      dayCache.set(slot, d);
    }
    return d;
  };

  // 1. Duplicates and order updates.
  const working = existing.slice();
  const indexById = new Map(working.map((f, i) => [f.id, i]));
  // An order id names one order within a day: some brokers reuse numbers
  // from one day to the next, and an order lives one day.
  const orderKey = (f: JournalFill): string | null =>
    f.orderId === undefined ? null : `${f.symbol}|${f.orderId}|${dayOf(tsOf(f))}`;
  const indexByOrder = new Map<string, number>();
  working.forEach((f, i) => {
    const k = orderKey(f);
    if (k !== null) indexByOrder.set(k, i);
  });
  const fresh: JournalFill[] = [];
  const freshByOrder = new Map<string, number>();
  const freshIds = new Set<string>();
  let duplicates = 0;
  let updated = 0;
  const later = (a: JournalFill, b: JournalFill): boolean =>
    a.executedAt > b.executedAt || (a.executedAt === b.executedAt && a.quantity > b.quantity);
  for (const f of tagged) {
    const k = orderKey(f);
    if (k !== null) {
      const i = indexByOrder.get(k);
      const cur = i === undefined ? undefined : working[i];
      if (i !== undefined && cur !== undefined) {
        if (later(f, cur)) {
          working[i] = { ...f, id: cur.id };
          updated += 1;
        } else {
          duplicates += 1;
        }
        continue;
      }
      const j = freshByOrder.get(k);
      const mine = j === undefined ? undefined : fresh[j];
      if (j !== undefined && mine !== undefined) {
        if (later(f, mine)) fresh[j] = { ...f, id: mine.id };
        duplicates += 1;
        continue;
      }
    }
    const known = indexById.get(f.id);
    if (known !== undefined || freshIds.has(f.id)) {
      // Same content imported before the journal recorded its order id or
      // its kind of export: record them now.
      const cur = known === undefined ? undefined : working[known];
      if (known !== undefined && cur !== undefined) {
        const patch: Partial<JournalFill> = {};
        if (k !== null && cur.orderId === undefined) {
          patch.orderId = f.orderId;
          indexByOrder.set(k, known);
        }
        if (cur.layout === undefined && f.layout !== undefined) patch.layout = f.layout;
        if (Object.keys(patch).length > 0) working[known] = { ...cur, ...patch };
      }
      duplicates += 1;
      continue;
    }
    freshIds.add(f.id);
    if (k !== null) freshByOrder.set(k, fresh.length);
    fresh.push(f);
  }

  // 2. The same trades from two kinds of export, matched one to one.
  const freshSet = new Set(fresh);
  const losses: { loser: Segment; winner: Segment; symbol: string }[] = [];
  const conflictSegs = new Map<string, Set<Segment>>();
  const segsOfFill = new Map<JournalFill, Segment[]>();
  const all = [...working, ...fresh];

  const bySymbol = new Map<string, JournalFill[]>();
  const freshSymbols = new Set(fresh.map((f) => f.symbol));
  for (const f of all) {
    // A fill without a readable time (fills.json edited by hand) is left to
    // buildRoundTrips, which skips it too.
    if (!freshSymbols.has(f.symbol) || !Number.isFinite(tsOf(f))) continue;
    const list = bySymbol.get(f.symbol) ?? [];
    list.push(f);
    bySymbol.set(f.symbol, list);
  }
  for (const [symbol, mine] of bySymbol) {
    mine.sort((a, b) => tsOf(a) - tsOf(b));
    const byRank = new Map<number, Segment[]>();
    for (const rank of new Set(mine.map((f) => layoutRank(f.layout)))) {
      const segs = segments(
        mine.filter((f) => layoutRank(f.layout) === rank),
        freshSet,
        tsOf,
        dayOf,
      );
      for (const seg of segs) {
        for (const f of seg.fills) {
          const list = segsOfFill.get(f) ?? [];
          list.push(seg);
          segsOfFill.set(f, list);
        }
      }
      byRank.set(rank, segs);
    }
    // The most precise kinds first, so a trade three kinds hold goes to the best.
    const ranks = [...byRank.keys()].sort((a, b) => b - a);
    for (const high of ranks) {
      for (const low of ranks) {
        if (low >= high) continue;
        const lows = byRank.get(low) ?? [];
        const highs = byRank.get(high) ?? [];
        // Every pair close enough in time to be one trade, with its distance.
        // Both lists run in time order: walk them together.
        const candidates: { l: Segment; h: Segment; lLoses: boolean; cost: number }[] = [];
        const overlaps: { l: Segment; h: Segment }[] = [];
        let h0 = 0;
        for (const l of lows) {
          if (l.dropped) continue;
          while (h0 < highs.length && (highs[h0]?.end ?? 0) + MATCH_TOLERANCE_MS < l.start) h0 += 1;
          for (let i = h0; i < highs.length; i += 1) {
            const h = highs[i];
            if (h === undefined || h.start > l.end + MATCH_TOLERANCE_MS) break;
            if (h.dropped || h.day !== l.day || !(l.fresh || h.fresh)) continue;
            const cost = Math.abs(l.start - h.start) + Math.abs(l.end - h.end);
            if (sameTrade(l, h) || inProgressOf(l, h)) {
              candidates.push({ l, h, lLoses: true, cost });
            } else if (inProgressOf(h, l)) {
              candidates.push({ l, h, lLoses: false, cost });
            } else if (timeOverlap(l, h)) {
              overlaps.push({ l, h });
            }
          }
        }
        // Closest pairs first; each trade pairs at most once, so a trade only
        // one export has never stands in for its neighbour.
        candidates.sort((a, b) => a.cost - b.cost);
        const paired = new Set<Segment>();
        for (const c of candidates) {
          if (paired.has(c.l) || paired.has(c.h)) continue;
          paired.add(c.l);
          paired.add(c.h);
          const loser = c.lLoses ? c.l : c.h;
          loser.dropped = true;
          losses.push({ loser, winner: c.lLoses ? c.h : c.l, symbol });
        }
        for (const { l, h } of overlaps) {
          if (paired.has(l) || paired.has(h)) continue;
          const key = `${symbol}|${l.day}`;
          const set = conflictSegs.get(key) ?? new Set<Segment>();
          // The trades of this file the conflict concerns.
          if (l.fresh) set.add(l);
          if (h.fresh) set.add(h);
          conflictSegs.set(key, set);
        }
      }
    }
  }

  // A fill that reverses the position belongs to two trades: it goes only
  // when both go. A replaced trade sharing a fill with a trade that stays
  // cannot go without breaking that one, so both stay, reported to check.
  let changed = true;
  while (changed) {
    changed = false;
    for (const { loser, winner, symbol } of losses) {
      if (!loser.dropped) continue;
      const shared = loser.fills.some((f) => (segsOfFill.get(f) ?? []).some((s) => !s.dropped));
      if (!shared) continue;
      loser.dropped = false;
      changed = true;
      const key = `${symbol}|${loser.day}`;
      const set = conflictSegs.get(key) ?? new Set<Segment>();
      for (const seg of [loser, winner]) if (seg.fresh) set.add(seg);
      conflictSegs.set(key, set);
    }
  }
  const drop = new Set<JournalFill>();
  for (const [f, segs] of segsOfFill) if (segs.every((seg) => seg.dropped)) drop.add(f);

  const replaced = new Map<string, ImportFillsResult["replaced"][number]>();
  const kept = new Map<string, ImportFillsResult["kept"][number]>();
  const removedFills = new Map<string, Set<JournalFill>>();
  const keptFills = new Map<string, Set<JournalFill>>();
  const addedFills = new Map<string, Set<JournalFill>>();
  const finalLosses = losses.filter((x) => x.loser.dropped);
  for (const { loser, winner, symbol } of finalLosses) {
    const key = `${symbol}|${loser.day}`;
    for (const f of loser.fills) {
      if (!drop.has(f)) continue;
      const bucket = freshSet.has(f) ? keptFills : removedFills;
      const set = bucket.get(key) ?? new Set<JournalFill>();
      set.add(f);
      bucket.set(key, set);
    }
    if (loser.fills.some((f) => drop.has(f) && !freshSet.has(f))) {
      const set = addedFills.get(key) ?? new Set<JournalFill>();
      for (const f of winner.fills) if (freshSet.has(f)) set.add(f);
      addedFills.set(key, set);
      replaced.set(
        key,
        replaced.get(key) ?? {
          symbol,
          date: loser.day,
          removed: 0,
          added: 0,
          notesMoved: 0,
          notesLost: 0,
        },
      );
    }
  }
  for (const [key, r] of replaced) {
    r.removed = removedFills.get(key)?.size ?? 0;
    r.added = addedFills.get(key)?.size ?? 0;
  }
  for (const [key, set] of keptFills) {
    const [symbol = "", date = ""] = key.split("|");
    kept.set(key, { symbol, date, skipped: set.size });
  }
  const conflicts = [...conflictSegs].map(([key, set]) => {
    const [symbol = "", date = ""] = key.split("|");
    return { symbol, date, trades: set.size };
  });

  // 3. A replaced trade's note follows the trade that took its place, when
  //    they start in the same direction. Written before the fills and
  //    removed from the old ids only after, so a failure in between never
  //    loses a note.
  const moves: { from: string; to: string }[] = [];
  for (const { loser, winner, symbol } of finalLosses) {
    if (loser.id === null) continue;
    const note = notes[loser.id];
    if (note === undefined) continue;
    const r = replaced.get(`${symbol}|${loser.day}`);
    if (winner.id !== null && winner.first === loser.first && notes[winner.id] === undefined) {
      notes[winner.id] = note;
      moves.push({ from: loser.id, to: winner.id });
      if (r) r.notesMoved += 1;
    } else if (r) {
      r.notesLost += 1;
    }
  }
  if (moves.length > 0) writeJson(join(dir, "notes.json"), { version: 1, notes });

  const fills = [...working.filter((f) => !drop.has(f)), ...fresh.filter((f) => !drop.has(f))];
  const added = fresh.filter((f) => !drop.has(f)).length;
  fills.sort((a, b) => tsOf(a) - tsOf(b));
  writeFills(join(dir, "fills.json"), fills);
  if (moves.length > 0) {
    for (const m of moves) delete notes[m.from];
    writeJson(join(dir, "notes.json"), { version: 1, notes });
  }
  const byDate = <T extends { date: string; symbol: string }>(a: T, b: T): number =>
    a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol);
  return {
    added,
    duplicates,
    updated,
    total: fills.length,
    symbols: [...new Set(incoming.map((f) => f.symbol))].sort(),
    replaced: [...replaced.values()].sort(byDate),
    kept: [...kept.values()].sort(byDate),
    conflicts: conflicts.sort(byDate),
  };
}

/** One imported file, as the journal's fills remember it. */
export interface JournalSource {
  /** "<file name> (<content hash>)", as the import recorded it. */
  source: string;
  fills: number;
  symbols: string[];
  /** First and last fill time (ISO). */
  from: string;
  to: string;
}

/** The files the journal's fills came from, most recent fill first. */
export function journalSources(dataDir: string): JournalSource[] {
  const bySource = new Map<string, JournalSource & { symbolSet: Set<string> }>();
  for (const f of loadJournal(dataDir).fills) {
    const cur = bySource.get(f.source) ?? {
      source: f.source,
      fills: 0,
      symbols: [],
      symbolSet: new Set<string>(),
      from: f.executedAt,
      to: f.executedAt,
    };
    cur.fills += 1;
    cur.symbolSet.add(f.symbol);
    if (f.executedAt < cur.from) cur.from = f.executedAt;
    if (f.executedAt > cur.to) cur.to = f.executedAt;
    bySource.set(f.source, cur);
  }
  return [...bySource.values()]
    .map(({ symbolSet, ...rest }) => ({ ...rest, symbols: [...symbolSet].sort() }))
    .sort((a, b) => b.to.localeCompare(a.to));
}

/**
 * Undo an import: remove the fills one file brought. `which` is the source
 * as listed, its content hash, or its file name when only one source has
 * it. Fills that file replaced are not restored: import the other file
 * again to get its trades back. Notes stay in notes.json, on their ids.
 */
export function removeJournalSource(
  dataDir: string,
  which: string,
): { source: string; removed: number; total: number } {
  const wanted = which.trim();
  const sources = journalSources(dataDir).map((s) => s.source);
  const matches = sources.filter(
    (s) => s === wanted || s.endsWith(`(${wanted})`) || s.startsWith(`${wanted} (`),
  );
  if (matches.length === 0) {
    throw new Error(`no imported file '${wanted}' in the journal (see the list of imported files)`);
  }
  if (matches.length > 1) {
    throw new Error(
      `'${wanted}' names ${matches.length} imported files (${matches.join(", ")}): give the one to remove in full`,
    );
  }
  const source = matches[0] ?? "";
  const fills = loadJournal(dataDir).fills;
  const rest = fills.filter((f) => f.source !== source);
  writeFills(join(journalDir(dataDir), "fills.json"), rest);
  return { source, removed: fills.length - rest.length, total: rest.length };
}

/**
 * Replace the note of one trade. Empty fields are dropped, and an empty
 * note removes the entry.
 */
export function saveTripNote(dataDir: string, tripId: string, note: TripNote): TripNote | null {
  const parsed = tripNoteSchema.parse(note);
  const dir = journalDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const notes = loadNotes(dataDir);
  const clean: TripNote = {};
  if (parsed.setup !== undefined && parsed.setup.trim() !== "") clean.setup = parsed.setup.trim();
  const tags = (parsed.tags ?? []).map((t) => t.trim()).filter((t) => t !== "");
  if (tags.length > 0) clean.tags = [...new Set(tags)];
  if (parsed.notes !== undefined && parsed.notes.trim() !== "") clean.notes = parsed.notes;
  if (parsed.rating !== undefined) clean.rating = parsed.rating;
  if (parsed.stopPoints !== undefined) clean.stopPoints = parsed.stopPoints;
  if (Object.keys(clean).length === 0) {
    delete notes[tripId];
  } else {
    clean.updatedAt = new Date().toISOString();
    notes[tripId] = clean;
  }
  writeJson(join(dir, "notes.json"), { version: 1, notes });
  return notes[tripId] ?? null;
}

/** Merge a partial settings change and persist it. */
export function saveJournalSettings(
  dataDir: string,
  patch: Partial<JournalSettings>,
): JournalSettings {
  const dir = journalDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const settings = loadJournalSettings(dataDir);
  const next: JournalSettings = {
    ...settings,
    ...patch,
    contracts: { ...settings.contracts, ...(patch.contracts ?? {}) },
  };
  journalSettingsSchema.parse(next);
  if (!DateTime.local().setZone(next.timeZone).isValid) {
    throw new Error(`unknown time zone '${next.timeZone}'`);
  }
  writeJson(join(dir, "settings.json"), { version: 1, ...next });
  return next;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Session windows for every configured symbol the journal trades, padded around the fills. */
function windowsFor(
  config: EdgeStatsConfig,
  dataDir: string,
  fills: JournalFill[],
): Record<string, SessionWindow[]> {
  const traded = new Set(fills.map((f) => f.symbol));
  const span = extent(fills.map((f) => Date.parse(f.executedAt)).filter((t) => !Number.isNaN(t)));
  if (span === null) return {};
  const from = isoDay(span.min - 7 * 86_400_000);
  const to = isoDay(span.max + 7 * 86_400_000);
  const resolver = makeSessionResolver(config, dataDir);
  const out: Record<string, SessionWindow[]> = {};
  for (const symbol of config.symbols) {
    if (!traded.has(symbol.symbol)) continue;
    out[symbol.symbol] = resolver.resolve(symbol, defaultSessionKey(symbol), from, to);
  }
  return out;
}

/*
  A series' stored bar sizes, remembered until the bars change: measuring
  thousands of trades asks for the same few series over and over, and each
  answer reads the folder. "Change" is this process's own writes
  (store.barsVersion), like the excursion cache: bars synced by another
  process (`edgestats sync` in a terminal while `serve` runs) show after
  `serve` restarts or imports anything.
*/
const storedTfs = new Map<string, string[]>();
let storedTfsVersion = "";
function barTimeframesOf(store: Store, series: string): string[] {
  const version = `${resolve(store.dataDir)}|${store.barsVersion}`;
  if (version !== storedTfsVersion) {
    storedTfs.clear();
    storedTfsVersion = version;
  }
  let tfs = storedTfs.get(series);
  if (tfs === undefined) {
    tfs = store.barTimeframes(series);
    storedTfs.set(series, tfs);
  }
  return tfs;
}

/**
 * Where a trade's bars are stored: its contract's own series (WIN~WINZ26)
 * when the store keeps one for every contract the trade was executed in,
 * else the symbol's rolled series (bars there are filtered by contract).
 */
function tradeSeries(store: Store, trip: JournalTrip): string[] {
  const contracts = tradedContracts(trip);
  if (contracts.length > 0) {
    const names = [...new Set(contracts)].map((c) => contractSeriesName(trip.symbol, c));
    if (names.every((n) => barTimeframesOf(store, n).length > 0)) return names;
  }
  return [trip.symbol];
}

/** Bar sizes stored for every one of the series, finest first. */
function seriesTimeframes(store: Store, series: string[]): string[] {
  const lists = series.map((n) => barTimeframesOf(store, n));
  const first = lists[0] ?? [];
  return first.filter((tf) => lists.every((l) => l.includes(tf)));
}

function seriesGlobs(store: Store, series: string[], tf: string, years: number[]): string[] {
  return series.flatMap((n) => store.barPartitionGlobs(n, tf, years));
}

/**
 * Max adverse / favorable excursion per closed trade, in points per
 * contract, from the store's bars: one query per symbol and contract
 * series. Trades on symbols without bars keep null. A bar counts when it
 * overlaps the holding period, so the excursion can include price action
 * inside the entry and exit bars that happened just outside the trade: an
 * upper bound at bar resolution, measured on the finest bar size covering
 * the trade (excursionTf), whatever size the chart shows.
 */
export async function enrichExcursions(
  store: Store,
  config: EdgeStatsConfig,
  trips: JournalTrip[],
): Promise<JournalTrip[]> {
  const groups = new Map<string, { series: string[]; trips: JournalTrip[] }>();
  for (const t of trips) {
    if (t.status !== "closed" || t.exitTs === null) continue;
    if (!config.symbols.some((s) => s.symbol === t.symbol)) continue;
    const series = tradeSeries(store, t);
    const key = series.join(",");
    const group = groups.get(key) ?? { series, trips: [] };
    group.trips.push(t);
    groups.set(key, group);
  }
  const extremes = new Map<string, { lo: number; hi: number; tf: string }>();
  for (const { series, trips: list } of groups.values()) {
    const years = new Set<number>();
    for (const t of list) {
      years.add(new Date(t.entryTs).getUTCFullYear());
      years.add(new Date(t.exitTs ?? t.entryTs).getUTCFullYear());
    }
    // Finest bar size first: a trade measured on 1-minute bars is not
    // re-measured on 5-minute ones.
    for (const tf of seriesTimeframes(store, series)) {
      const pending = list.filter((t) => !extremes.has(t.id));
      if (pending.length === 0) break;
      const globs = seriesGlobs(store, series, tf, [...years]);
      if (globs.length === 0) continue;
      const tfMs = tfMillis(tf);
      const values = pending
        .map(
          (t) =>
            `(${sqlStr(t.id)}, ${sqlNum(t.entryTs - tfMs)}, ${sqlNum(t.exitTs ?? t.entryTs)}, ${sqlStr(tradedContracts(t).join(","))})`,
        )
        .join(", ");
      const rows = await store.all(`
        SELECT t.id AS id, min(b.low) AS lo, max(b.high) AS hi
        FROM read_parquet([${globs.map((g) => sqlPath(g)).join(", ")}], union_by_name = true) b
        JOIN (VALUES ${values}) t(id, f, e, c) ON b.ts > t.f AND b.ts <= t.e
          AND (t.c = '' OR b.contract IS NULL OR list_contains(string_split(t.c, ','), b.contract))
        GROUP BY t.id
      `);
      for (const r of rows) {
        const id = asStr(r.id);
        const lo = asNum(r.lo);
        const hi = asNum(r.hi);
        if (id !== null && lo !== null && hi !== null) extremes.set(id, { lo, hi, tf });
      }
    }
  }
  return trips.map((t) => {
    const x = extremes.get(t.id);
    if (!x) return t;
    const up = Math.max(0, x.hi - t.avgEntry);
    const down = Math.max(0, t.avgEntry - x.lo);
    return t.direction === "long"
      ? { ...t, mfe: up, mae: down, excursionTf: x.tf }
      : { ...t, mfe: down, mae: up, excursionTf: x.tf };
  });
}

/**
 * The dated contracts a trade was executed in (WINZ26), when every leg names
 * one. Bars carry their contract, and a trade is measured only against bars
 * of its own contract: in a roll week the stored series can be the other
 * contract, priced hundreds of points away. Continuous or plain symbols
 * (WIN$N, PETR4) return [] and match any bar.
 */
export function tradedContracts(trip: JournalTrip): string[] {
  const codes = trip.rawSymbols.map((s) => s.toUpperCase());
  return codes.length > 0 && codes.every(isContractCode) ? codes : [];
}

function contractFilter(trip: JournalTrip): string {
  const codes = tradedContracts(trip);
  if (codes.length === 0) return "";
  return `AND (contract IS NULL OR contract IN (${codes.map((c) => sqlStr(c)).join(", ")}))`;
}

/** A bar size in milliseconds (1m, 5m, 1h, 1d); 1 minute when unreadable. */
export function tfMillis(tf: string): number {
  const m = /^(\d+)(m|h|d)$/.exec(tf);
  if (!m) return 60_000;
  const n = Number(m[1]);
  return n * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000);
}

export interface JournalView {
  trips: JournalTrip[];
  summary: JournalSummary;
  equity: EquityPoint[];
  days: DayResult[];
  groups: GroupSummary[];
  groupBy: JournalGroupBy;
  settings: JournalSettings;
  /** Every journal symbol and setup in use, for filter menus. */
  symbols: string[];
  setupsInUse: string[];
  fills: number;
}

export interface JournalViewOptions extends JournalFilter {
  groupBy?: JournalGroupBy;
}

/*
  The trades, cached. Rebuilding them reads and validates every fill,
  resolves the session calendar over the whole history and measures every
  trade's excursions, about a second for two years of scalping, which the
  dashboard paid on every chart switch. The cache holds while the journal
  files, the configured symbols, the calendar folder and the stored bars are
  unchanged; any change rebuilds the affected layer. Notes are attached
  last, keyed on notes.json, so saving a note does not re-measure trades.
  The calendar is checked by its folder's mtime, which changes when a file
  is added or removed there but not when one is edited in place: after
  editing a calendar file, restart `edgestats serve`.
*/
interface TripsCache {
  key: string;
  trips: RoundTrip[];
  settings: JournalSettings;
  fills: number;
}
interface ExcursionCache {
  key: string;
  byId: Map<string, Pick<JournalTrip, "mae" | "mfe" | "excursionTf">>;
}
let tripsCache: TripsCache | null = null;
let excursionCache: ExcursionCache | null = null;
/** The finished trades (notes and excursions attached) and an index by id. */
let viewTripsCache: { key: string; trips: JournalTrip[]; byId: Map<string, JournalTrip> } | null =
  null;

function tripsKey(dataDir: string, config: EdgeStatsConfig): string {
  const dir = journalDir(dataDir);
  return [
    resolve(dataDir),
    stamp(join(dir, "fills.json")),
    stamp(join(dir, "settings.json")),
    stamp(join(dataDir, "calendar")),
    JSON.stringify(config.symbols),
  ].join("|");
}

/** Every trade with its note and, given a store, its excursions. */
async function journalTrips(
  dataDir: string,
  config: EdgeStatsConfig,
  store: Store | null,
): Promise<{
  trips: JournalTrip[];
  byId: Map<string, JournalTrip>;
  settings: JournalSettings;
  fills: number;
}> {
  const key = tripsKey(dataDir, config);
  let cached = tripsCache;
  if (cached?.key !== key) {
    const fills = loadFills(dataDir);
    const settings = loadJournalSettings(dataDir);
    const windows = windowsFor(config, dataDir, fills);
    cached = {
      key,
      trips: buildRoundTrips(fills, settings, windows),
      settings,
      fills: fills.length,
    };
    tripsCache = cached;
  }
  const xKey = store ? `${key}|${resolve(store.dataDir)}|${store.barsVersion}` : `${key}|none`;
  const viewKey = `${xKey}|${stamp(join(journalDir(dataDir), "notes.json"))}`;
  if (viewTripsCache?.key === viewKey) {
    const v = viewTripsCache;
    return { trips: v.trips, byId: v.byId, settings: cached.settings, fills: cached.fills };
  }
  let trips = withNotes(cached.trips, loadNotes(dataDir));
  if (store) {
    if (excursionCache?.key !== xKey) {
      const measured = await enrichExcursions(store, config, trips);
      excursionCache = {
        key: xKey,
        byId: new Map(
          measured.map((t) => [t.id, { mae: t.mae, mfe: t.mfe, excursionTf: t.excursionTf }]),
        ),
      };
    }
    const byId = excursionCache.byId;
    trips = trips.map((t) => {
      const x = byId.get(t.id);
      return x ? { ...t, ...x } : t;
    });
  }
  const index = new Map(trips.map((t) => [t.id, t]));
  viewTripsCache = { key: viewKey, trips, byId: index };
  return { trips, byId: index, settings: cached.settings, fills: cached.fills };
}

/**
 * Everything the journal shows, from one read: trades (with notes, R and
 * excursions), the summary, equity curve, daily results and one breakdown.
 * Works without a store or market data; those only add trade dates from
 * the session calendar and the excursions.
 */
export async function buildJournalView(
  dataDir: string,
  config: EdgeStatsConfig,
  store: Store | null,
  opts: JournalViewOptions = {},
): Promise<JournalView> {
  const { trips: all, settings, fills } = await journalTrips(dataDir, config, store);
  const trips = filterTrips(all, opts);
  const groupBy = opts.groupBy ?? "setup";
  return {
    trips,
    summary: summarize(trips, config.minN),
    equity: equityCurve(trips),
    days: dailyResults(trips),
    groups: groupSummaries(trips, groupBy, config.minN),
    groupBy,
    settings,
    symbols: [...new Set(all.map((t) => t.symbol))].sort(),
    setupsInUse: [...new Set(all.map(setupOf))].sort(),
    fills,
  };
}

/** One trade by id, with its note and excursions; null when there is none. */
export async function findTrip(
  dataDir: string,
  config: EdgeStatsConfig,
  store: Store | null,
  tripId: string,
): Promise<{ trip: JournalTrip; settings: JournalSettings } | null> {
  const { byId, settings } = await journalTrips(dataDir, config, store);
  const trip = byId.get(tripId);
  return trip ? { trip, settings } : null;
}

export interface TripBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** A bar size the trade chart can switch to, and where its bars come from. */
export interface TripTimeframe {
  tf: string;
  /** "stored": imported at this size; "aggregated": built from a finer stored size; "none": no bars cover the trade. */
  source: "stored" | "aggregated" | "none";
  /** The stored size an aggregated option is built from. */
  from: string | null;
}

/** How much of the market around the trade to show. */
export type TripWindow = "trade" | "day" | "week";

export interface TripBarsResult {
  trip: JournalTrip;
  tf: string;
  /** The size asked for, when it could not be shown and `tf` is the nearest available one. */
  requestedTf: string | null;
  /** Where the bars shown come from: imported at this size, built from finer sizes, or both (bucket by bucket, imported wins). */
  source: "stored" | "aggregated" | "mixed" | "none";
  /** The finer imported sizes some of the bars were built from, finest first. */
  aggregatedFrom: string[];
  /** Every size the chart can switch to for this trade, finest first. */
  timeframes: TripTimeframe[];
  window: TripWindow;
  /** The requested span, UTC ms. */
  fromTs: number;
  toTs: number;
  /**
   * True when the span held more bars than are sent: the bars sent are the
   * ones ending at the trade (the trade always shows, with as much of the
   * time before it as fits).
   */
  truncated: boolean;
  tz: string;
  bars: TripBar[];
  /** Why there are no bars, when there are none. */
  note: string | null;
}

export interface TripBarsOptions {
  /** Bar size to show (1m, 5m, 15m, 30m, 60m, …); default the finest covering the trade. */
  tf?: string;
  window?: TripWindow;
}

/** Sizes the chart always offers; stored sizes outside this list are added. */
export const CHART_TIMEFRAMES = ["1m", "5m", "15m", "30m", "60m"] as const;
/**
 * Bars per chart. A week of WIN in 1 minute is about 2 800 (five sessions of
 * 565); an SVG with more candles than the chart has pixels draws nothing
 * more, it only gets slower. Past this the bars ending at the trade are kept.
 */
export const TRIP_MAX_BARS = 3_000;
/** "trade" window: this many bars either side of the trade. */
const TRIP_PAD_BARS = 40;

function tripSpan(
  trip: JournalTrip,
  tfMs: number,
  window: TripWindow,
  tz: string,
): { from: number; to: number } {
  const exit = trip.exitTs ?? trip.entryTs;
  let from: number;
  let to: number;
  if (window === "trade") {
    const pad = TRIP_PAD_BARS * tfMs;
    from = trip.entryTs - pad;
    to = exit + pad;
  } else {
    const start = DateTime.fromMillis(trip.entryTs, { zone: tz }).startOf("day");
    const end = DateTime.fromMillis(exit, { zone: tz }).endOf("day");
    from = (window === "week" ? start.minus({ days: 6 }) : start).toMillis();
    to = end.toMillis();
  }
  // Whole buckets only: a 15-minute bar built from 1-minute bars at the edge
  // of the span would otherwise miss the minutes before `from` (wrong open,
  // volume) or after `to` (wrong close).
  return { from: Math.floor(from / tfMs) * tfMs, to: Math.floor(to / tfMs) * tfMs + tfMs - 1 };
}

/**
 * The bars to send when the span holds more than TRIP_MAX_BARS: the ones
 * ending a few bars after the trade, so the trade is drawn whole and the
 * rest of the room goes to the time before it (what led to the trade). A
 * trade longer than the limit itself starts the window a few bars before
 * its entry instead, so its entry always shows.
 */
export function keepAroundTrade<T extends Record<string, unknown>>(
  rows: T[],
  trip: JournalTrip,
): T[] {
  if (rows.length <= TRIP_MAX_BARS) return rows;
  const exit = trip.exitTs ?? trip.entryTs;
  let exitIdx = rows.findIndex((r) => (asNum(r.ts) ?? 0) > exit);
  if (exitIdx === -1) exitIdx = rows.length;
  // The bar holding the entry: the last one starting at or before it (the
  // last bar of all when every bar starts before it).
  const afterEntry = rows.findIndex((r) => (asNum(r.ts) ?? 0) > trip.entryTs);
  const entryIdx = afterEntry === -1 ? rows.length - 1 : Math.max(0, afterEntry - 1);
  const end = Math.min(rows.length, exitIdx + TRIP_PAD_BARS);
  let start = Math.max(0, end - TRIP_MAX_BARS);
  if (start > entryIdx) start = Math.max(0, entryIdx - TRIP_PAD_BARS);
  return rows.slice(start, start + TRIP_MAX_BARS);
}

/**
 * The trade plus the market around it, for the trade chart, at any bar
 * size: a size imported as such is read directly; a coarser one is built
 * from the finer imported sizes that divide it (1m → 15m), so 15 and 60
 * minutes work with only 1-minute exports. Only bars of the contract the
 * trade was executed in are used. `timeframes` lists what the chart can
 * switch to for this trade.
 */
export async function getTripBars(
  dataDir: string,
  config: EdgeStatsConfig,
  store: Store,
  tripId: string,
  opts: TripBarsOptions = {},
): Promise<TripBarsResult | null> {
  const found = await findTrip(dataDir, config, store, tripId);
  if (!found) return null;
  const { trip } = found;
  const tz = found.settings.timeZone;
  const window = opts.window ?? "trade";
  const empty = (note: string, tf = opts.tf ?? "1m"): TripBarsResult => {
    const span = tripSpan(trip, tfMillis(tf), window, tz);
    return {
      trip,
      tf,
      requestedTf: null,
      source: "none",
      aggregatedFrom: [],
      timeframes: [],
      window,
      fromTs: span.from,
      toTs: span.to,
      truncated: false,
      tz,
      bars: [],
      note,
    };
  };
  const cfg = config.symbols.find((s) => s.symbol === trip.symbol);
  if (!cfg) {
    return empty(
      `${trip.symbol} is not a configured symbol, so there are no bars to draw. Import its bars (edgestats bars import) or add it to edge-stats.config.json.`,
    );
  }
  const series = tradeSeries(store, trip);

  // Which stored sizes have bars during the trade itself.
  const holdFrom = trip.entryTs;
  const holdTo = trip.exitTs ?? trip.entryTs;
  const holdYears = [new Date(holdFrom).getUTCFullYear(), new Date(holdTo).getUTCFullYear()];
  const stored = seriesTimeframes(store, series);
  const covering: string[] = [];
  for (const size of stored) {
    const globs = seriesGlobs(store, series, size, holdYears);
    if (globs.length === 0) continue;
    const row = await store.one(`
      SELECT count(*) AS n
      FROM read_parquet([${globs.map((g) => sqlPath(g)).join(", ")}], union_by_name = true)
      WHERE ts > ${sqlNum(holdFrom - tfMillis(size))} AND ts <= ${sqlNum(holdTo)} ${contractFilter(trip)}
    `);
    if ((asNum(row?.n) ?? 0) > 0) covering.push(size);
  }

  const sizes = [...new Set([...covering, ...CHART_TIMEFRAMES])].sort(
    (a, b) => tfMillis(a) - tfMillis(b),
  );
  const timeframes: TripTimeframe[] = sizes.map((tf) => {
    if (covering.includes(tf)) return { tf, source: "stored", from: null };
    const base = covering.find(
      (s) => tfMillis(s) < tfMillis(tf) && tfMillis(tf) % tfMillis(s) === 0,
    );
    return base ? { tf, source: "aggregated", from: base } : { tf, source: "none", from: null };
  });

  // An unavailable size falls back to the nearest available one (a saved
  // preference of 15m still draws a trade that only has 1m and 5m nearby).
  let wanted = opts.tf ?? covering[0];
  let requestedTf: string | null = null;
  const usable = timeframes.filter((t) => t.source !== "none");
  if (wanted !== undefined && !usable.some((t) => t.tf === wanted) && usable.length > 0) {
    const target = Math.log(tfMillis(wanted));
    const nearest = [...usable].sort(
      (a, b) =>
        Math.abs(Math.log(tfMillis(a.tf)) - target) - Math.abs(Math.log(tfMillis(b.tf)) - target) ||
        tfMillis(a.tf) - tfMillis(b.tf),
    )[0];
    requestedTf = wanted;
    wanted = nearest?.tf;
  }
  const choice = timeframes.find((t) => t.tf === wanted);
  if (wanted === undefined || choice === undefined || choice.source === "none") {
    const contracts = tradedContracts(trip);
    const result = empty(
      wanted === undefined || covering.length === 0
        ? `No ${cfg.symbol} bars${contracts.length > 0 ? ` of ${contracts.join("/")}` : ""} in the store around this trade. Import or sync bars covering ${trip.tradeDate}.`
        : `No ${wanted} bars cover this trade, and no finer imported size divides it.`,
      wanted ?? "1m",
    );
    return { ...result, timeframes };
  }

  const tf = choice.tf;
  const tfMs = tfMillis(tf);
  const span = tripSpan(trip, tfMs, window, tz);
  const years: number[] = [];
  for (
    let y = new Date(span.from).getUTCFullYear();
    y <= new Date(span.to).getUTCFullYear();
    y += 1
  ) {
    years.push(y);
  }
  // Bars at this size as imported, plus the same size built from every
  // finer imported size that divides it, bucket by bucket (imported wins,
  // then the finest): a week window can mix days exported in 5m with days
  // only exported in 1m.
  const bases = stored.filter((s) => tfMillis(s) < tfMs && tfMs % tfMillis(s) === 0);
  const where = `ts >= ${sqlNum(span.from)} AND ts <= ${sqlNum(span.to)} ${contractFilter(trip)}`;
  const read = (size: string) =>
    `read_parquet([${seriesGlobs(store, series, size, years)
      .map((g) => sqlPath(g))
      .join(", ")}], union_by_name = true)`;
  const parts: string[] = [];
  if (stored.includes(tf) && seriesGlobs(store, series, tf, years).length > 0) {
    parts.push(
      `SELECT ts, open, high, low, close, volume, 0 AS pri FROM ${read(tf)} WHERE ${where}`,
    );
  }
  bases.forEach((base, k) => {
    if (seriesGlobs(store, series, base, years).length === 0) return;
    parts.push(`SELECT (ts // ${tfMs}) * ${tfMs} AS ts,
                arg_min(open, ts) AS open, max(high) AS high, min(low) AS low,
                arg_max(close, ts) AS close, sum(volume) AS volume, ${k + 1} AS pri
         FROM ${read(base)} WHERE ${where} GROUP BY 1`);
  });
  const rows =
    parts.length === 0
      ? []
      : await store.all(`
          SELECT ts, arg_min(open, pri) AS open, arg_min(high, pri) AS high,
                 arg_min(low, pri) AS low, arg_min(close, pri) AS close,
                 arg_min(volume, pri) AS volume, min(pri) AS pri
          FROM (${parts.join(" UNION ALL ")})
          GROUP BY ts ORDER BY ts`);
  const kept = keepAroundTrade(rows, trip);
  const bars = kept.map((r) => ({
    ts: asNum(r.ts) ?? 0,
    open: asNum(r.open) ?? 0,
    high: asNum(r.high) ?? 0,
    low: asNum(r.low) ?? 0,
    close: asNum(r.close) ?? 0,
    volume: asNum(r.volume) ?? 0,
  }));
  const fromStored = kept.filter((r) => asNum(r.pri) === 0).length;
  const usedBases = bases.filter((_, k) => kept.some((r) => asNum(r.pri) === k + 1));
  const source: TripBarsResult["source"] =
    bars.length === 0
      ? "none"
      : fromStored === bars.length
        ? "stored"
        : fromStored === 0
          ? "aggregated"
          : "mixed";
  return {
    trip,
    tf,
    requestedTf,
    source,
    aggregatedFrom: usedBases,
    timeframes,
    window,
    fromTs: span.from,
    toTs: span.to,
    truncated: rows.length > kept.length,
    tz,
    bars,
    note: bars.length === 0 ? `No ${tf} bars in this window.` : null,
  };
}

/**
 * Rebuild the TRADED / TRADED_WIN / TRADED_LOSS day tags from every journal
 * fill on a configured symbol, with the journal's multipliers, so the
 * query engine can condition on the days you traded. Returns the number of
 * tagged days, or null when no fill is on a configured symbol.
 */
export async function refreshTradeTagsFromJournal(
  store: Store,
  config: EdgeStatsConfig,
): Promise<number | null> {
  const fills = loadFills(store.dataDir);
  const settings = loadJournalSettings(store.dataDir);
  const windows = windowsFor(config, store.dataDir, fills);
  if (Object.keys(windows).length === 0) return null;
  const multipliers: Record<string, number> = {};
  for (const symbol of Object.keys(windows)) {
    multipliers[symbol] = contractFor(settings, symbol).multiplier;
  }
  const tradeFills: TradeFill[] = fills.map((f) => ({
    symbol: f.symbol,
    side: f.side,
    quantity: f.quantity,
    price: f.price,
    fee: f.fee,
    executedAt: f.executedAt,
  }));
  const result = buildTradeTags({
    fills: tradeFills,
    windowsBySymbol: windows,
    multipliers,
    source: "journal",
    importedOn: isoDay(Date.now()),
  });
  if (result.counts.tagged === 0) return null;
  await writeTradeTags(store, result.events);
  return result.counts.tradedDays;
}

export interface MultiplierCheck {
  symbol: string;
  /** Multiplier the journal prices this symbol with before the import. */
  configured: number;
  /** True when the journal settings name it; false when it is a default. */
  explicit: boolean;
  /** The multiplier the report's own results imply, when its rows agree. */
  implied: number | null;
  /** Operations with a non-zero point result that the check used. */
  rows: number;
  /** "ok", "adopted" (default replaced by the report's), "mismatch" (your setting disagrees), "inconsistent" (rows disagree). */
  status: "ok" | "adopted" | "mismatch" | "inconsistent";
}

function roundMultiplier(x: number): number {
  return Number(x.toPrecision(3));
}

/**
 * Check the journal's contract multipliers against a round-trip report's
 * own results: result ÷ (points × contracts) per operation. When three in
 * four rows of a symbol agree (within 1%) and the settings name no multiplier for
 * it, the report's value is adopted and saved; a setting that disagrees is
 * kept and flagged.
 */
export function checkReportedMultipliers(
  dataDir: string,
  reported: ReportedTrip[],
  storeSymbols: Iterable<string>,
  map: Record<string, string> = {},
): MultiplierCheck[] {
  const settings = loadJournalSettings(dataDir);
  const known = [...storeSymbols];
  const bySymbol = new Map<string, number[]>();
  for (const r of reported) {
    const dir = r.direction === "long" ? 1 : -1;
    const pointsTotal = dir * (r.exitPrice - r.entryPrice) * r.quantity;
    if (Math.abs(pointsTotal) < 1e-9 || r.result === 0) continue;
    const symbol = journalSymbol(r.symbol, known, map);
    const list = bySymbol.get(symbol) ?? [];
    list.push(r.result / pointsTotal);
    bySymbol.set(symbol, list);
  }
  const checks: MultiplierCheck[] = [];
  const adopt: Record<string, { multiplier: number }> = {};
  for (const [symbol, ratios] of bySymbol) {
    const sorted = [...ratios].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    // Reports round averaged prices (5.590,67), which skews the ratio of a
    // small-point operation; three in four rows agreeing is agreement.
    const close = ratios.filter((x) => Math.abs(x - median) <= 0.01 * median).length;
    const agree = median > 0 && close >= 0.75 * ratios.length;
    const explicit = settings.contracts[symbol]?.multiplier !== undefined;
    const configured = contractFor(settings, symbol).multiplier;
    const implied = agree ? roundMultiplier(median) : null;
    let status: MultiplierCheck["status"];
    if (implied === null) status = "inconsistent";
    else if (Math.abs(implied - configured) <= 0.01 * implied) status = "ok";
    else if (explicit) status = "mismatch";
    else {
      status = "adopted";
      adopt[symbol] = { multiplier: implied };
    }
    checks.push({ symbol, configured, explicit, implied, rows: ratios.length, status });
  }
  if (Object.keys(adopt).length > 0) saveJournalSettings(dataDir, { contracts: adopt });
  return checks.sort((a, b) => a.symbol.localeCompare(b.symbol));
}
