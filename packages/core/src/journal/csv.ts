/*
  Statement CSV parsing for the trade journal, built for the files Brazilian
  platforms export as well as the generic English ones:

  - Delimiter is detected (`;`, `,`, or tab). With `;` the decimal mark is
    the comma (`1.234,50`), otherwise the dot, unless `decimal` says so.
  - Headers are matched without case or accents, in Portuguese or English
    ("Ativo", "C/V", "Qtd", "Preço", "Data/Hora", "Taxas", "symbol", "side").
    Preamble lines before the header (account name, report period) are
    skipped: the header is the first line that names the needed columns.
  - Timestamps: ISO 8601 (an explicit offset wins), `dd/mm/yyyy hh:mm[:ss]`,
    or separate date and time columns. A timestamp without an offset is
    exchange-local time in `timeZone` (America/Sao_Paulo by default).
  - Two layouts. A fills file has one row per execution (symbol, side,
    quantity, price). A round-trip file has one row per closed operation
    (entry time, exit time, buy and sell prices, entry side), the layout
    performance reports use; each row becomes its entry and exit fills.

  Rows that cannot be read are skipped and reported with their line number
  and the reason, never guessed.
*/
import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { TradeFill } from "../trades";

export interface ParseFillsOptions {
  /** Field delimiter. Detected from the header line when omitted. */
  delimiter?: string;
  /** Decimal mark. Defaults to "," for `;`-delimited files, "." otherwise. */
  decimal?: "," | ".";
  /** IANA zone for timestamps that carry no offset. */
  timeZone?: string;
  /** `01/02/2025` is 1 February (true, the default) or 2 January (false). */
  dayFirst?: boolean;
}

export interface SkippedRow {
  /** 1-based line number in the file. */
  line: number;
  reason: string;
}

/**
 * One closed operation as a round-trip report states it, kept so the import
 * can check its own pricing against the platform's: the report's result
 * divided by the points traded is the contract multiplier it used.
 */
export interface ReportedTrip {
  symbol: string;
  direction: "long" | "short";
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  entryAt: string;
  exitAt: string;
  /** The report's result for the operation, in money (before costs it does not list). */
  result: number;
}

export interface ParsedFills {
  layout: "fills" | "round-trips";
  fills: TradeFill[];
  /** Round-trip layout only: each operation with the result the report printed, when it has one. */
  reported: ReportedTrip[];
  skipped: SkippedRow[];
  /** Which header each logical column was read from, for the import report. */
  columns: Record<string, string>;
  delimiter: string;
  decimal: "," | ".";
  contentHash: string;
}

export const DEFAULT_JOURNAL_TZ = "America/Sao_Paulo";

