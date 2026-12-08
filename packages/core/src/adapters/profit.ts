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
  Each dated contract (WINZ26) is also stored whole as its own series
  (WIN~WINZ26), so a trade in the contract that lost a roll-week day still
  has its bars. Exports overlap (re-exporting a contract later repeats its
  history), so the store is rebuilt from the folder on every sync and,
  where two files hold the same bar, the file that reaches further wins: a
  bar exported while it was still forming gets its final values from the
  later file. Importing an export drops the earlier ones of the same
  contract and bar size whose dates it covers, so the folder stays small.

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
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import { SYMBOL_NAME } from "../config";
import { decodeStatement, normalizeHeader, parseNumber } from "../journal/csv";
import { isContractCode, journalSymbol } from "../journal/trips";
import { contractSeriesName, type BarRow } from "../store/store";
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
  /** The bar's trading date, Brasília (yyyy-mm-dd); computed from ts when absent. */
  day?: string;
}

export interface ParsedProfitBars {
  /** The contract the file holds, as Profit names it (WINZ26, WIN$N, PETR4). */
  contract: string;
  /** The series it rolls up to (WIN for WINZ26). */
  root: string;
  /** Ascending by time, one bar per timestamp. */
  bars: ProfitBar[];
  /** Bar size in minutes: the smallest gap between bars that recurs (see barMinutes). */
  tfMinutes: number;
  /** Lines that were neither a bar nor the header, with the reason. */
  skipped: { line: number; reason: string }[];
  /** Things read but not as expected (volume missing), for the import report. */
  warnings: string[];
}

const DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const TIME = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
/**
 * What Profit names an asset: letters and digits (WINZ26, PETR4, BOVA11,
 * WINFUT), optionally a continuous marker ($, $N). Anything else is not an
 * export, and is refused before it can name a symbol or a folder.
 */
const ASSET_CODE = /^[A-Z0-9]{1,16}(?:\$[A-Z]?)?$/;

/** The futures root of a contract code (WINZ26 → WIN, WIN$N → WIN), else the code. */
export function profitRoot(contract: string): string {
  return journalSymbol(contract, []);
}

/*
  Local wall clock → UTC, cached per date and hour: the zone's offset can
  only change on the hour, and a full export is tens of thousands of lines
  (a Luxon DateTime per line made parsing the slowest step of an import).
*/
const hourStarts = new Map<string, number>();
function localMillis(
  zone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (minute > 59 || second > 59) return null;
  const key = `${zone}|${year}|${month}|${day}|${hour}`;
  let base = hourStarts.get(key);
  if (base === undefined) {
    const dt = DateTime.fromObject({ year, month, day, hour }, { zone });
    base = dt.isValid ? dt.toMillis() : Number.NaN;
    if (hourStarts.size > 200_000) hourStarts.clear();
    hourStarts.set(key, base);
  }
  return Number.isNaN(base) ? null : base + minute * 60_000 + second * 1000;
}

/**
 * Parse one Profit chart export. Throws when the file is not one: no
 * bar lines, more than one contract, an asset code Profit would not
 * write, or a daily export (no time column).
 */
