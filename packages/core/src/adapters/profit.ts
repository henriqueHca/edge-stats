/*
  Profit (Nelogica) chart exports: "Exportar dados" on an intraday chart
  writes one file per contract, with no header, newest bar first:

    WINZ26;01/12/2026;18:24:00;175120,00;175215,00;175040,00;175060,00;1230525630,00;35142
    asset ; date      ; time   ; open    ; high    ; low     ; close   ; volume (R$)  ; contracts

  Times are Brasília wall clock and stamp the bar's open (the WIN session's
  last 1-minute bar is 18:24). Prices use a decimal comma, files are
  Windows-1252, and a header line, when one is present, is skipped.

  The adapter reads every export in its folder (default
  <dataDir>/imports/profit), keeps the files whose contract rolls up to the
  symbol (WINZ26, WINV26 and WIN$N all feed WIN), and builds one series:
  each trading day comes from the contract that traded the most contracts
  that day, so roll weeks follow the volume. Every bar keeps its contract,
  which the journal uses to draw a trade only over its own contract.
  Exports overlap (re-exporting a contract later repeats its history), so
  the store is rebuilt from the folder on every sync and, where two files
  hold the same bar, the file that reaches further wins: a bar exported
  while it was still forming gets its final values from the later file.

  adapterOptions:
    {
      "path": "imports/profit",   // folder of exports, relative to the data dir
      "root": "WIN"               // optional: contract root, default the symbol
    }
*/
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import { decodeStatement, normalizeHeader, parseNumber } from "../journal/csv";
import { journalSymbol } from "../journal/trips";
import type { BarRow } from "../store/store";
import type { Adapter, AdapterContext, FetchRequest } from "./types";

export const PROFIT_TZ = "America/Sao_Paulo";
export const PROFIT_IMPORT_DIR = join("imports", "profit");

const optionsSchema = z.object({
  path: z.string().default(PROFIT_IMPORT_DIR),
  root: z.string().optional(),
});

export interface ProfitBar {
  /** UTC epoch milliseconds of the bar's open. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Contracts (or shares) traded. */
  volume: number;
}

export interface ParsedProfitBars {
  /** The contract the file holds, as Profit names it (WINZ26, WIN$N, PETR4). */
  contract: string;
  /** The series it rolls up to (WIN for WINZ26). */
  root: string;
  /** Ascending by time, one bar per timestamp. */
  bars: ProfitBar[];
  /** Bar spacing in minutes: the most common gap between consecutive bars. */
  tfMinutes: number;
  /** Lines that were neither a bar nor the header, with the reason. */
  skipped: { line: number; reason: string }[];
}

const DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const TIME = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** The futures root of a contract code (WINZ26 → WIN, WIN$N → WIN), else the code. */
export function profitRoot(contract: string): string {
  return journalSymbol(contract, []);
}

/**
 * Parse one Profit chart export. Throws when the file is not one: no
 * bar lines, more than one contract, or a daily export (no time column).
 */
