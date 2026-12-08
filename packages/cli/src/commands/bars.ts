/*
  `edgestats bars import <files...>`: bring in intraday bars exported from
  Profit charts. Each export is checked and copied into the profit import
  folder (<dataDir>/imports/profit, or the symbol's adapterOptions.path);
  every contract root it holds (WIN for WINZ26) becomes a configured B3
  symbol on the `profit` adapter if it is not one yet; those symbols
  re-sync from the folder. The dashboard's upload calls the same function.
  Afterwards the journal can draw your trades over their bars and measure
  how far price went against and for you. Exports of any intraday size work
  (1 and 5 minutes side by side); each size is its own series. MAE/MFE are
  measured on the finest size covering a trade; the chart shows the size
  you pick.
*/
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { basename } from "node:path";
import pc from "picocolors";
import {
  PROFIT_TZ,
  buildJournalView,
  isFuturesCode,
  parseConfig,
  profitImportDir,
  saveProfitExport,
  SyncFailedError,
  syncSymbols,
  type SavedProfitExport,
  type SyncSummary,
  type SymbolConfig,
} from "@luxalgo/edge-stats";
import type { CliContext } from "../context";
import { fail } from "../render";

export interface BarFile {
  name: string;
  bytes: Uint8Array;
}

export interface BarSymbolResult {
  symbol: string;
  /** True when this import added the symbol to edge-stats.config.json. */
  configured: boolean;
  /** Set when the symbol exists on another adapter, so the exports are kept but not used. */
  conflict: string | null;
  /** Set when syncing the symbol failed (its stored bars are kept); `syncCause` is the error, for the server to vet. */
  syncError?: string;
  syncCause?: unknown;
  /** Bars in the store per bar size, finest first. */
  timeframes: { tf: string; bars: number; from: string | null; to: string | null }[];
}

export interface BarCoverage {
  symbol: string;
  /** Closed journal trades on this symbol. */
  trades: number;
  /** Of those, trades the bars cover (their excursions could be measured). */
  withBars: number;
  /** Trading days with trades the bars do not cover. */
  missingDays: string[];
}

export interface BarsImportResult {
  files: SavedProfitExport[];
  /** Files refused: the reason, and the original error for the server to vet. */
  errors: { name: string; error: string; cause?: unknown }[];
  symbols: BarSymbolResult[];
  coverage: BarCoverage[];
}

/**
 * A new B3 symbol for an imported root. Its tf is the finest bar size
 * imported (queries and session features read the symbol at this size).
 * The opening-range windows and initial balance are the engine's defaults
 * (the same as configSchema's): 5 to 60 minutes, and the first hour.
 */
function symbolEntry(root: string, contract: string, tfMinutes: number): SymbolConfig {
  return {
    symbol: root,
    adapter: "profit",
    assetClass: isFuturesCode(contract) ? "future" : "equity",
    exchange: "B3",
    tf: `${tfMinutes}m`,
    orWindows: [5, 10, 15, 30, 60],
    ibWindow: 60,
    adapterOptions: {},
  };
}

/**
 * Add symbols to the config file on disk and set new tfs on existing ones,
 * keeping everything else as it is.
 */
