/*
  Sync orchestration: adapters pull bars to the watermark, features derive,
  events refresh. Everything downstream (queries, presets, the Live Board,
  MCP) reads the derived store — sync is the only writer.
*/
import { getAdapter, requireEnv } from "./adapters";
import { makeSessionResolver } from "./calendar";
import type { EdgeStatsConfig, SymbolConfig } from "./config";
import { syncEventsIntoStore } from "./events";
import { deriveFeatures } from "./features/derive";
import type { Store } from "./store/store";

export interface SyncOptions {
  symbols?: string[];
  /** Ignore watermarks and re-pull from scratch (drops the symbol's bars at its configured tf first). */
  full?: boolean;
  log?: (msg: string) => void;
  /** Upper bound for pulls (default: now). Fixed in tests for determinism. */
  untilMs?: number;
}

export interface SymbolSyncSummary {
  symbol: string;
  adapter: string;
  barsInserted: number;
  barsSkipped: number;
  watermark: number | null;
}

export interface SyncSummary {
  symbols: SymbolSyncSummary[];
  events: number;
  derived: { symbol: string; sessionKey: string; sessions: number }[];
}

/**
 * Some symbols failed to sync; the others synced and their features were
 * derived. `summary` holds what did sync.
 */
export class SyncFailedError extends Error {
  constructor(
    readonly failures: { symbol: string; error: unknown }[],
    readonly summary: SyncSummary,
  ) {
    super(
      failures
        .map((f) => `${f.symbol}: ${f.error instanceof Error ? f.error.message : String(f.error)}`)
        .join("\n"),
    );
    this.name = "SyncFailedError";
  }
}

/**
 * Sync the configured symbols (or `opts.symbols`), then the events and the
 * derived features. A symbol that fails does not stop the others: they
 * sync and derive, and a SyncFailedError then names what failed.
 */
export async function syncSymbols(
  store: Store,
  config: EdgeStatsConfig,
  opts: SyncOptions = {},
): Promise<SyncSummary> {
  const log = opts.log ?? (() => {});
  const resolver = makeSessionResolver(config, store.dataDir);
  const untilMs = opts.untilMs ?? Date.now();
  const targets = config.symbols.filter((s) => !opts.symbols || opts.symbols.includes(s.symbol));

  const summaries: SymbolSyncSummary[] = [];
  const failures: { symbol: string; error: unknown }[] = [];
  for (const symbol of targets) {
    try {
      summaries.push(await syncOne(store, symbol, resolver, untilMs, opts.full === true, log));
    } catch (error) {
      failures.push({ symbol: symbol.symbol, error });
      log(`${symbol.symbol}: sync failed`);
    }
  }
  const failed = new Set(failures.map((f) => f.symbol));

  const events = await syncEventsIntoStore(store);
  const { calendarVersionInfo } = await import("./calendar");
  await store.setMeta("calendar_version", calendarVersionInfo(store.dataDir).hash);

  const derived = await deriveFeatures(store, config, resolver, {
    symbols: targets.map((s) => s.symbol).filter((s) => !failed.has(s)),
    log,
  });
  const summary = { symbols: summaries, events, derived };
  if (failures.length > 0) throw new SyncFailedError(failures, summary);
  return summary;
}

async function syncOne(
  store: Store,
  symbol: SymbolConfig,
  resolver: ReturnType<typeof makeSessionResolver>,
  untilMs: number,
  full: boolean,
  log: (msg: string) => void,
): Promise<SymbolSyncSummary> {
  const adapter = getAdapter(symbol.adapter);
  const ctx = {
    symbol,
    dataDir: store.dataDir,
    env: process.env,
    resolveSessions: (sessionKey: string, fromDate: string, toDate: string) =>
      resolver.resolve(symbol, sessionKey, fromDate, toDate),
    log,
  };
  requireEnv(ctx, adapter);

  const rebuild = adapter.rebuildOnSync === true;
  let inserted = 0;
  let skipped = 0;
  let watermark: number | null = null;
  let maxTs: number | null = null;
  const track = (result: { inserted: number; skipped: number; maxTs: number | null }): void => {
    inserted += result.inserted;
    skipped += result.skipped;
    if (result.maxTs !== null && (maxTs === null || result.maxTs > maxTs)) maxTs = result.maxTs;
  };
  if (rebuild) {
    // The source may hold several bar sizes; all of them are re-read into a
    // staging folder and swapped in only once the read succeeded and found
    // bars (a source that now returns none, like a mistyped folder, is an
    // error), so a bad file or option never leaves the symbol without bars.
    await store.rebuildSymbolBars(symbol.symbol, async (staging) => {
      for await (const batch of adapter.fetchBars(ctx, { sinceMs: null, untilMs })) {
        // A rebuild's batches can step back in time (one series per bar size).
        track(await store.ingestBars(batch, null, staging));
      }
    });
    await store.clearWatermark(symbol.symbol, symbol.tf, adapter.id);
  } else {
    if (full) {
      await store.dropBars(symbol.symbol, symbol.tf);
      await store.clearWatermark(symbol.symbol, symbol.tf, adapter.id);
    }
    watermark = full ? null : await store.getWatermark(symbol.symbol, symbol.tf, adapter.id);
    maxTs = watermark;
    for await (const batch of adapter.fetchBars(ctx, { sinceMs: watermark, untilMs })) {
      track(await store.ingestBars(batch, maxTs));
    }
  }
  if (maxTs !== null && maxTs !== watermark) {
    await store.setWatermark(symbol.symbol, symbol.tf, adapter.id, maxTs);
  }
  log(`${symbol.symbol}: +${inserted} bars${skipped > 0 ? ` (${skipped} already stored)` : ""}`);
  return {
    symbol: symbol.symbol,
    adapter: adapter.id,
    barsInserted: inserted,
    barsSkipped: skipped,
    watermark: maxTs,
  };
}

export interface FreshnessReport {
  symbols: {
    symbol: string;
    tf: string;
    adapter: string;
    lastBar: string | null;
    lastBarMs: number | null;
  }[];
  calendars: { exchange: string; version: string; coverage: { from: string; to: string } }[];
  calendarHash: string;
  engineVersion: string;
  storeFingerprint: string;
}

export async function freshness(store: Store, config: EdgeStatsConfig): Promise<FreshnessReport> {
  const { calendarVersionInfo } = await import("./calendar");
  const { asNum, asStr } = await import("./util/values");
  const { ENGINE_VERSION } = await import("./version");
  const symbols: FreshnessReport["symbols"] = [];
  for (const s of config.symbols) {
    const row = await store.one(
      `SELECT max(ts) AS m FROM bars WHERE symbol = '${s.symbol.replaceAll("'", "''")}'`,
    );
    const ms = row ? asNum(row.m) : null;
    symbols.push({
      symbol: s.symbol,
      tf: s.tf,
      adapter: s.adapter,
      lastBar: ms !== null ? new Date(ms).toISOString() : null,
      lastBarMs: ms,
    });
  }
  const cal = calendarVersionInfo(store.dataDir);
  return {
    symbols,
    calendars: cal.files.map((f) => ({
      exchange: f.exchange,
      version: asStr(f.version) ?? "",
      coverage: f.coverage,
    })),
    calendarHash: cal.hash,
    engineVersion: ENGINE_VERSION,
    storeFingerprint: await store.fingerprint(),
  };
}
