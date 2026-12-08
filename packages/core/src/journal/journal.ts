/*
  Trade journal persistence and the views built from it.

  Layout under <dataDir>/journal/ (plain JSON, yours to back up or edit):
    fills.json     every imported fill, deduplicated by id
    notes.json     what you wrote per trade, keyed by trade id
    settings.json  zone, contract multipliers and costs, setup and tag lists

  Trades are not stored: they are rebuilt from the fills on every read, so
  fixing a multiplier or importing a missing fill re-prices history. A
  trade's id is its first fill's id, so notes stay attached across
  re-imports.

  Writes go through a temp file and a rename, so a crash mid-write leaves
  the previous version intact.
*/
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import type { EdgeStatsConfig } from "../config";
import { defaultSessionKey } from "../config";
import { makeSessionResolver } from "../calendar";
import type { SessionWindow } from "../calendar/types";
import type { Store } from "../store/store";
import { sqlNum, sqlPath, sqlStr } from "../util/sql";
import { asNum, asStr } from "../util/values";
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

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export interface JournalData {
  fills: JournalFill[];
  notes: Record<string, TripNote>;
  settings: JournalSettings;
}

export function loadJournal(dataDir: string): JournalData {
  const dir = journalDir(dataDir);
  const fills = readJson(join(dir, "fills.json"), z.object({ fills: z.array(fillSchema) }), {
    fills: [],
  }).fills;
  const notes = readJson(
    join(dir, "notes.json"),
    z.object({ notes: z.record(z.string(), tripNoteSchema) }),
    { notes: {} },
  ).notes as Record<string, TripNote>;
  const stored = readJson(
    join(dir, "settings.json"),
    journalSettingsSchema.partial(),
    {} as Partial<JournalSettings>,
  );
  return { fills, notes, settings: { ...defaultJournalSettings(), ...stored } };
}

export interface ImportFillsResult {
  added: number;
  duplicates: number;
  total: number;
  symbols: string[];
  /**
   * Symbol-days the journal already had from a different export (no fill in
   * common), where this import's file is the more precise kind and replaced
   * them: an order list beats an operations report.
   */
  replaced: { symbol: string; date: string; removed: number; added: number; notesLost: number }[];
  /** Symbol-days kept from the earlier, at least as precise export; this file's fills for them were left out. */
  kept: { symbol: string; date: string; skipped: number }[];
}

const LAYOUT_RANK = { fills: 2, "round-trips": 1 } as const;

function layoutRank(layout: JournalFill["layout"]): number {
  return layout === undefined ? 0 : LAYOUT_RANK[layout];
}