/** Lower case, no accents, every run of punctuation/space collapsed to one space. */
export function normalizeHeader(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Ordered by priority: the first alias present wins.
const ALIASES = {
  symbol: [
    "ativo",
    "papel",
    "ticker",
    "symbol",
    "simbolo",
    "codigo",
    "codigo de negociacao",
    "instrumento",
    "contrato",
    "asset",
    "instrument",
  ],
  side: [
    "lado",
    "c v",
    "cv",
    "compra venda",
    "natureza",
    "operacao",
    "sentido",
    "direcao",
    "side",
    "direction",
    "tipo",
    "type",
  ],
  quantity: [
    "qtd executada",
    "quantidade executada",
    "qtd exec",
    "qtd",
    "qtde",
    "quantidade",
    "contratos",
    "qty",
    "quantity",
    "filled qty",
    "filled quantity",
    "executed qty",
    "executed quantity",
    "size",
  ],
  price: [
    "preco executado",
    "preco exec",
    "preco medio",
    "preco",
    "prc",
    "preco unitario",
    "price",
    "avg price",
    "fill price",
  ],
  dateTime: [
    "data hora",
    "datahora",
    "data e hora",
    "data hora execucao",
    "executado em",
    // Order lists (Profit "Lista de Ordens"): an executed order's last
    // update is its fill; creation is when it was placed, which for a
    // bracket's stop or target can be long before it filled.
    "ultima atualizacao",
    "data ultima atualizacao",
    "atualizacao",
    "criacao",
    "datetime",
    "date time",
    "executed at",
    "executedat",
    "timestamp",
    "time",
  ],
  date: ["data", "data execucao", "data do negocio", "data negocio", "data pregao", "date"],
  time: ["hora", "horario", "hora execucao"],
  // Order lists: the order's id and account, so a re-export recognizes it
  // (read only in an order list: a status column and an executed-quantity
  // column, see EXECUTED_QUANTITY).
  orderId: ["clordid", "id ordem", "id da ordem", "numero ordem", "order id", "orderid"],
  account: ["conta", "account"],
  // Round-trip layout.
  entryTime: [
    "abertura",
    "entrada",
    "data entrada",
    "data abertura",
    "hora entrada",
    "inicio",
    "entry time",
    "open time",
    "opened at",
  ],
  exitTime: [
    "fechamento",
    "saida",
    "data saida",
    "data fechamento",
    "hora saida",
    "fim",
    "exit time",
    "close time",
    "closed at",
  ],
  buyPrice: ["preco compra", "preco de compra", "preco medio compra", "buy price"],
  sellPrice: ["preco venda", "preco de venda", "preco medio venda", "sell price"],
  entryPrice: ["preco entrada", "preco de entrada", "entry price", "open price"],
  exitPrice: ["preco saida", "preco de saida", "exit price", "close price"],
  tripQuantity: ["qtd compra", "qtd", "qtde", "quantidade", "contratos", "qty", "quantity", "size"],
  duration: ["tempo operacao", "duracao", "tempo", "duration", "holding time"],
  reportedResult: [
    "res operacao",
    "resultado operacao",
    "resultado",
    "res bruto",
    "gross pnl",
    "pnl",
    "profit",
  ],
} as const;

type Column = keyof typeof ALIASES;

/** Header prefixes that count as fees; every matching column is summed. */
const FEE_PREFIXES = [
  "taxa",
  "taxas",
  "custo",
  "custos",
  "corretagem",
  "emolumento",
  "emolumentos",
  "tarifa",
  "registro",
  "fee",
  "fees",
  "commission",
  "commissions",
  "comissao",
  "comissoes",
];

function findColumn(headers: string[], column: Column): number {
  for (const alias of ALIASES[column]) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function feeColumns(headers: string[]): number[] {
  const out: number[] = [];
  headers.forEach((h, i) => {
    const first = h.split(" ")[0] ?? "";
    if (FEE_PREFIXES.includes(first)) out.push(i);
  });
  return out;
}

/** RFC-4180-ish split: quoted fields, doubled-quote escapes. */
export function splitLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      out.push(field.trim());
      field = "";
    } else field += ch;
  }
  out.push(field.trim());
  return out;
}

