/*
  Trade journal core: fills → round-trip trades → performance statistics.
  Pure functions only; persistence and bar lookups live in ./journal.ts.

  Conventions, stated plainly because they decide every number:
  - A trade (round trip) runs from a flat position to the next flat
    position, per symbol. Adding to the position scales in; partial exits
    scale out; a fill that crosses through zero closes the trade and opens
    a new one in the other direction with the remainder.
  - Prices are averaged per side: `avgEntry` over the fills that opened or
    added, `avgExit` over the fills that reduced. `points` is
    (avgExit - avgEntry) × direction, per contract.
  - Result in money = direction × (exit value - entry value) × multiplier,
    minus fees: the fills' own fees plus the per-contract cost from the
    journal settings, charged on every contract bought or sold.
  - A trade wins when its net result is > 0, loses when < 0; exactly 0 is
    breakeven. Open trades carry no result and are left out of statistics.
  - The win rate is a proportion like every other estimate in the engine,
    so it travels with N and a Wilson 95% interval. A month of trading is
    a small sample, and the interval says so.
*/
import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { SessionWindow } from "../calendar/types";
import { wilson } from "../stats/stats";
import { extent } from "../util/values";
import { assignTradeDate, type TradeFill } from "../trades";

/** One fill as the journal stores it: normalized, timestamped, with a stable id. */
export interface JournalFill {
  /** Stable across re-imports of the same statement (content hash + occurrence). */
  id: string;
  /** Journal symbol: the contract root (WINZ25 → WIN) or a mapped store symbol. */
  symbol: string;
  /** Symbol as the statement wrote it. */
  rawSymbol: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  /** Fees from the statement, account currency. */
  fee: number;
  /** UTC ISO 8601. */
  executedAt: string;
  /** Where the fill came from (file name + content hash). */
  source: string;
  /**
   * The kind of file it came from: one row per execution ("fills", e.g. an
   * order list) or one row per operation ("round-trips", e.g. a performance
   * report, with rounded average prices and minute times). Absent on fills
   * imported before this was recorded.
   */
  layout?: "fills" | "round-trips";
  /** The statement's order id (account:ClOrdID), when it names one. */
  orderId?: string;
}

export interface ContractSettings {
  /** Money per point per contract (WIN 0.20, WDO 10). */
  multiplier?: number;
  /** Cost per contract per side (brokerage + exchange fees) not in the statement. */
  feePerContract?: number;
}

export interface JournalSettings {
  /** Exchange-local zone for trade dates, hours and weekdays. */
  timeZone: string;
  /** Per journal symbol. Missing entries fall back to B3_CONTRACT_DEFAULTS. */
  contracts: Record<string, ContractSettings>;
  /** Setup names offered in the journal (free text is always allowed too). */
  setups: string[];
  /** Mistake / behaviour tags offered in the journal. */
  tags: string[];
}

/**
 * Point values of the B3 index, dollar and bitcoin futures, in BRL per
 * point per contract, from the B3 contract specifications:
 * - WIN (mini Ibovespa): R$ 0.20 per index point; IND (full): R$ 1.00.
 * - WDO (mini dollar, US$ 10,000 quoted in R$ per US$ 1,000): R$ 10 per
 *   point; DOL (US$ 50,000): R$ 50.
 * - BIT (bitcoin, 0.01 BTC quoted in R$ per BTC): R$ 0.01 per point.
 * Used only when the journal settings name no multiplier for the symbol.
 * An operations report from Profit carries each trade's result, and
 * importing one checks these against it (checkReportedMultipliers): a
 * different value there is adopted and saved, so a changed spec shows up.
 */
export const B3_CONTRACT_DEFAULTS: Record<string, ContractSettings> = {
  WIN: { multiplier: 0.2 },
  IND: { multiplier: 1 },
  WDO: { multiplier: 10 },
  DOL: { multiplier: 50 },
  BIT: { multiplier: 0.01 },
};