function updateConfig(ctx: CliContext, add: SymbolConfig[], tfs: Map<string, string>): void {
  const raw = JSON.parse(readFileSync(ctx.configPath, "utf8")) as {
    symbols?: { symbol?: unknown; tf?: unknown }[];
  };
  raw.symbols = [
    ...(raw.symbols ?? []).map((s) =>
      typeof s.symbol === "string" && tfs.has(s.symbol) ? { ...s, tf: tfs.get(s.symbol) } : s,
    ),
    ...add,
  ];
  const tmp = `${ctx.configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(tmp, ctx.configPath);
  ctx.config = parseConfig(raw, ctx.configPath).config;
}

function minutesOf(tf: string): number {
  const m = /^(\d+)m$/.exec(tf);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

/*
  One import at a time: an upload while another is syncing would interleave
  their rebuilds of the same symbol. Imports queue behind each other.
*/
let importQueue: Promise<unknown> = Promise.resolve();

/**
 * Empty a symbol on purpose: drop all its stored bars (every size and
 * contract series). Its export files and config entry stay; with the
 * exports gone too, the next sync leaves it empty instead of refusing.
 */
export async function runBarsDrop(ctx: CliContext, symbol: string): Promise<void> {
  const name = symbol.toUpperCase();
  if (!ctx.config.symbols.some((s) => s.symbol === name)) {
    fail(`'${name}' is not a configured symbol`);
  }
  const before = ctx.store.barTimeframes(name);
  await ctx.store.dropSymbolBars(name);
  for (const tf of before) {
    const sym = ctx.config.symbols.find((s) => s.symbol === name);
    if (sym) await ctx.store.clearWatermark(name, tf, sym.adapter);
  }
  console.log(
    `${pc.bold("bars drop")}  ${name}: stored bars removed${before.length > 0 ? ` (${before.join(", ")})` : " (it had none)"}`,
  );
}

export function importBarFiles(
  ctx: CliContext,
  files: BarFile[],
  log: (msg: string) => void = () => {},
): Promise<BarsImportResult> {
  const run = importQueue.then(() => importBarFilesNow(ctx, files, log));
  importQueue = run.catch(() => undefined);
  return run;
}

async function importBarFilesNow(
  ctx: CliContext,
  files: BarFile[],
  log: (msg: string) => void,
): Promise<BarsImportResult> {
  const saved: SavedProfitExport[] = [];
  const errors: BarsImportResult["errors"] = [];
  // A symbol configured with its own export folder gets its exports there.
  const dirFor = (root: string): string => {
    const own = ctx.config.symbols.find((s) => s.symbol === root && s.adapter === "profit");
    const path = own?.adapterOptions.path;
    return profitImportDir(ctx.dataDir, typeof path === "string" ? path : undefined);
  };
  for (const f of files) {
    // Parsing a large export takes a moment: let the server answer between files.
    await new Promise((r) => setImmediate(r));
    try {
      saved.push(saveProfitExport(ctx.dataDir, f.name, f.bytes, dirFor));
    } catch (err) {
      errors.push({
        name: f.name,
        error: err instanceof Error ? err.message : String(err),
        cause: err,
      });
    }
  }

  // Per root: the finest bar size among the files.
  const roots = new Map<string, SavedProfitExport>();
  for (const s of saved) {
    const prev = roots.get(s.root);
    if (!prev || s.tfMinutes < prev.tfMinutes) roots.set(s.root, s);
  }
  const added: SymbolConfig[] = [];
  const finer = new Map<string, string>();
  const conflicts = new Map<string, string>();
  const toSync: string[] = [];
  for (const [root, sample] of roots) {
    const existing = ctx.config.symbols.find((s) => s.symbol === root);
    if (!existing) {
      added.push(symbolEntry(root, sample.contract, sample.tfMinutes));
      toSync.push(root);
    } else if (existing.adapter !== "profit") {
      conflicts.set(
        root,
        `${root} is already configured on the '${existing.adapter}' adapter; the export was kept in imports/profit but not used`,
      );
    } else {
      // A finer size than the symbol's tf: the symbol moves to it.
      if (sample.tfMinutes < minutesOf(existing.tf)) finer.set(root, `${sample.tfMinutes}m`);
      toSync.push(root);
    }
  }
  if (added.length > 0 || finer.size > 0) updateConfig(ctx, added, finer);

  const symbols: BarSymbolResult[] = [];
  if (toSync.length > 0) {
    let summary: SyncSummary;
    try {
      summary = await syncSymbols(ctx.store, ctx.config, { symbols: toSync, log });
    } catch (err) {
      if (!(err instanceof SyncFailedError)) throw err;
      // The other symbols synced; the failed ones are reported with them.
      summary = err.summary;
      for (const f of err.failures) {
        symbols.push({
          symbol: f.symbol,
          configured: added.some((a) => a.symbol === f.symbol),
          conflict: null,
          syncError: f.error instanceof Error ? f.error.message : String(f.error),
          syncCause: f.error,
          timeframes: [],
        });
      }
    }
    for (const s of summary.symbols) {
      const rows = await ctx.store.all(
        `SELECT tf, count(*) AS n, min(ts) AS lo, max(ts) AS hi FROM bars
         WHERE symbol = '${s.symbol.replaceAll("'", "''")}' GROUP BY tf`,
      );
      const day = (v: unknown): string | null =>
        typeof v === "number" || typeof v === "bigint"
          ? new Date(Number(v)).toLocaleDateString("sv-SE", { timeZone: PROFIT_TZ })
          : null;
      const order = ctx.store.barTimeframes(s.symbol);
      symbols.push({
        symbol: s.symbol,
        configured: added.some((a) => a.symbol === s.symbol),
        conflict: null,
        timeframes: rows
          .map((r) => ({
            tf: String(r.tf),
            bars: Number(r.n),
            from: day(r.lo),
            to: day(r.hi),
          }))
          .sort((a, b) => order.indexOf(a.tf) - order.indexOf(b.tf)),
      });
    }
  }
  for (const [symbol, conflict] of conflicts) {
    symbols.push({ symbol, configured: false, conflict, timeframes: [] });
  }

  const coverage: BarCoverage[] = [];
  const view = await buildJournalView(ctx.dataDir, ctx.config, ctx.store);
  for (const symbol of toSync) {
    const closed = view.trips.filter((t) => t.symbol === symbol && t.status === "closed");
    if (closed.length === 0) continue;
    const missing = closed.filter((t) => t.mae === null);
    coverage.push({
      symbol,
      trades: closed.length,
      withBars: closed.length - missing.length,
      missingDays: [...new Set(missing.map((t) => t.tradeDate))].sort(),
    });
  }
  return { files: saved, errors, symbols, coverage };
}

