/*
  `edgestats journal`: your trades as a journal. Import a statement export,
  see each round trip with its result, write down the setup and what you
  did right or wrong, and read your statistics back by setup, symbol,
  side, weekday, hour or tag. Everything lives in <dataDir>/journal/.
*/
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import pc from "picocolors";
import {
  buildJournalView,
  checkReportedMultipliers,
  decodeStatement,
  importJournalFills,
  journalSources,
  loadJournal,
  NO_SETUP,
  parseFillsCsv,
  refreshTradeTagsFromJournal,
  removeJournalSource,
  saveJournalSettings,
  saveTripNote,
  setupOf,
  toJournalFills,
  type ContractSettings,
  type JournalGroupBy,
  type JournalSummary,
  type JournalTrip,
  type JournalViewOptions,
  type TripNote,
} from "@luxalgo/edge-stats";
import type { CliContext } from "../context";
import { fail } from "../render";

export interface JournalImportOptions {
  file: string;
  map: Record<string, string>;
  timeZone?: string;
  decimal?: "," | ".";
  monthFirst?: boolean;
}

export async function runJournalImport(ctx: CliContext, opts: JournalImportOptions): Promise<void> {
  const { settings } = loadJournal(ctx.dataDir);
  const text = decodeStatement(readFileSync(opts.file));
  let parsed: ReturnType<typeof parseFillsCsv>;
  try {
    parsed = parseFillsCsv(text, {
      timeZone: opts.timeZone ?? settings.timeZone,
      dayFirst: opts.monthFirst !== true,
      ...(opts.decimal !== undefined ? { decimal: opts.decimal } : {}),
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const fills = toJournalFills(parsed.fills, {
    source: `${basename(opts.file)} (${parsed.contentHash})`,
    storeSymbols: ctx.config.symbols.map((s) => s.symbol),
    map: opts.map,
  });
  if (fills.length === 0) fail(`no fills read from ${opts.file}`);
  const checks = checkReportedMultipliers(
    ctx.dataDir,
    parsed.reported,
    ctx.config.symbols.map((s) => s.symbol),
    opts.map,
  );
  const result = importJournalFills(ctx.dataDir, fills, { layout: parsed.layout });
  const tagged = await refreshTradeTagsFromJournal(ctx.store, ctx.config);

  console.log(
    `${pc.bold("journal import")}  ${result.added} new fill(s), ${result.duplicates} already in the journal${result.updated > 0 ? `, ${result.updated} order(s) updated (they were partly filled)` : ""} · ${result.total} total`,
  );
  console.log(
    pc.dim(
      `  layout ${parsed.layout} · delimiter '${parsed.delimiter === "\t" ? "tab" : parsed.delimiter}' · decimal '${parsed.decimal}' · symbols ${result.symbols.join(", ")}`,
    ),
  );
  console.log(
    pc.dim(
      `  columns: ${Object.entries(parsed.columns)
        .map(([k, v]) => `${k}=${v}`)
        .join(" · ")}`,
    ),
  );
  const notExecuted = parsed.skipped.filter((s) => s.reason === "order not executed").length;
  if (notExecuted > 0) {
    console.log(
      pc.dim(`  ${notExecuted} order(s) without a fill (cancelled or rejected) left out`),
    );
  }
  const problems = parsed.skipped.filter((s) => s.reason !== "order not executed");
  for (const r of result.replaced) {
    const notes = [
      r.notesMoved > 0 ? `${r.notesMoved} note(s) moved along` : "",
      r.notesLost > 0
        ? `${r.notesLost} note(s) found no matching trade and need redoing (kept in notes.json)`
        : "",
    ].filter((x) => x !== "");
    console.log(
      (r.notesLost > 0 ? pc.yellow : pc.dim)(
        `  ${r.symbol} ${r.date}: ${r.removed} fill(s) imported before (less precise, or a trade caught still open) gave way to ${r.added > 0 ? `${r.added} from this file covering the same trades` : "this file's trades"}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`,
      ),
    );
  }
  for (const k of result.kept) {
    console.log(
      pc.dim(
        `  ${k.symbol} ${k.date}: the journal already has these trades from a more precise or more complete export; left out ${k.skipped} fill(s) of this file`,
      ),
    );
  }
  for (const c of result.conflicts) {
    console.log(
      pc.yellow(
        `  ${c.symbol} ${c.date}: ${c.trades} trade(s) of this file overlap in time a trade from another kind of export without matching it (side, quantity, prices or times differ); both kept: check the day is not counted twice (\`edgestats journal remove\` undoes an import)`,
      ),
    );
  }
  if (problems.length > 0) {
    console.log(pc.yellow(`  ${problems.length} row(s) skipped:`));
    for (const s of problems.slice(0, 10)) {
      console.log(pc.yellow(`    line ${s.line}: ${s.reason}`));
    }
    if (problems.length > 10) console.log(pc.yellow(`    … ${problems.length - 10} more`));
  }
  for (const c of checks) {
    if (c.status === "ok") {
      console.log(
        pc.dim(
          `  ${c.symbol}: ${c.configured} per point matches the report (${c.rows} operations)`,
        ),
      );
    } else if (c.status === "adopted") {
      console.log(
        pc.yellow(
          `  ${c.symbol}: the report prices ${c.implied} per point (default was ${c.configured}); saved to the journal settings`,
        ),
      );
    } else if (c.status === "mismatch") {
      console.log(
        pc.yellow(
          `  ${c.symbol}: the report implies ${c.implied} per point but your setting is ${c.configured}; kept yours (edgestats journal config --mult ${c.symbol}=${c.implied} to change)`,
        ),
      );
    } else {
      console.log(
        pc.yellow(
          `  ${c.symbol}: the report's results do not imply one multiplier; check the setting`,
        ),
      );
    }
  }
  if (tagged !== null) {
    console.log(
      pc.dim(`  trade tags refreshed: ${tagged} traded day(s) (TRADED, TRADED_WIN, TRADED_LOSS)`),
    );
  }
  console.log(pc.dim("\n  next: edgestats journal list · edgestats journal stats --by setup"));
}

/** Signed money, padded to `width` before colouring so columns line up with or without colour. */
/** The files the journal's fills came from, newest first. */
export function runJournalSources(ctx: CliContext): void {
  const list = journalSources(ctx.dataDir);
  if (list.length === 0) {
    console.log(pc.dim("no fills imported yet"));
    return;
  }
  for (const s of list) {
    console.log(
      `${s.source}  ${pc.dim(`${s.fills} fill(s) · ${s.symbols.join(", ")} · ${s.from.slice(0, 10)} → ${s.to.slice(0, 10)}`)}`,
    );
  }
}

/** Undo an import: remove the fills one file brought. */
export async function runJournalRemove(ctx: CliContext, which: string): Promise<void> {
  const r = removeJournalSource(ctx.dataDir, which);
  await refreshTradeTagsFromJournal(ctx.store, ctx.config);
  console.log(
    `${pc.bold("journal remove")}  ${r.removed} fill(s) of ${r.source} removed · ${r.total} left`,
  );
  console.log(
    pc.dim(
      "  fills this file had replaced are not restored: import the other file again to get its trades back",
    ),
  );
}

function money(x: number | null, width = 0): string {
  if (x === null) return "—".padStart(width);
  const s = x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const text = (x > 0 ? `+${s}` : s).padStart(width);
  return x > 0 ? pc.green(text) : x < 0 ? pc.red(text) : text;
}

function num(x: number | null, digits = 2): string {
  return x === null ? "—" : x.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function localTime(iso: string | null, tz: string): string {
  if (iso === null) return "open";
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: tz,
  }).format(new Date(iso));
}

export async function runJournalList(
  ctx: CliContext,
  opts: JournalViewOptions & { limit: number },
): Promise<void> {
  const view = await buildJournalView(ctx.dataDir, ctx.config, ctx.store, opts);
  if (view.fills === 0) {
    console.log("the journal is empty");
    console.log(pc.dim("  edgestats journal import statement.csv"));
    return;
  }
  const trips = view.trips.slice(-opts.limit);
  const tz = view.settings.timeZone;
  console.log(
    pc.dim(
      `${"id".padEnd(10)}${"date".padEnd(12)}${"sym".padEnd(6)}${"side".padEnd(7)}${"qty".padStart(4)}  ${"in".padStart(6)}–${"out".padEnd(6)}${"entry".padStart(11)}${"exit".padStart(11)}${"pts".padStart(8)}${"net".padStart(12)}  setup`,
    ),
  );
  for (const t of trips) {
    console.log(
      `${t.id.slice(0, 8).padEnd(10)}${t.tradeDate.padEnd(12)}${t.symbol.padEnd(6)}${(t.direction === "long" ? "long" : "short").padEnd(7)}${String(t.quantity).padStart(4)}  ${localTime(t.entryAt, tz).padStart(6)}–${localTime(t.exitAt, tz).padEnd(6)}${num(t.avgEntry).padStart(11)}${num(t.avgExit).padStart(11)}${num(t.points, 1).padStart(8)}${money(t.netPnl, 12)}  ${setupOf(t) === NO_SETUP ? pc.dim("—") : setupOf(t)}${noteMarker(t)}`,
    );
  }
  if (view.trips.length > trips.length) {
    console.log(pc.dim(`\n  showing the last ${trips.length} of ${view.trips.length} (--limit N)`));
  }
  console.log(
    pc.dim('\n  annotate: edgestats journal note <id> --setup Rompimento --tag FOMO --note "…"'),
  );
}

function noteMarker(t: JournalTrip): string {
  const bits: string[] = [];
  if (t.note?.tags && t.note.tags.length > 0) bits.push(t.note.tags.join(", "));
  if (t.note?.notes) bits.push("✎");
  return bits.length > 0 ? pc.dim(`  [${bits.join(" · ")}]`) : "";
}

function printSummary(s: JournalSummary): void {
  if (s.trades === 0) {
    console.log("  no closed trades match");
    return;
  }
  const wr = s.winRate;
  console.log(
    `  ${pc.bold(String(s.trades))} trades · net ${money(s.net)} · win rate ${wr ? `${(wr.estimate * 100).toFixed(1)}%  95% CI [${(wr.ci95[0] * 100).toFixed(1)}%, ${(wr.ci95[1] * 100).toFixed(1)}%]` : "—"}${wr?.lowSample ? pc.yellow("  LOW SAMPLE") : ""}`,
  );
  console.log(
    `  ${s.wins} win · ${s.losses} loss · ${s.breakeven} even${s.open > 0 ? ` · ${s.open} open` : ""}` +
      `   avg win ${money(s.avgWin)} · avg loss ${money(s.avgLoss)} · payoff ${num(s.payoff)}`,
  );
  console.log(
    `  profit factor ${num(s.profitFactor)} · expectancy ${money(s.expectancy)}/trade · max drawdown ${money(-s.maxDrawdown)}` +
      ` · streaks ${s.maxConsecutiveWins}W/${s.maxConsecutiveLosses}L`,
  );
  console.log(
    pc.dim(
      `  points ${num(s.pointsTotal, 1)} · fees ${num(s.fees)} · avg hold ${num(s.avgDurationMin, 0)} min` +
        (s.avgR !== null ? ` · avg R ${num(s.avgR)} (${s.rTrades} with stop)` : ""),
    ),
  );
}

export async function runJournalStats(
  ctx: CliContext,
  opts: JournalViewOptions & { groupBy?: JournalGroupBy },
): Promise<void> {
  const view = await buildJournalView(ctx.dataDir, ctx.config, ctx.store, opts);
  if (view.fills === 0) {
    console.log("the journal is empty");
    console.log(pc.dim("  edgestats journal import statement.csv"));
    return;
  }
  console.log(pc.bold("all trades"));
  printSummary(view.summary);
  if (opts.groupBy !== undefined) {
    console.log("");
    console.log(pc.bold(`by ${view.groupBy}`));
    for (const g of view.groups) {
      const s = g.summary;
      const wr = s.winRate;
      console.log(
        `  ${g.key.padEnd(22)} ${String(s.trades).padStart(4)} trades  net ${money(s.net, 12)}  win ${wr ? `${(wr.estimate * 100).toFixed(0)}% [${(wr.ci95[0] * 100).toFixed(0)}–${(wr.ci95[1] * 100).toFixed(0)}]` : "—"}  PF ${num(s.profitFactor)}  exp ${money(s.expectancy)}`,
      );
    }
  }
  console.log(
    pc.dim(
      "\n  Your own historical results with sample sizes. A small N makes a wide interval: read the interval, not the point.",
    ),
  );
}

export interface JournalNoteOptions {
  setup?: string;
  tags: string[];
  note?: string;
  rating?: number;
  stop?: number;
  clear?: boolean;
}

export async function runJournalNote(
  ctx: CliContext,
  idPrefix: string,
  opts: JournalNoteOptions,
): Promise<void> {
  const view = await buildJournalView(ctx.dataDir, ctx.config, null);
  const matches = view.trips.filter((t) => t.id.startsWith(idPrefix));
  if (matches.length === 0)
    fail(`no trade id starts with '${idPrefix}' (see edgestats journal list)`);
  if (matches.length > 1)
    fail(`'${idPrefix}' matches ${matches.length} trades; use more characters`);
  const trip = matches[0] as JournalTrip;
  const base: TripNote = opts.clear === true ? {} : { ...(trip.note ?? {}) };
  delete base.updatedAt;
  if (opts.setup !== undefined) base.setup = opts.setup;
  if (opts.tags.length > 0) base.tags = [...new Set([...(base.tags ?? []), ...opts.tags])];
  if (opts.note !== undefined) base.notes = opts.note;
  if (opts.rating !== undefined) base.rating = opts.rating;
  if (opts.stop !== undefined) base.stopPoints = opts.stop;
  const saved = saveTripNote(ctx.dataDir, trip.id, base);
  console.log(
    `${pc.bold(trip.id.slice(0, 8))} ${trip.tradeDate} ${trip.symbol} ${trip.direction} ${money(trip.netPnl)}`,
  );
  if (saved === null) console.log(pc.dim("  note cleared"));
  else {
    if (saved.setup) console.log(`  setup   ${saved.setup}`);
    if (saved.tags) console.log(`  tags    ${saved.tags.join(", ")}`);
    if (saved.rating)
      console.log(`  rating  ${"★".repeat(saved.rating)}${"☆".repeat(5 - saved.rating)}`);
    if (saved.stopPoints) console.log(`  stop    ${saved.stopPoints} pts`);
    if (saved.notes) console.log(`  notes   ${saved.notes}`);
  }
}

export function runJournalConfig(
  ctx: CliContext,
  opts: { mult: Record<string, number>; fee: Record<string, number>; timeZone?: string },
): void {
  const { settings } = loadJournal(ctx.dataDir);
  const contracts: Record<string, ContractSettings> = {};
  for (const [sym, m] of Object.entries(opts.mult)) {
    contracts[sym] = {
      ...(settings.contracts[sym] ?? {}),
      ...(contracts[sym] ?? {}),
      multiplier: m,
    };
  }
  for (const [sym, fee] of Object.entries(opts.fee)) {
    contracts[sym] = {
      ...(settings.contracts[sym] ?? {}),
      ...(contracts[sym] ?? {}),
      feePerContract: fee,
    };
  }
  const changed = Object.keys(contracts).length > 0 || opts.timeZone !== undefined;
  const next = changed
    ? saveJournalSettings(ctx.dataDir, {
        contracts,
        ...(opts.timeZone !== undefined ? { timeZone: opts.timeZone } : {}),
      })
    : settings;
  console.log(`${pc.bold("time zone")}  ${next.timeZone}`);
  const symbols = Object.keys(next.contracts);
  if (symbols.length === 0) {
    console.log(
      pc.dim("  contracts: B3 defaults (WIN 0.20, WDO 10, IND 1, DOL 50, BIT 0.01 per point)"),
    );
  }
  for (const sym of symbols) {
    const c = next.contracts[sym] ?? {};
    console.log(
      `${pc.bold(sym.padEnd(10))} multiplier ${c.multiplier ?? "default"} · cost per contract per side ${c.feePerContract ?? 0}`,
    );
  }
  console.log(pc.dim(`  setups: ${next.setups.join(", ")}`));
  console.log(pc.dim(`  tags: ${next.tags.join(", ")}`));
}