export function parseProfitBars(text: string, timeZone = PROFIT_TZ): ParsedProfitBars {
  const lines = text.split(/\r?\n/);
  const byTs = new Map<number, ProfitBar>();
  const skipped: ParsedProfitBars["skipped"] = [];
  let contract: string | null = null;
  let dailyRows = 0;
  let noVolume = 0;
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
    if (contract === null) {
      if (!ASSET_CODE.test(symbol) || !SYMBOL_NAME.test(profitRoot(symbol))) {
        throw new Error(
          `'${sym.slice(0, 40)}' is not an asset code Profit exports (letters and digits, like WINZ26, WIN$N or PETR4) (line ${n})`,
        );
      }
      contract = symbol;
    } else if (symbol !== contract) {
      throw new Error(
        `one Profit export holds one asset: found ${contract} and ${symbol.slice(0, 40)} (line ${n})`,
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
    const year = Number(d[3]);
    const month = Number(d[2]);
    const dayOfMonth = Number(d[1]);
    const ts = localMillis(
      timeZone,
      year,
      month,
      dayOfMonth,
      Number(t[1]),
      Number(t[2]),
      Number(t[3] ?? 0),
    );
    if (ts === null || month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31) {
      skipped.push({ line: n, reason: `invalid date/time ${date} ${time}` });
      continue;
    }
    const volume = parseNumber(qty, ",");
    if (volume === null) noVolume += 1;
    byTs.set(ts, {
      ts,
      open,
      high,
      low,
      close,
      volume: volume ?? 0,
      day: `${d[3]}-${d[2]}-${d[1]}`,
    });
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
  const tfMinutes = barMinutes(bars);
  if (tfMinutes === null) {
    throw new Error(
      `this export has ${bars.length} bar(s) and no two within 4 hours, so its bar size cannot be read: export a longer stretch of the intraday chart`,
    );
  }
  const warnings: string[] = [];
  if (noVolume > 0) {
    warnings.push(
      `${noVolume} bar(s) have no contracts column (the 9th); their volume reads as 0, which matters when two contracts compete for a roll day`,
    );
  }
  return {
    contract,
    root: profitRoot(contract),
    bars,
    tfMinutes,
    skipped,
    warnings,
  };
}

/**
 * The bar size of an export, in minutes: the smallest gap between
 * consecutive bars that recurs. Not the most common gap: in a thin
 * contract (a second-month future, BIT) most 1-minute bars are missing,
 * and 2-minute gaps can outnumber 1-minute ones; but a 5-minute export
 * never has a 1-minute gap. Gaps over 4 hours (overnight, weekends) are
 * ignored. "Recurs" means at least 2% of the gaps and at least twice, so
 * a stray bar off the grid does not shrink the size of a coarse export;
 * an export with fewer than 20 gaps is too short to tell a stray, and its
 * smallest gap counts. Null when there is no gap at all (a single bar, or
 * one bar per session): the size cannot be read.
 */
function barMinutes(bars: ProfitBar[]): number | null {
  const counts = new Map<number, number>();
  let total = 0;
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1];
    const cur = bars[i];
    if (!prev || !cur) continue;
    const gap = Math.round((cur.ts - prev.ts) / 60_000);
    if (gap <= 0 || gap > 240) continue;
    counts.set(gap, (counts.get(gap) ?? 0) + 1);
    total += 1;
  }
  if (total === 0) return null;
  const floor = total < 20 ? 1 : Math.max(2, Math.ceil(total * 0.02));
  const recurring = [...counts].filter(([, n]) => n >= floor).map(([gap]) => gap);
  return recurring.length > 0 ? Math.min(...recurring) : Math.min(...counts.keys());
}

export function readProfitFile(file: string): ParsedProfitBars {
  return parseProfitBars(decodeStatement(readFileSync(file)));
}

/*
  Parsed exports, kept while their file is unchanged: `edgestats serve`
  re-syncs on every upload, and re-reading a folder of untouched exports
  was most of the cost. Keyed by path, checked by size and mtime. A parsed
  bar costs about 150 to 200 bytes, so the cache holds at most
  PARSED_MAX_BARS bars (about 200 MB), dropping the least recently read
  file first, and forgets a file once it leaves its folder.
  A sync reads the whole folder in the same order every time. With plain
  least-recently-used eviction, a folder over the limit would evict, file
  by file, the very files the same pass reads next, and no file would ever
  be found cached. So the files a pass has read are kept for that pass:
  when the cache is full of them, the next files are read but not kept,
  and the files that fit stay cached from one sync to the next.
*/
const PARSED_MAX_BARS = 1_000_000;
const parsedFiles = new Map<string, { size: number; mtimeMs: number; parsed: ParsedProfitBars }>();
let parsedBars = 0;

function rememberParsed(
  file: string,
  size: number,
  mtimeMs: number,
  parsed: ParsedProfitBars,
  /** Files the current pass read: never evicted for this one. */
  keep: ReadonlySet<string> = new Set(),
) {
  forgetParsed(file);
  for (const [key, entry] of parsedFiles) {
    if (parsedBars + parsed.bars.length <= PARSED_MAX_BARS) break;
    if (keep.has(key)) continue;
    parsedFiles.delete(key);
    parsedBars -= entry.parsed.bars.length;
  }
  // Still no room (the pass's own files fill it): read, not kept.
  if (parsedBars + parsed.bars.length > PARSED_MAX_BARS && parsedFiles.size > 0) return;
  parsedFiles.set(file, { size, mtimeMs, parsed });
  parsedBars += parsed.bars.length;
}

function forgetParsed(file: string): void {
  const entry = parsedFiles.get(file);
  if (entry === undefined) return;
  parsedFiles.delete(file);
  parsedBars -= entry.parsed.bars.length;
}

function readProfitFileCached(file: string, keep?: ReadonlySet<string>): ParsedProfitBars {
  const st = statSync(file);
  const hit = parsedFiles.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    // Most recently used goes last (the Map keeps insertion order).
    parsedFiles.delete(file);
    parsedFiles.set(file, hit);
    return hit.parsed;
  }
  const parsed = readProfitFile(file);
  rememberParsed(file, st.size, st.mtimeMs, parsed, keep);
  return parsed;
}