/**
 * Merge fills into the journal; fills already present (same id) are skipped.
 *
 * The same day can arrive in two kinds of export: an operations report
 * (one row per operation, minute times, rounded averages) and an order
 * list (one row per execution, to the millisecond). Their fills never
 * share ids, so merging both would count every trade twice. When a
 * symbol-day is already in the journal and this import has no fill in
 * common with it, the more precise kind wins: an order list replaces a
 * report's day, and a report's day is left out where the journal already
 * has it. Notes on replaced trades are dropped from view (their trade
 * ids change) and counted in the result.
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
  const dayKey = (f: JournalFill): string =>
    `${f.symbol}|${DateTime.fromISO(f.executedAt, { zone }).toISODate() ?? ""}`;
  const tagged = incoming.map((f) => (opts.layout ? { ...f, layout: opts.layout } : f));
  const existingIds = new Set(existing.map((f) => f.id));

  const byKey = <T extends JournalFill>(list: T[]): Map<string, T[]> => {
    const m = new Map<string, T[]>();
    for (const f of list) {
      const k = dayKey(f);
      const arr = m.get(k) ?? [];
      arr.push(f);
      m.set(k, arr);
    }
    return m;
  };
  const oldDays = byKey(existing);
  const newDays = byKey(tagged);

  const replaced: ImportFillsResult["replaced"] = [];
  const kept: ImportFillsResult["kept"] = [];
  const dropKeys = new Set<string>();
  const skipKeys = new Set<string>();
  for (const [key, mine] of newDays) {
    const theirs = oldDays.get(key);
    if (!theirs || mine.some((f) => existingIds.has(f.id))) continue;
    const [symbol = "", date = ""] = key.split("|");
    const oldRank = Math.max(...theirs.map((f) => layoutRank(f.layout)));
    const newRank = layoutRank(opts.layout);
    if (newRank > oldRank) {
      dropKeys.add(key);
      const oldIds = new Set(theirs.flatMap((f) => [f.id, `${f.id}-r`]));
      replaced.push({
        symbol,
        date,
        removed: theirs.length,
        added: mine.length,
        notesLost: Object.keys(notes).filter((id) => oldIds.has(id)).length,
      });
    } else {
      skipKeys.add(key);
      kept.push({ symbol, date, skipped: mine.length });
    }
  }

  const fills = existing.filter((f) => !dropKeys.has(dayKey(f)));
  const ids = new Set(fills.map((f) => f.id));
  let added = 0;
  let duplicates = 0;
  for (const f of tagged) {
    if (skipKeys.has(dayKey(f))) continue;
    if (ids.has(f.id)) {
      duplicates += 1;
      continue;
    }
    ids.add(f.id);
    fills.push(f);
    added += 1;
  }
  fills.sort((a, b) => a.executedAt.localeCompare(b.executedAt));
  writeJson(join(dir, "fills.json"), { version: 1, fills });
  return {
    added,
    duplicates,
    total: fills.length,
    symbols: [...new Set(incoming.map((f) => f.symbol))].sort(),
    replaced: replaced.sort(
      (a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol),
    ),
    kept: kept.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol)),
  };
}

/**
 * Replace the note of one trade. Empty fields are dropped, and an empty
 * note removes the entry.
 */
export function saveTripNote(dataDir: string, tripId: string, note: TripNote): TripNote | null {
  const parsed = tripNoteSchema.parse(note);
  const dir = journalDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const { notes } = loadJournal(dataDir);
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
  const { settings } = loadJournal(dataDir);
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
  const stamps = fills.map((f) => Date.parse(f.executedAt)).filter((t) => !Number.isNaN(t));
  if (stamps.length === 0) return {};
  const from = isoDay(Math.min(...stamps) - 7 * 86_400_000);
  const to = isoDay(Math.max(...stamps) + 7 * 86_400_000);
  const resolver = makeSessionResolver(config, dataDir);
  const out: Record<string, SessionWindow[]> = {};
  for (const symbol of config.symbols) {
    if (!traded.has(symbol.symbol)) continue;
    out[symbol.symbol] = resolver.resolve(symbol, defaultSessionKey(symbol), from, to);
  }
  return out;
}

/**
 * Max adverse / favorable excursion per closed trade, in points per
 * contract, from the store's bars: one query per symbol. Trades on symbols
 * without bars keep null. A bar counts when it overlaps the holding period,
 * so the excursion can include price action inside the entry and exit bars
 * that happened just outside the trade: an upper bound at bar resolution.
 */