function detectDelimiter(lines: string[]): string {
  const sample = lines.slice(0, 30).join("\n");
  const count = (d: string) => sample.split(d).length - 1;
  const candidates: [string, number][] = [
    [";", count(";")],
    ["\t", count("\t")],
    [",", count(",")],
  ];
  // Semicolon and tab first: a `;` file is full of decimal commas.
  for (const [d, n] of candidates) if (n >= lines.slice(0, 30).length && n > 0) return d;
  return candidates.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/**
 * Statement bytes to text. UTF-8 when the bytes are valid UTF-8 (a BOM is
 * dropped), otherwise Windows-1252, the encoding Windows tools such as
 * Profit and Excel save Brazilian CSVs in.
 */
export function decodeStatement(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * A holding time as reports print it, in milliseconds: "1min26s", "18s",
 * "2h27min40s", "1h1min", "3m27d8h" (months as 30 days). Null when absent.
 */
export function parseDuration(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const s = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (s === "" || /^-+$/.test(s)) return null;
  const re = /(\d+(?:[.,]\d+)?)(min|ms|h|d|m|s)/g;
  let total = 0;
  let consumed = 0;
  for (const m of s.matchAll(re)) {
    const n = Number((m[1] ?? "0").replace(",", "."));
    const unit = m[2];
    const ms =
      unit === "s"
        ? 1_000
        : unit === "min"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : unit === "d"
              ? 86_400_000
              : unit === "m"
                ? 30 * 86_400_000
                : 1;
    total += n * ms;
    consumed += m[0].length;
  }
  return consumed === s.length && consumed > 0 ? total : null;
}

/**
 * Reports often print entry and exit to the minute but the holding time to
 * the second. When entry + holding time lands inside the printed exit
 * minute, that is the more precise exit; otherwise the printed exit stands.
 */
function refineExit(entryAt: string, exitAt: string, durationMs: number | null): string {
  if (durationMs === null) return exitAt;
  const exitMs = Date.parse(exitAt);
  if (exitMs % 60_000 !== 0) return exitAt;
  const candidate = Date.parse(entryAt) + durationMs;
  if (candidate >= exitMs && candidate < exitMs + 60_000) return new Date(candidate).toISOString();
  return exitAt;
}

/**
 * Quantity headers that mean "executed so far": with a status column they
 * mark an order list (Profit's "Lista de Ordens" prints "Qtd Executada";
 * English platforms print "Filled Qty"), where one row is one order.
 */
const EXECUTED_QUANTITY = new Set([
  "qtd executada",
  "quantidade executada",
  "qtd exec",
  "filled qty",
  "filled quantity",
  "executed qty",
  "executed quantity",
]);

/**
 * Keep a report's operations of one symbol apart. Each operation ends flat
 * before the next starts, but entries print to the minute while an exit
 * refined from the holding time is exact: out at 10:05:05, back in at
 * 10:05:40 prints the re-entry as 10:05:00, before the exit, and the two
 * operations would read as one trade. Such an entry moves to just after
 * the previous exit, still inside its printed minute (`printedAt` keeps
 * the printed time for the fill's id). Operations that truly overlap (two
 * accounts in one file) are more than a minute apart and stay as printed.
 */
function separateOperations(fills: TradeFill[]): void {
  const bySymbol = new Map<string, { entry: TradeFill; exit: TradeFill }[]>();
  for (let i = 0; i + 1 < fills.length; i += 2) {
    const entry = fills[i];
    const exit = fills[i + 1];
    if (entry === undefined || exit === undefined) continue;
    const ops = bySymbol.get(entry.symbol) ?? [];
    ops.push({ entry, exit });
    bySymbol.set(entry.symbol, ops);
  }
  const ms = (f: TradeFill): number => Date.parse(f.executedAt ?? "");
  const move = (f: TradeFill, to: number): void => {
    f.printedAt ??= f.executedAt;
    f.executedAt = new Date(to).toISOString();
  };
  for (const ops of bySymbol.values()) {
    ops.sort((a, b) => ms(a.entry) - ms(b.entry) || ms(a.exit) - ms(b.exit));
    for (let k = 1; k < ops.length; k += 1) {
      const prev = ops[k - 1];
      const op = ops[k];
      if (prev === undefined || op === undefined) continue;
      const prevExit = ms(prev.exit);
      const entry = ms(op.entry);
      if (entry % 60_000 !== 0 || prevExit < entry || prevExit >= entry + 60_000) continue;
      move(op.entry, prevExit + 1);
      if (ms(op.exit) <= prevExit + 1) move(op.exit, prevExit + 2);
    }
  }
}

/** Parse a number in the file's convention; null when it is not one. */
export function parseNumber(raw: string | undefined, decimal: "," | "."): number | null {
  if (raw === undefined) return null;
  let s = raw.replace(/R\$|US\$|\$|%|\s/g, "");
  if (s === "" || s === "-") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = decimal === "," ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  if (!/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/** Buy/sell from the many spellings statements use; null when unrecognized. */
export function parseSide(raw: string | undefined): "buy" | "sell" | null {
  if (raw === undefined) return null;
  const v = normalizeHeader(raw);
  if (v === "") return null;
  if (/^(c|compra|comprado|buy|b|bot|bought|long|l)\b/.test(v)) return "buy";
  if (/^(v|venda|vendido|sell|s|sld|sold|short)\b/.test(v)) return "sell";
  return null;
}

const DMY =
  /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3}))?)?)?$/;