export function profitImportDir(dataDir: string, path: string = PROFIT_IMPORT_DIR): string {
  return isAbsolute(path) ? path : resolve(dataDir, path);
}

/** Brasília trading date of a bar, cached per UTC hour. */
const hourDays = new Map<string, string>();
function dayOf(bar: ProfitBar, timeZone: string): string {
  if (bar.day !== undefined && timeZone === PROFIT_TZ) return bar.day;
  const key = `${timeZone}|${Math.floor(bar.ts / 3_600_000)}`;
  let day = hourDays.get(key);
  if (day === undefined) {
    day = DateTime.fromMillis(bar.ts, { zone: timeZone }).toISODate() ?? "";
    if (hourDays.size > 200_000) hourDays.clear();
    hourDays.set(key, day);
  }
  return day;
}

/**
 * Every contract of a root as its own series, overlapping exports resolved
 * in favour of the file that reaches further.
 */
export function profitContractSeries(
  files: ParsedProfitBars[],
  root: string,
): Map<string, Map<number, ProfitBar>> {
  const mine = files
    .filter((f) => f.root === root)
    .sort((a, b) => (a.bars.at(-1)?.ts ?? 0) - (b.bars.at(-1)?.ts ?? 0));
  const perContract = new Map<string, Map<number, ProfitBar>>();
  for (const f of mine) {
    const series = perContract.get(f.contract) ?? new Map<number, ProfitBar>();
    for (const b of f.bars) series.set(b.ts, b);
    perContract.set(f.contract, series);
  }
  return perContract;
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
  return rollByVolume(profitContractSeries(files, root), timeZone);
}

function rollByVolume(
  perContract: Map<string, Map<number, ProfitBar>>,
  timeZone: string,
): { contract: string; bar: ProfitBar }[] {
  // volume per (day, contract)
  const volume = new Map<string, Map<string, number>>();
  for (const [contract, series] of perContract) {
    for (const b of series.values()) {
      const day = dayOf(b, timeZone);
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
      if (winner.get(dayOf(b, timeZone)) === contract) out.push({ contract, bar: b });
    }
  }
  return out.sort((a, b) => a.bar.ts - b.bar.ts);
}

/** Saved exports are named CONTRACT_<n>min_<from>_<to>_<hash>.csv ($ written as -). */
const SAVED_NAME =
  /^([A-Z0-9]+(?:-[A-Z]?)?)_(\d+)min_(\d{4}-\d{2}-\d{2}|x)_(\d{4}-\d{2}-\d{2}|x)_([0-9a-f]{12})\.csv$/;