export async function enrichExcursions(
  store: Store,
  config: EdgeStatsConfig,
  trips: JournalTrip[],
): Promise<JournalTrip[]> {
  const bySymbol = new Map<string, JournalTrip[]>();
  for (const t of trips) {
    if (t.status !== "closed" || t.exitTs === null) continue;
    const cfg = config.symbols.find((s) => s.symbol === t.symbol);
    if (!cfg) continue;
    const list = bySymbol.get(t.symbol) ?? [];
    list.push(t);
    bySymbol.set(t.symbol, list);
  }
  const extremes = new Map<string, { lo: number; hi: number; tf: string }>();
  for (const [symbol, list] of bySymbol) {
    const years = new Set<number>();
    for (const t of list) {
      years.add(new Date(t.entryTs).getUTCFullYear());
      years.add(new Date(t.exitTs ?? t.entryTs).getUTCFullYear());
    }
    // Finest bar size first: a trade measured on 1-minute bars is not
    // re-measured on 5-minute ones.
    for (const tf of store.barTimeframes(symbol)) {
      const pending = list.filter((t) => !extremes.has(t.id));
      if (pending.length === 0) break;
      const globs = store.barPartitionGlobs(symbol, tf, [...years]);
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
  return codes.length > 0 && codes.every((c) => /^[A-Z]{3}[FGHJKMNQUVXZ]\d{2}$/.test(c))
    ? codes
    : [];
}

function contractFilter(trip: JournalTrip): string {
  const codes = tradedContracts(trip);
  if (codes.length === 0) return "";
  return `AND (contract IS NULL OR contract IN (${codes.map((c) => sqlStr(c)).join(", ")}))`;
}

function tfMillis(tf: string): number {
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
  const { fills, notes, settings } = loadJournal(dataDir);
  const windows = windowsFor(config, dataDir, fills);
  let all = withNotes(buildRoundTrips(fills, settings, windows), notes);
  if (store) all = await enrichExcursions(store, config, all);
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
    fills: fills.length,
  };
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
  /** True when the span held more bars than are sent (the latest are dropped). */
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
const TRIP_MAX_BARS = 3_000;
/** "trade" window: this many bars either side of the trade, at least 30 minutes. */
const TRIP_PAD_BARS = 40;

function tripSpan(
  trip: JournalTrip,
  tfMs: number,
  window: TripWindow,
  tz: string,
): { from: number; to: number } {
  const exit = trip.exitTs ?? trip.entryTs;
  if (window === "trade") {
    const pad = Math.max(30 * 60_000, TRIP_PAD_BARS * tfMs);
    return { from: trip.entryTs - pad, to: exit + pad };
  }
  const start = DateTime.fromMillis(trip.entryTs, { zone: tz }).startOf("day");
  const end = DateTime.fromMillis(exit, { zone: tz }).endOf("day");
  return {
    from: (window === "week" ? start.minus({ days: 6 }) : start).toMillis(),
    to: end.toMillis(),
  };
}

/**
 * The trade plus the market around it, for the trade chart, at any bar
 * size: a size imported as such is read directly; a coarser one is built
 * from the finest imported size that divides it (1m → 15m), so 15 and 60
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
  const view = await buildJournalView(dataDir, config, store);
  const trip = view.trips.find((t) => t.id === tripId);
  if (!trip) return null;
  const tz = view.settings.timeZone;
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

  // Which stored sizes have bars during the trade itself.
  const holdFrom = trip.entryTs;
  const holdTo = trip.exitTs ?? trip.entryTs;
  const holdYears = [new Date(holdFrom).getUTCFullYear(), new Date(holdTo).getUTCFullYear()];
  const covering: string[] = [];
  for (const size of store.barTimeframes(cfg.symbol)) {
    const globs = store.barPartitionGlobs(cfg.symbol, size, holdYears);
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
  // Bars at this size as imported, plus the same size built from the finest
  // imported size that divides it, bucket by bucket (imported wins): a week
  // window can mix days exported in 5m with days only exported in 1m.
  const stored = store.barTimeframes(cfg.symbol);
  // Every finer imported size that divides this one, finest first.
  const bases = stored.filter((s) => tfMillis(s) < tfMs && tfMs % tfMillis(s) === 0);
  const where = `ts >= ${sqlNum(span.from)} AND ts <= ${sqlNum(span.to)} ${contractFilter(trip)}`;
  const read = (size: string) =>
    `read_parquet([${store
      .barPartitionGlobs(cfg.symbol, size, years)
      .map((g) => sqlPath(g))
      .join(", ")}], union_by_name = true)`;
  const parts: string[] = [];
  if (stored.includes(tf) && store.barPartitionGlobs(cfg.symbol, tf, years).length > 0) {
    parts.push(
      `SELECT ts, open, high, low, close, volume, 0 AS pri FROM ${read(tf)} WHERE ${where}`,
    );
  }
  bases.forEach((base, k) => {
    if (store.barPartitionGlobs(cfg.symbol, base, years).length === 0) return;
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
          GROUP BY ts ORDER BY ts LIMIT ${TRIP_MAX_BARS + 1}`);
  const kept = rows.slice(0, TRIP_MAX_BARS);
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
    truncated: rows.length > TRIP_MAX_BARS,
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
  const { fills, settings } = loadJournal(store.dataDir);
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
  const { settings } = loadJournal(dataDir);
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