export const DEFAULT_SETUPS = [
  "Rompimento",
  "Consolidação",
  "Pullback",
  "Reversão",
  "Tendência",
  "Abertura / gap",
  "Exaustão",
  "Notícia",
];

export const DEFAULT_TAGS = [
  "Seguiu o plano",
  "Entrada atrasada",
  "Saída antecipada",
  "Moveu o stop",
  "Sem stop",
  "Aumentou a mão",
  "Operação de vingança",
  "Overtrading",
  "Fora do horário",
  "FOMO",
];

export function defaultJournalSettings(): JournalSettings {
  return {
    timeZone: "America/Sao_Paulo",
    contracts: {},
    setups: [...DEFAULT_SETUPS],
    tags: [...DEFAULT_TAGS],
  };
}

/** What the trader wrote about one trade. Every field is optional. */
export interface TripNote {
  setup?: string;
  tags?: string[];
  notes?: string;
  /** Self-assessed execution quality, 1–5. */
  rating?: number;
  /** Planned risk in points (distance to the initial stop). Enables R multiples. */
  stopPoints?: number;
  updatedAt?: string;
}

export interface TripLeg {
  fillId: string;
  rawSymbol: string;
  side: "buy" | "sell";
  /** The part of the fill that belongs to this trade. */
  quantity: number;
  price: number;
  fee: number;
  executedAt: string;
  tsMs: number;
  role: "entry" | "exit";
}

export interface RoundTrip {
  id: string;
  symbol: string;
  /** Contract codes seen in this trade (WINZ25, …). */
  rawSymbols: string[];
  direction: "long" | "short";
  status: "closed" | "open";
  /** Exchange trade date of the entry (session calendar when the symbol is configured). */
  tradeDate: string;
  entryAt: string;
  exitAt: string | null;
  entryTs: number;
  exitTs: number | null;
  /** Contracts opened in total (scale-ins add up). */
  quantity: number;
  /** Largest position held at any moment. */
  maxPosition: number;
  avgEntry: number;
  avgExit: number | null;
  /** Per contract: (avgExit - avgEntry) × direction. */
  points: number | null;
  /** Points × contracts. */
  pointsTotal: number | null;
  multiplier: number;
  grossPnl: number | null;
  fees: number;
  netPnl: number | null;
  durationMin: number | null;
  /** Entry wall-clock hour and ISO weekday (1 = Monday) in the journal zone. */
  entryHour: number;
  weekday: number;
  legs: TripLeg[];
}

/** A trip as the journal shows it: with the trader's note and derived extras. */
export interface JournalTrip extends RoundTrip {
  note: TripNote | null;
  /** points / note.stopPoints, when a planned stop was recorded. */
  rMultiple: number | null;
  /** Max adverse / favorable excursion in points per contract, from the store's bars. */
  mae: number | null;
  mfe: number | null;
  /** The bar size MAE/MFE were measured on (1m, 5m, …); coarser bars give a looser bound. */
  excursionTf: string | null;
}

const CONTRACT_CODE = /^([A-Z]{3})[FGHJKMNQUVXZ]\d{2}$/;

/** True for a dated B3 futures contract (WINZ26, WDOF27): root, month letter, year. */
export function isContractCode(code: string): boolean {
  return CONTRACT_CODE.test(code);
}
const CONTINUOUS_CODE = /^([A-Z]{3})(?:FUT|\$N?|N)$/;

/**
 * The journal symbol for a statement symbol: an explicit map entry, else the
 * symbol itself when it is a store symbol, else the futures root of a B3
 * contract code (WINZ25, WDOF26, WIN$N, WINFUT → WIN/WDO), else unchanged.
 */