export async function runBarsImport(ctx: CliContext, paths: string[]): Promise<void> {
  const files = paths.map((p) => ({ name: basename(p), bytes: readFileSync(p) }));
  const result = await importBarFiles(ctx, files, (msg) => console.log(pc.dim(msg)));
  for (const f of result.files) {
    console.log(
      `${pc.bold(f.contract)}  ${f.bars} bars of ${f.tfMinutes} min · ${f.from} → ${f.to}${f.added ? "" : pc.dim(" (already imported)")}${f.superseded > 0 ? pc.dim(` · replaces ${f.superseded} earlier export(s)`) : ""}`,
    );
    for (const w of f.warnings) console.log(pc.yellow(`  ${w}`));
  }
  for (const e of result.errors) console.log(pc.red(`${e.name}: ${e.error}`));
  for (const s of result.symbols) {
    if (s.conflict) {
      console.log(pc.yellow(s.conflict));
      continue;
    }
    if (s.syncError !== undefined) {
      console.log(pc.red(`${s.symbol}: ${s.syncError}`));
      continue;
    }
    console.log(
      `${pc.bold(s.symbol)}${s.configured ? pc.dim(" (added to edge-stats.config.json)") : ""}`,
    );
    for (const t of s.timeframes) {
      console.log(`  ${t.tf.padEnd(4)} ${t.bars} bars in the store · ${t.from} → ${t.to}`);
    }
  }
  for (const c of result.coverage) {
    const line = `  journal: ${c.withBars} of ${c.trades} ${c.symbol} trades have bars`;
    console.log(c.missingDays.length > 0 ? `${line} · missing ${c.missingDays.join(", ")}` : line);
  }
  if (result.files.length === 0) fail("no bars imported");
}