/** A timestamp in UTC ISO form, or null. Offsets in the text win over `timeZone`. */
export function parseTimestamp(
  raw: string | undefined,
  timeZone: string,
  dayFirst = true,
): string | null {
  if (raw === undefined) return null;
  const s = raw.trim();
  if (s === "") return null;
  const m = DMY.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const dt = DateTime.fromObject(
      {
        year,
        month: dayFirst ? b : a,
        day: dayFirst ? a : b,
        hour: m[4] === undefined ? 0 : Number(m[4]),
        minute: m[5] === undefined ? 0 : Number(m[5]),
        second: m[6] === undefined ? 0 : Number(m[6]),
        millisecond: m[7] === undefined ? 0 : Number(m[7].padEnd(3, "0")),
      },
      { zone: timeZone },
    );
    return dt.isValid ? dt.toUTC().toISO() : null;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const iso = s.replace(" ", "T");
    const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(iso);
    const dt = hasOffset
      ? DateTime.fromISO(iso, { setZone: true })
      : DateTime.fromISO(iso, { zone: timeZone });
    return dt.isValid ? dt.toUTC().toISO() : null;
  }
  return null;
}

interface Layout {
  layout: ParsedFills["layout"];
  cols: Partial<Record<Column, number>>;
}

/** Which layout a header line describes, if any. Round trips win when both fit. */
function layoutFor(headers: string[]): Layout | null {
  const col = (c: Column) => findColumn(headers, c);
  const symbol = col("symbol");
  if (symbol === -1) return null;

  const entryTime = col("entryTime");
  const exitTime = col("exitTime");
  const buyPrice = col("buyPrice");
  const sellPrice = col("sellPrice");
  const entryPrice = col("entryPrice");
  const exitPrice = col("exitPrice");
  const tripQuantity = col("tripQuantity");
  const hasPrices =
    (buyPrice !== -1 && sellPrice !== -1) || (entryPrice !== -1 && exitPrice !== -1);
  if (entryTime !== -1 && exitTime !== -1 && hasPrices && tripQuantity !== -1) {
    return {
      layout: "round-trips",
      cols: {
        symbol,
        side: col("side"),
        entryTime,
        exitTime,
        buyPrice,
        sellPrice,
        entryPrice,
        exitPrice,
        tripQuantity,
        duration: col("duration"),
        reportedResult: col("reportedResult"),
      },
    };
  }

  const side = col("side");
  const quantity = col("quantity");
  const price = col("price");
  if (side === -1 || quantity === -1 || price === -1) return null;
  return {
    layout: "fills",
    cols: {
      symbol,
      side,
      quantity,
      price,
      dateTime: col("dateTime"),
      date: col("date"),
      time: col("time"),
      orderId: col("orderId"),
      account: col("account"),
    },
  };
}

/**
 * Parse a statement export into normalized fills. Throws when no line in
 * the first 50 looks like a usable header, naming the columns it needs.
 */