export function journalSymbol(
  raw: string,
  storeSymbols: Iterable<string>,
  map: Record<string, string> = {},
): string {
  const s = raw.toUpperCase().trim();
  const mapped = map[s] ?? map[raw];
  if (mapped !== undefined) return mapped;
  const known = new Set(storeSymbols);
  if (known.has(s)) return s;
  const m = CONTRACT_CODE.exec(s) ?? CONTINUOUS_CODE.exec(s);
  if (m?.[1] !== undefined) return m[1];
  return s;
}

/**
 * Give imported fills journal ids and symbols. The id hashes the fill's
 * content plus its occurrence number among identical fills of the same
 * import, so importing the same statement twice yields the same ids.
 */
export function toJournalFills(
  fills: TradeFill[],
  opts: { source: string; storeSymbols: Iterable<string>; map?: Record<string, string> },
): JournalFill[] {
  const seen = new Map<string, number>();
  const out: JournalFill[] = [];
  const storeSymbols = [...opts.storeSymbols];
  for (const f of fills) {
    if (f.executedAt === undefined) continue;
    const key = [f.symbol, f.side, f.quantity, f.price, f.printedAt ?? f.executedAt].join("|");
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const id = createHash("sha256").update(`${key}|${n}`).digest("hex").slice(0, 16);
    out.push({
      id,
      symbol: journalSymbol(f.symbol, storeSymbols, opts.map),
      rawSymbol: f.symbol,
      side: f.side,
      quantity: f.quantity,
      price: f.price,
      fee: f.fee ?? 0,
      executedAt: f.executedAt,
      source: opts.source,
      ...(f.orderId !== undefined ? { orderId: f.orderId } : {}),
    });
  }
  return out;
}

export function contractFor(settings: JournalSettings, symbol: string): Required<ContractSettings> {
  const own = settings.contracts[symbol] ?? {};
  const fallback = B3_CONTRACT_DEFAULTS[symbol] ?? {};
  return {
    multiplier: own.multiplier ?? fallback.multiplier ?? 1,
    feePerContract: own.feePerContract ?? fallback.feePerContract ?? 0,
  };
}

interface OpenTrip {
  id: string;
  symbol: string;
  dir: 1 | -1;
  pos: number;
  maxPos: number;
  legs: TripLeg[];
}

function localParts(tsMs: number, zone: string): { date: string; hour: number; weekday: number } {
  const dt = DateTime.fromMillis(tsMs, { zone });
  return { date: dt.toISODate() ?? "", hour: dt.hour, weekday: dt.weekday };
}

function finishTrip(
  t: OpenTrip,
  settings: JournalSettings,
  windows: SessionWindow[] | undefined,
): RoundTrip {
  const entries = t.legs.filter((l) => l.role === "entry");
  const exits = t.legs.filter((l) => l.role === "exit");
  const sumQty = (ls: TripLeg[]) => ls.reduce((a, l) => a + l.quantity, 0);
  const sumVal = (ls: TripLeg[]) => ls.reduce((a, l) => a + l.quantity * l.price, 0);
  const entryQty = sumQty(entries);
  const exitQty = sumQty(exits);
  const closed = t.pos === 0 && exitQty > 0;
  const first = entries[0] ?? t.legs[0];
  if (first === undefined) throw new Error(`trip ${t.id} has no legs`);
  const last = exits.at(-1);
  const { multiplier, feePerContract } = contractFor(settings, t.symbol);
  const avgEntry = sumVal(entries) / entryQty;
  const avgExit = exitQty > 0 ? sumVal(exits) / exitQty : null;
  const fees = t.legs.reduce((a, l) => a + l.fee, 0) + feePerContract * (entryQty + exitQty);
  const pointsTotal = closed ? t.dir * (sumVal(exits) - sumVal(entries)) : null;
  const grossPnl = pointsTotal === null ? null : pointsTotal * multiplier;
  const local = localParts(first.tsMs, settings.timeZone);
  const tradeDate =
    (windows !== undefined ? assignTradeDate(first.tsMs, windows) : null) ?? local.date;
  return {
    id: t.id,
    symbol: t.symbol,
    rawSymbols: [...new Set(t.legs.map((l) => l.rawSymbol))],
    direction: t.dir === 1 ? "long" : "short",
    status: closed ? "closed" : "open",
    tradeDate,
    entryAt: first.executedAt,
    exitAt: closed && last ? last.executedAt : null,
    entryTs: first.tsMs,
    exitTs: closed && last ? last.tsMs : null,
    quantity: entryQty,
    maxPosition: t.maxPos,
    avgEntry,
    avgExit,
    points: closed && avgExit !== null ? (avgExit - avgEntry) * t.dir : null,
    pointsTotal,
    multiplier,
    grossPnl,
    fees,
    netPnl: grossPnl === null ? null : grossPnl - fees,
    durationMin: closed && last ? (last.tsMs - first.tsMs) / 60_000 : null,
    entryHour: local.hour,
    weekday: local.weekday,
    legs: t.legs,
  };
}