export function parseProfitBars(text: string, timeZone = PROFIT_TZ): ParsedProfitBars {
  const lines = text.split(/\r?\n/);
  const byTs = new Map<number, ProfitBar>();
  const skipped: ParsedProfitBars["skipped"] = [];
  let contract: string | null = null;
  let dailyRows = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? "";
    if (raw === "") continue;
    const parts = raw.split(";").map((p) => p.trim());
    const n = i + 1;
    const [sym, date, time, o, h, l, c, , qty] = parts;
    if (
      byTs.size === 0 &&
      skipped.length === 0 &&
      /^(ativo|asset|symbol)$/.test(normalizeHeader(sym ?? ""))
    ) {
      continue;
    }
    const d = DATE.exec(date ?? "");
    if (!sym || !d) {
      skipped.push({
        line: n,
        reason: "not a bar line (asset;dd/mm/yyyy;hh:mm:ss;open;high;low;close;…)",
      });
      continue;
    }
    const t = TIME.exec(time ?? "");
    if (!t) {
      dailyRows += 1;
      continue;
    }
    const symbol = sym.toUpperCase();
    if (contract === null) contract = symbol;
    else if (symbol !== contract) {
      throw new Error(
        `one Profit export holds one asset: found ${contract} and ${symbol} (line ${n})`,
      );
    }
    const open = parseNumber(o, ",");
    const high = parseNumber(h, ",");
    const low = parseNumber(l, ",");
    const close = parseNumber(c, ",");
    if (open === null || high === null || low === null || close === null) {
      skipped.push({ line: n, reason: "missing price" });
      continue;
    }
    const local = DateTime.fromObject(
      {
        year: Number(d[3]),
        month: Number(d[2]),
        day: Number(d[1]),
        hour: Number(t[1]),
        minute: Number(t[2]),
        second: Number(t[3] ?? 0),
      },
      { zone: timeZone },
    );
    if (!local.isValid) {
      skipped.push({ line: n, reason: `invalid date/time ${date} ${time}` });
      continue;
    }
    const ts = local.toMillis();
    byTs.set(ts, { ts, open, high, low, close, volume: parseNumber(qty, ",") ?? 0 });
  }
  if (contract === null) {
    if (dailyRows > 0) {
      throw new Error(
        "this export has no time column (daily bars); export the chart in 1 minute (intraday)",
      );
    }
    throw new Error(
      "not a Profit chart export: expected lines like WINZ26;01/12/2026;18:24:00;175120,00;…",
    );
  }
  const bars = [...byTs.values()].sort((a, b) => a.ts - b.ts);
  return { contract, root: profitRoot(contract), bars, tfMinutes: modalGapMinutes(bars), skipped };
}

/** Most common gap between consecutive bars of the same day, in minutes (1 when unknown). */
function modalGapMinutes(bars: ProfitBar[]): number {
  const counts = new Map<number, number>();
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1];
    const cur = bars[i];
    if (!prev || !cur) continue;
    const gap = Math.round((cur.ts - prev.ts) / 60_000);
    if (gap <= 0 || gap > 240) continue;
    counts.set(gap, (counts.get(gap) ?? 0) + 1);
  }
  let best = 1;
  let bestCount = 0;
  for (const [gap, count] of counts) {
    if (count > bestCount || (count === bestCount && gap < best)) {
      best = gap;
      bestCount = count;
    }
  }
  return best;
}

export function readProfitFile(file: string): ParsedProfitBars {
  return parseProfitBars(decodeStatement(readFileSync(file)));
}

export function profitImportDir(dataDir: string, path: string = PROFIT_IMPORT_DIR): string {
  return isAbsolute(path) ? path : resolve(dataDir, path);
}

/**
 * One series for a root from a set of exports: overlapping files resolved
 * in favour of the file that reaches further, then each trading day taken
 * from the contract with the most volume that day.
 */
export function continuousProfitSeries(
  files: ParsedProfitBars[],
  root: string,
  timeZone = PROFIT_TZ,
): { contract: string; bar: ProfitBar }[] {
  const mine = files
    .filter((f) => f.root === root)
    .sort((a, b) => (a.bars.at(-1)?.ts ?? 0) - (b.bars.at(-1)?.ts ?? 0));
  const perContract = new Map<string, Map<number, ProfitBar>>();
  for (const f of mine) {
    const series = perContract.get(f.contract) ?? new Map<number, ProfitBar>();
    for (const b of f.bars) series.set(b.ts, b);
    perContract.set(f.contract, series);
  }
  const dayOf = (ts: number): string =>
    DateTime.fromMillis(ts, { zone: timeZone }).toISODate() ?? "";
  // volume per (day, contract)
  const volume = new Map<string, Map<string, number>>();
  for (const [contract, series] of perContract) {
    for (const b of series.values()) {
      const day = dayOf(b.ts);
      const row = volume.get(day) ?? new Map<string, number>();
      row.set(contract, (row.get(contract) ?? 0) + b.volume);
      volume.set(day, row);
    }
  }
  const winner = new Map<string, string>();
  for (const [day, row] of volume) {
    let best: string | null = null;
    let bestVol = -1;
    for (const [contract, vol] of [...row].sort(([a], [b]) => a.localeCompare(b))) {
      if (vol > bestVol) {
        best = contract;
        bestVol = vol;
      }
    }
    if (best !== null) winner.set(day, best);
  }
  const out: { contract: string; bar: ProfitBar }[] = [];
  for (const [contract, series] of perContract) {
    for (const b of series.values()) {
      if (winner.get(dayOf(b.ts)) === contract) out.push({ contract, bar: b });
    }
  }
  return out.sort((a, b) => a.bar.ts - b.bar.ts);
}