function savedNameParts(
  name: string,
): { contract: string; tfMinutes: number; from: string; to: string; hash: string } | null {
  const m = SAVED_NAME.exec(name);
  if (!m) return null;
  return {
    contract: (m[1] ?? "").replace("-", "$"),
    tfMinutes: Number(m[2]),
    from: m[3] ?? "x",
    to: m[4] ?? "x",
    hash: m[5] ?? "",
  };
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
  doc: "Imports intraday bars exported from Profit charts (B3 futures and stocks: WIN, WDO, BIT, …), in 1 minute, 5 minutes or any other intraday size. Drop the exports in <dataDir>/imports/profit, or use `edgestats bars import`; contracts roll by daily volume into one series per root and bar size, and each dated contract is also kept whole.",
  requiresEnv: [],
  rebuildOnSync: true,
  async *fetchBars(ctx: AdapterContext, req: FetchRequest): AsyncGenerator<BarRow[]> {
    const opts = optionsSchema.parse(ctx.symbol.adapterOptions);
    const root = (opts.root ?? ctx.symbol.symbol).toUpperCase();
    const dir = profitImportDir(ctx.dataDir, opts.path);
    const parsed: ParsedProfitBars[] = [];
    const listed = new Set<string>();
    for (const file of exportFiles(dir)) {
      listed.add(file);
      // A file this import saved names its contract: other roots are not read.
      const named = savedNameParts(basename(file));
      if (named && profitRoot(named.contract) !== root) continue;
      // Parsing a large export takes a moment: let the server answer between files.
      await new Promise((r) => setImmediate(r));
      let p: ParsedProfitBars;
      try {
        p = readProfitFileCached(file, listed);
      } catch (err) {
        ctx.log(`profit: skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (p.root !== root) continue;
      parsed.push(p);
    }
    // Files gone from this folder (pruned, moved) leave the cache.
    for (const key of parsedFiles.keys()) {
      if (dirname(key) === dir && !listed.has(key)) forgetParsed(key);
    }
    // Each bar size is its own series (tf=1m, tf=5m, …): a 5-minute export
    // reaches further back, a 1-minute export is finer. MAE/MFE are measured
    // on the finest size covering a trade; the chart shows the size chosen.
    const sizes = [...new Set(parsed.map((p) => p.tfMinutes))].sort((a, b) => a - b);
    const inRange = (bar: ProfitBar): boolean =>
      (req.sinceMs === null || bar.ts > req.sinceMs) && bar.ts <= req.untilMs;
    const row = (symbol: string, tf: string, contract: string, bar: ProfitBar): BarRow => ({
      symbol,
      tf,
      ts: bar.ts,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      contract,
    });
    for (const minutes of sizes) {
      const tf = `${minutes}m`;
      const perContract = profitContractSeries(
        parsed.filter((p) => p.tfMinutes === minutes),
        root,
      );
      const series = rollByVolume(perContract, PROFIT_TZ);
      const batch: BarRow[] = [];
      for (const { contract, bar } of series) {
        if (!inRange(bar)) continue;
        batch.push(row(ctx.symbol.symbol, tf, contract, bar));
        if (batch.length >= 50_000) yield batch.splice(0, batch.length);
      }
      // Each dated contract whole, for trades in the contract the roll skipped.
      for (const [contract, bars] of perContract) {
        if (!isContractCode(contract)) continue;
        const name = contractSeriesName(ctx.symbol.symbol, contract);
        for (const bar of bars.values()) {
          if (!inRange(bar)) continue;
          batch.push(row(name, tf, contract, bar));
          if (batch.length >= 50_000) yield batch.splice(0, batch.length);
        }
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
  /** Exports of the same contract and bar size this one contains bar for bar and extends, now removed. */
  superseded: number;
  /** Things read but not as expected, for the import report. */
  warnings: string[];
}

/**
 * Validate a Profit export and keep a copy in the import folder, named by
 * contract, timeframe, range and content hash (so importing the same file
 * twice keeps one copy). A saved export of the same contract and bar size
 * is removed only when this one holds every one of its bars and more (the
 * same history, exported later): order of import does not matter, and an
 * older or shorter export never removes a fuller one. Overlapping exports
 * that neither contains are both kept; the sync takes each bar from the
 * file that reaches further. Throws, saving nothing, when it is not an export.
 * `dirFor` picks the folder per root (a symbol configured with its own
 * adapterOptions.path); default <dataDir>/imports/profit.
 */
export function saveProfitExport(
  dataDir: string,
  name: string,
  bytes: Uint8Array,
  dirFor: (root: string) => string = () => profitImportDir(dataDir),
): SavedProfitExport {
  const parsed = parseProfitBars(decodeStatement(bytes));
  const first = parsed.bars[0];
  const last = parsed.bars.at(-1);
  const from = first ? dayOf(first, PROFIT_TZ) : null;
  const to = last ? dayOf(last, PROFIT_TZ) : null;
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const safe = parsed.contract.replace(/\$/g, "-");
  const fileName = `${safe}_${parsed.tfMinutes}min_${from ?? "x"}_${to ?? "x"}_${hash}.csv`;
  const dir = dirFor(parsed.root);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, fileName);
  const added = !existsSync(target);
  if (added) {
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  // The sync that follows reads this file: hand it the parse already done.
  const st = statSync(target);
  rememberParsed(target, st.size, st.mtimeMs, parsed);
  let superseded = 0;
  if (from !== null && to !== null) {
    const mine = new Set(parsed.bars.map((b) => b.ts));
    for (const other of readdirSync(dir)) {
      const o = savedNameParts(other);
      if (
        o === null ||
        other === fileName ||
        o.contract !== parsed.contract ||
        o.tfMinutes !== parsed.tfMinutes ||
        o.from === "x" ||
        o.to === "x" ||
        o.from < from ||
        o.to > to
      ) {
        continue;
      }
      const path = join(dir, other);
      let theirs: ParsedProfitBars;
      try {
        theirs = readProfitFileCached(path);
      } catch {
        continue; // unreadable: not ours to judge, leave it
      }
      const contained =
        theirs.bars.length < parsed.bars.length && theirs.bars.every((b) => mine.has(b.ts));
      if (contained) {
        rmSync(path, { force: true });
        forgetParsed(path);
        superseded += 1;
      }
    }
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
    savedAs: inside(dataDir, target),
    superseded,
    warnings: parsed.warnings,
  };
}

/** A path relative to the data dir when it lies inside it, else absolute. */
function inside(dataDir: string, target: string): string {
  const rel = relative(resolve(dataDir), target);
  return rel.startsWith("..") || isAbsolute(rel) ? target : rel;
}

/** True for B3 futures codes (WINZ26, WDOF27, WIN$N, WINFUT); stocks and FIIs are not. */
export function isFuturesCode(contract: string): boolean {
  return profitRoot(contract) !== contract.toUpperCase();
}