/**
 * Group fills into round trips, flat to flat, per symbol. `windowsBySymbol`
 * (optional) assigns trade dates with the store's session calendars; without
 * it the entry's local date in the journal zone is used.
 */
export function buildRoundTrips(
  fills: JournalFill[],
  settings: JournalSettings,
  windowsBySymbol: Record<string, SessionWindow[]> = {},
): RoundTrip[] {
  const bySymbol = new Map<string, { f: JournalFill; ts: number; i: number }[]>();
  fills.forEach((f, i) => {
    const ts = Date.parse(f.executedAt);
    if (Number.isNaN(ts) || f.quantity <= 0) return;
    const list = bySymbol.get(f.symbol) ?? [];
    list.push({ f, ts, i });
    bySymbol.set(f.symbol, list);
  });

  const trips: RoundTrip[] = [];
  for (const [symbol, list] of bySymbol) {
    list.sort((a, b) => a.ts - b.ts || a.i - b.i);
    const windows = windowsBySymbol[symbol];
    let open: OpenTrip | null = null;
    for (const { f, ts } of list) {
      const dir: 1 | -1 = f.side === "buy" ? 1 : -1;
      const feePerUnit = f.fee / f.quantity;
      const legBase = {
        fillId: f.id,
        rawSymbol: f.rawSymbol,
        side: f.side,
        price: f.price,
        executedAt: f.executedAt,
        tsMs: ts,
      };
      let remaining = f.quantity;
      if (open !== null && open.dir !== dir) {
        const closing = Math.min(remaining, open.pos);
        open.legs.push({ ...legBase, quantity: closing, fee: feePerUnit * closing, role: "exit" });
        open.pos -= closing;
        remaining -= closing;
        if (open.pos === 0) {
          trips.push(finishTrip(open, settings, windows));
          open = null;
        }
      }
      if (remaining > 0) {
        if (open === null) {
          const flipped = remaining < f.quantity;
          open = {
            id: flipped ? `${f.id}-r` : f.id,
            symbol,
            dir,
            pos: 0,
            maxPos: 0,
            legs: [],
          };
        }
        open.legs.push({
          ...legBase,
          quantity: remaining,
          fee: feePerUnit * remaining,
          role: "entry",
        });
        open.pos += remaining;
        open.maxPos = Math.max(open.maxPos, open.pos);
      }
    }
    if (open !== null) trips.push(finishTrip(open, settings, windows));
  }
  return trips.sort((a, b) => a.entryTs - b.entryTs);
}

/** Attach notes and the R multiple. Excursions start empty (see enrichExcursions). */
export function withNotes(trips: RoundTrip[], notes: Record<string, TripNote>): JournalTrip[] {
  return trips.map((t) => {
    const note = notes[t.id] ?? null;
    const stop = note?.stopPoints;
    const rMultiple = t.points !== null && stop !== undefined && stop > 0 ? t.points / stop : null;
    return { ...t, note, rMultiple, mae: null, mfe: null, excursionTf: null };
  });
}

