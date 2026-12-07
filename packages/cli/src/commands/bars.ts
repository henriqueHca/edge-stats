/*
  `edgestats bars import <files...>`: bring in intraday bars exported from
  Profit charts. Each export is checked and copied into
  <dataDir>/imports/profit; every contract root it holds (WIN for WINZ26)
  becomes a configured B3 symbol on the `profit` adapter if it is not one
  yet; those symbols re-sync from the folder. The dashboard's upload calls
  the same function. Afterwards the journal can draw your trades over
  their bars and measure how far price went against and for you. Exports
  of any intraday size work (1 and 5 minutes side by side); each size is
  its own series and the journal reads the finest one covering a trade.
*/
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { basename } from "node:path";
import pc from "picocolors";
import {
  buildJournalView,
  isFuturesCode,
  parseConfig,
  saveProfitExport,
  syncSymbols,
  type SavedProfitExport,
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
  errors: { name: string; error: string }[];
  symbols: BarSymbolResult[];
  coverage: BarCoverage[];
}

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

/** Add symbols to the config file on disk, keeping everything else as it is. */
function addSymbolsToConfig(ctx: CliContext, entries: SymbolConfig[]): void {
  const raw = JSON.parse(readFileSync(ctx.configPath, "utf8")) as { symbols?: unknown[] };
  raw.symbols = [...(raw.symbols ?? []), ...entries];
  const tmp = `${ctx.configPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(tmp, ctx.configPath);
  ctx.config = parseConfig(raw, ctx.configPath).config;
}

export async function importBarFiles(
  ctx: CliContext,
  files: BarFile[],
  log: (msg: string) => void = () => {},
): Promise<BarsImportResult> {
  const saved: SavedProfitExport[] = [];
  const errors: BarsImportResult["errors"] = [];
  for (const f of files) {
    try {
      saved.push(saveProfitExport(ctx.dataDir, f.name, f.bytes));
    } catch (err) {
      errors.push({ name: f.name, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const roots = new Map<string, SavedProfitExport>();
  for (const s of saved) if (!roots.has(s.root)) roots.set(s.root, s);
  const added: SymbolConfig[] = [];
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
      toSync.push(root);
    }
  }
  if (added.length > 0) addSymbolsToConfig(ctx, added);

  const symbols: BarSymbolResult[] = [];
  if (toSync.length > 0) {
    const summary = await syncSymbols(ctx.store, ctx.config, { symbols: toSync, log });
    for (const s of summary.symbols) {
      const rows = await ctx.store.all(
        `SELECT tf, count(*) AS n, min(ts) AS lo, max(ts) AS hi FROM bars
         WHERE symbol = '${s.symbol.replaceAll("'", "''")}' GROUP BY tf`,
      );
      const day = (v: unknown): string | null =>
        typeof v === "number" || typeof v === "bigint"
          ? new Date(Number(v)).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" })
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
      `${pc.bold(f.contract)}  ${f.bars} bars of ${f.tfMinutes} min · ${f.from} → ${f.to}${f.added ? "" : pc.dim(" (already imported)")}`,
    );
  }
  for (const e of result.errors) console.log(pc.red(`${e.name}: ${e.error}`));
  for (const s of result.symbols) {
    if (s.conflict) {
      console.log(pc.yellow(s.conflict));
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