export function parseFillsCsv(text: string, opts: ParseFillsOptions = {}): ParsedFills {
  const timeZone = opts.timeZone ?? DEFAULT_JOURNAL_TZ;
  const dayFirst = opts.dayFirst ?? true;
  const contentHash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const nonEmpty = rawLines.filter((l) => l.trim() !== "");
  const delimiter = opts.delimiter ?? detectDelimiter(nonEmpty);
  const decimal = opts.decimal ?? (delimiter === ";" ? "," : ".");

  let headerIdx = -1;
  let layout: Layout | null = null;
  let headers: string[] = [];
  let rawHeaders: string[] = [];
  for (let i = 0; i < Math.min(rawLines.length, 50); i += 1) {
    const line = rawLines[i] ?? "";
    if (line.trim() === "") continue;
    rawHeaders = splitLine(line, delimiter);
    headers = rawHeaders.map(normalizeHeader);
    layout = layoutFor(headers);
    if (layout) {
      headerIdx = i;
      break;
    }
  }
  if (!layout || headerIdx === -1) {
    const firstLine = nonEmpty[0] ?? "";
    if (/^[A-Za-z0-9$]+;\d{2}\/\d{2}\/\d{4};\d{1,2}:\d{2}/.test(firstLine.trim())) {
      throw new Error(
        "this is a Profit chart export (bars), not a statement: import it with the bars import " +
          "(edgestats bars import, or the dashboard's bars button)",
      );
    }
    throw new Error(
      "no header found: a fills file needs symbol, side, quantity and price columns " +
        "(e.g. Ativo; C/V; Qtd; Preço; Data/Hora); a round-trip file needs symbol, entry and exit " +
        "time, quantity and buy/sell prices (e.g. Ativo; Abertura; Fechamento; Qtd; Lado; Preço Compra; Preço Venda)",
    );
  }

  const columns: Record<string, string> = {};
  for (const [name, idx] of Object.entries(layout.cols)) {
    if (idx !== undefined && idx >= 0) columns[name] = rawHeaders[idx] ?? "";
  }
  const fees = feeColumns(headers);
  // Order lists carry every order; a cancelled or rejected one has no fill.
  const statusIdx = headers.indexOf("status");
  // An order list holds one row per order, its executed quantity growing as
  // it fills, so its order id names one row: a re-export updates it. In a
  // file of executions an order id repeats on every partial fill, so it is
  // not read there (each execution is its own fill).
  const quantityHeader =
    layout.layout === "fills" ? (headers[layout.cols.quantity ?? -1] ?? "") : "";
  const orderList = statusIdx >= 0 && EXECUTED_QUANTITY.has(quantityHeader);
  if (fees.length > 0) columns.fee = fees.map((i) => rawHeaders[i]).join(" + ");

  const fills: TradeFill[] = [];
  const reported: ReportedTrip[] = [];
  const skipped: SkippedRow[] = [];
  const at = (cells: string[], idx: number | undefined) =>
    idx === undefined || idx < 0 ? undefined : cells[idx];

  for (let i = headerIdx + 1; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    if (line.trim() === "") continue;
    const lineNo = i + 1;
    const cells = splitLine(line, delimiter);
    const skip = (reason: string) => skipped.push({ line: lineNo, reason });
    const c = layout.cols;

    const symbol = at(cells, c.symbol)?.toUpperCase().trim() ?? "";
    if (symbol === "" || /^(total|totais|subtotal)\b/i.test(symbol)) {
      if (cells.some((x) => x !== "")) skip("no symbol (summary or blank row)");
      continue;
    }
    let fee = 0;
    for (const idx of fees) fee += Math.abs(parseNumber(cells[idx], decimal) ?? 0);

    if (layout.layout === "fills") {
      const side = parseSide(at(cells, c.side));
      if (side === null) {
        skip(`side '${at(cells, c.side) ?? ""}' is neither buy nor sell`);
        continue;
      }
      const qty = parseNumber(at(cells, c.quantity), decimal);
      if (qty === null || qty === 0) {
        skip(statusIdx >= 0 ? "order not executed" : "no executed quantity");
        continue;
      }
      const price = parseNumber(at(cells, c.price), decimal);
      if (price === null || price <= 0) {
        skip("no valid price");
        continue;
      }
      let stamp = at(cells, c.dateTime);
      if (stamp === undefined || stamp === "") {
        const d = at(cells, c.date);
        const t = at(cells, c.time);
        stamp = d === undefined ? undefined : t === undefined ? d : `${d} ${t}`;
      } else if (c.time !== undefined && c.time >= 0 && !/\d:\d/.test(stamp)) {
        stamp = `${stamp} ${at(cells, c.time) ?? ""}`;
      }
      const executedAt = parseTimestamp(stamp, timeZone, dayFirst);
      if (executedAt === null) {
        skip(`timestamp '${stamp ?? ""}' not recognized`);
        continue;
      }
      const order = orderList ? (at(cells, c.orderId)?.trim() ?? "") : "";
      const account = at(cells, c.account)?.trim() ?? "";
      fills.push({
        symbol,
        side,
        quantity: Math.abs(qty),
        price,
        ...(fee > 0 ? { fee } : {}),
        executedAt,
        ...(order !== "" ? { orderId: account !== "" ? `${account}:${order}` : order } : {}),
      });
      continue;
    }

    // Round-trip row → entry fill + exit fill.
    const qty = parseNumber(at(cells, c.tripQuantity), decimal);
    if (qty === null || qty === 0) {
      skip("no quantity");
      continue;
    }
    const entryAt = parseTimestamp(at(cells, c.entryTime), timeZone, dayFirst);
    const exitRaw = at(cells, c.exitTime)?.trim() ?? "";
    if (/^-*$/.test(exitRaw)) {
      skip("position still open (no exit time)");
      continue;
    }
    let exitAt = parseTimestamp(exitRaw, timeZone, dayFirst);
    if (entryAt === null || exitAt === null) {
      skip("entry or exit time not recognized");
      continue;
    }
    exitAt = refineExit(entryAt, exitAt, parseDuration(at(cells, c.duration)));
    let entrySide = parseSide(at(cells, c.side));
    if (entrySide === null && c.side !== undefined && c.side < 0 && qty < 0) entrySide = "sell";
    if (entrySide === null) {
      skip("entry side (C/V) missing: cannot tell a long from a short");
      continue;
    }
    let entryPrice: number | null;
    let exitPrice: number | null;
    if ((c.entryPrice ?? -1) >= 0 && (c.exitPrice ?? -1) >= 0) {
      entryPrice = parseNumber(at(cells, c.entryPrice), decimal);
      exitPrice = parseNumber(at(cells, c.exitPrice), decimal);
    } else {
      const buy = parseNumber(at(cells, c.buyPrice), decimal);
      const sell = parseNumber(at(cells, c.sellPrice), decimal);
      entryPrice = entrySide === "buy" ? buy : sell;
      exitPrice = entrySide === "buy" ? sell : buy;
    }
    if (entryPrice === null || exitPrice === null || entryPrice <= 0 || exitPrice <= 0) {
      skip("entry or exit price missing (position still open?)");
      continue;
    }
    const quantity = Math.abs(qty);
    const result = parseNumber(at(cells, c.reportedResult), decimal);
    if (result !== null) {
      reported.push({
        symbol,
        direction: entrySide === "buy" ? "long" : "short",
        quantity,
        entryPrice,
        exitPrice,
        entryAt,
        exitAt,
        result,
      });
    }
    const half = fee / 2;
    fills.push({
      symbol,
      side: entrySide,
      quantity,
      price: entryPrice,
      ...(half > 0 ? { fee: half } : {}),
      executedAt: entryAt,
    });
    fills.push({
      symbol,
      side: entrySide === "buy" ? "sell" : "buy",
      quantity,
      price: exitPrice,
      ...(half > 0 ? { fee: half } : {}),
      executedAt: exitAt,
    });
  }
  // Round-trip rows push their fills in pairs (entry, exit).
  if (layout.layout === "round-trips") separateOperations(fills);

  return {
    layout: layout.layout,
    fills,
    reported,
    skipped,
    columns,
    delimiter,
    decimal,
    contentHash,
  };
}