export interface JournalFilter {
  from?: string;
  to?: string;
  symbol?: string;
  setup?: string;
  direction?: "long" | "short";
  tag?: string;
}

export const NO_SETUP = "(sem setup)";

export function setupOf(t: JournalTrip): string {
  const s = t.note?.setup?.trim();
  return s === undefined || s === "" ? NO_SETUP : s;
}

export function filterTrips(trips: JournalTrip[], f: JournalFilter): JournalTrip[] {
  return trips.filter(
    (t) =>
      (f.from === undefined || t.tradeDate >= f.from) &&
      (f.to === undefined || t.tradeDate <= f.to) &&
      (f.symbol === undefined || t.symbol === f.symbol) &&
      (f.setup === undefined || setupOf(t) === f.setup) &&
      (f.direction === undefined || t.direction === f.direction) &&
      (f.tag === undefined || (t.note?.tags ?? []).includes(f.tag)),
  );
}

export interface WinRate {
  estimate: number;
  ci95: [number, number];
  n: number;
  lowSample: boolean;
}

export interface JournalSummary {
  /** Closed trades counted in the statistics. */
  trades: number;
  open: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: WinRate | null;
  net: number;
  grossProfit: number;
  grossLoss: number;
  fees: number;
  pointsTotal: number;
  avgWin: number | null;
  avgLoss: number | null;
  /** avgWin / |avgLoss|. */
  payoff: number | null;
  /** grossProfit / |grossLoss|. */
  profitFactor: number | null;
  /** Net result per trade. */
  expectancy: number | null;
  best: number | null;
  worst: number | null;
  /** Largest peak-to-trough fall of the cumulative net result. */
  maxDrawdown: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  avgDurationMin: number | null;
  /** Mean R multiple over trades with a recorded stop. */
  avgR: number | null;
  rTrades: number;
}

export interface EquityPoint {
  tripId: string;
  ts: number;
  tradeDate: string;
  net: number;
  equity: number;
}

export interface DayResult {
  date: string;
  net: number;
  trades: number;
}

export interface GroupSummary {
  key: string;
  summary: JournalSummary;
}

export type JournalGroupBy = "setup" | "symbol" | "direction" | "weekday" | "hour" | "tag";

export const WEEKDAYS_PT = [
  "",
  "Segunda",
  "Terça",
  "Quarta",
  "Quinta",
  "Sexta",
  "Sábado",
  "Domingo",
];

function closedSorted(trips: JournalTrip[]): JournalTrip[] {
  return trips
    .filter((t) => t.status === "closed" && t.netPnl !== null)
    .sort((a, b) => (a.exitTs ?? 0) - (b.exitTs ?? 0));
}