function* exportFiles(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isFile() && /\.(csv|txt)$/i.test(name)) yield full;
  }
}

export const profitAdapter: Adapter = {
  id: "profit",
  title: "Profit (Nelogica) chart exports",
  doc: "Imports intraday bars exported from Profit charts (B3 futures and stocks: WIN, WDO, BIT, …), in 1 minute, 5 minutes or any other intraday size. Drop the exports in <dataDir>/imports/profit, or use `edgestats bars import`; contracts roll by daily volume into one series per root and bar size.",
  requiresEnv: [],
  rebuildOnSync: true,
  async *fetchBars(ctx: AdapterContext, req: FetchRequest): AsyncGenerator<BarRow[]> {
    const opts = optionsSchema.parse(ctx.symbol.adapterOptions);
    const root = (opts.root ?? ctx.symbol.symbol).toUpperCase();
    const dir = profitImportDir(ctx.dataDir, opts.path);
    const parsed: ParsedProfitBars[] = [];
    for (const file of exportFiles(dir)) {
      let p: ParsedProfitBars;
      try {
        p = readProfitFile(file);
      } catch (err) {
        ctx.log(`profit: skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (p.root !== root) continue;
      parsed.push(p);
    }
    // Each bar size is its own series (tf=1m, tf=5m, …): a 5-minute export
    // reaches further back, a 1-minute export is finer; the journal reads the
    // finest one that covers a trade.
    const sizes = [...new Set(parsed.map((p) => p.tfMinutes))].sort((a, b) => a - b);
    for (const minutes of sizes) {
      const tf = `${minutes}m`;
      const series = continuousProfitSeries(
        parsed.filter((p) => p.tfMinutes === minutes),
        root,
      );
      const batch: BarRow[] = [];
      for (const { contract, bar } of series) {
        if (req.sinceMs !== null && bar.ts <= req.sinceMs) continue;
        if (bar.ts > req.untilMs) continue;
        batch.push({ symbol: ctx.symbol.symbol, tf, ...bar, contract });
        if (batch.length >= 50_000) yield batch.splice(0, batch.length);
      }
      if (batch.length > 0) yield batch;
      ctx.log(`profit: ${root} ${tf}: ${series.length} bars`);
    }
  },
};

export interface SavedProfitExport {
  /** The file name as given. */
  name: string;
  contract: string;
  root: string;
  tfMinutes: number;
  bars: number;
  /** First and last bar, Brasília dates (yyyy-mm-dd). */
  from: string | null;
  to: string | null;
  /** False when the same content was imported before. */
  added: boolean;
  /** Where the export now lives, inside the data dir. */
  savedAs: string;
}

/**
 * Validate a Profit export and keep a copy in the import folder, named by
 * contract, timeframe, range and content hash (so importing the same file
 * twice keeps one copy). Throws, saving nothing, when it is not an export.
 */
export function saveProfitExport(
  dataDir: string,
  name: string,
  bytes: Uint8Array,
): SavedProfitExport {
  const parsed = parseProfitBars(decodeStatement(bytes));
  const first = parsed.bars[0];
  const last = parsed.bars.at(-1);
  const day = (ts: number | undefined): string | null =>
    ts === undefined ? null : DateTime.fromMillis(ts, { zone: PROFIT_TZ }).toISODate();
  const from = day(first?.ts);
  const to = day(last?.ts);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const safe = parsed.contract.replace(/[^\w$]/g, "_").replace(/\$/g, "-");
  const fileName = `${safe}_${parsed.tfMinutes}min_${from ?? "x"}_${to ?? "x"}_${hash}.csv`;
  const dir = profitImportDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, fileName);
  const added = !existsSync(target);
  if (added) {
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  return {
    name,
    contract: parsed.contract,
    root: parsed.root,
    tfMinutes: parsed.tfMinutes,
    bars: parsed.bars.length,
    from,
    to,
    added,
    savedAs: join(PROFIT_IMPORT_DIR, fileName),
  };
}

/** True for B3 futures codes (WINZ26, WDOF27, WIN$N, WINFUT); stocks and FIIs are not. */
export function isFuturesCode(contract: string): boolean {
  return profitRoot(contract) !== contract.toUpperCase();
}