export function summarize(
  trips: JournalTrip[],
  minN: { warn: number } = { warn: 30 },
): JournalSummary {
  const closed = closedSorted(trips);
  const nets = closed.map((t) => t.netPnl ?? 0);
  const winsArr = nets.filter((x) => x > 0);
  const lossArr = nets.filter((x) => x < 0);
  const grossProfit = winsArr.reduce((a, b) => a + b, 0);
  const grossLoss = lossArr.reduce((a, b) => a + b, 0);
  const net = grossProfit + grossLoss;
  const n = closed.length;
  const w = wilson(winsArr.length, n);

  let peak = 0;
  let equity = 0;
  let maxDd = 0;
  let runW = 0;
  let runL = 0;
  let maxW = 0;
  let maxL = 0;
  for (const x of nets) {
    equity += x;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    if (x > 0) {
      runW += 1;
      runL = 0;
    } else if (x < 0) {
      runL += 1;
      runW = 0;
    } else {
      runW = 0;
      runL = 0;
    }
    maxW = Math.max(maxW, runW);
    maxL = Math.max(maxL, runL);
  }

  const avgWin = winsArr.length > 0 ? grossProfit / winsArr.length : null;
  const avgLoss = lossArr.length > 0 ? grossLoss / lossArr.length : null;
  const durations = closed.map((t) => t.durationMin ?? 0);
  const rs = closed.map((t) => t.rMultiple).filter((r): r is number => r !== null);

  return {
    trades: n,
    open: trips.filter((t) => t.status === "open").length,
    wins: winsArr.length,
    losses: lossArr.length,
    breakeven: n - winsArr.length - lossArr.length,
    winRate:
      w === null ? null : { estimate: w.estimate, ci95: [w.lo, w.hi], n, lowSample: n < minN.warn },
    net,
    grossProfit,
    grossLoss,
    fees: closed.reduce((a, t) => a + t.fees, 0),
    pointsTotal: closed.reduce((a, t) => a + (t.pointsTotal ?? 0), 0),
    avgWin,
    avgLoss,
    payoff: avgWin !== null && avgLoss !== null ? avgWin / Math.abs(avgLoss) : null,
    profitFactor: grossLoss < 0 ? grossProfit / Math.abs(grossLoss) : null,
    expectancy: n > 0 ? net / n : null,
    best: extent(nets)?.max ?? null,
    worst: extent(nets)?.min ?? null,
    maxDrawdown: maxDd,
    maxConsecutiveWins: maxW,
    maxConsecutiveLosses: maxL,
    avgDurationMin: n > 0 ? durations.reduce((a, b) => a + b, 0) / n : null,
    avgR: rs.length > 0 ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
    rTrades: rs.length,
  };
}

export function equityCurve(trips: JournalTrip[]): EquityPoint[] {
  let equity = 0;
  return closedSorted(trips).map((t) => {
    equity += t.netPnl ?? 0;
    return {
      tripId: t.id,
      ts: t.exitTs ?? t.entryTs,
      tradeDate: t.tradeDate,
      net: t.netPnl ?? 0,
      equity,
    };
  });
}

export function dailyResults(trips: JournalTrip[]): DayResult[] {
  const byDay = new Map<string, DayResult>();
  for (const t of closedSorted(trips)) {
    const d = byDay.get(t.tradeDate) ?? { date: t.tradeDate, net: 0, trades: 0 };
    d.net += t.netPnl ?? 0;
    d.trades += 1;
    byDay.set(t.tradeDate, d);
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function groupKeys(t: JournalTrip, by: JournalGroupBy): string[] {
  switch (by) {
    case "setup":
      return [setupOf(t)];
    case "symbol":
      return [t.symbol];
    case "direction":
      return [t.direction === "long" ? "Compra" : "Venda"];
    case "weekday":
      return [WEEKDAYS_PT[t.weekday] ?? String(t.weekday)];
    case "hour":
      return [`${String(t.entryHour).padStart(2, "0")}h`];
    case "tag": {
      const tags = t.note?.tags ?? [];
      return tags.length > 0 ? tags : ["(sem tags)"];
    }
  }
}

const WEEKDAY_ORDER = new Map(WEEKDAYS_PT.map((d, i) => [d, i]));

export function groupSummaries(
  trips: JournalTrip[],
  by: JournalGroupBy,
  minN: { warn: number } = { warn: 30 },
): GroupSummary[] {
  const groups = new Map<string, JournalTrip[]>();
  for (const t of trips) {
    for (const key of groupKeys(t, by)) {
      const list = groups.get(key) ?? [];
      list.push(t);
      groups.set(key, list);
    }
  }
  const out = [...groups.entries()].map(([key, list]) => ({ key, summary: summarize(list, minN) }));
  if (by === "weekday") {
    return out.sort((a, b) => (WEEKDAY_ORDER.get(a.key) ?? 9) - (WEEKDAY_ORDER.get(b.key) ?? 9));
  }
  if (by === "hour") return out.sort((a, b) => a.key.localeCompare(b.key));
  return out.sort((a, b) => b.summary.trades - a.summary.trades || a.key.localeCompare(b.key));
}
