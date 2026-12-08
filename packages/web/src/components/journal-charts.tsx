/*
  Journal charts, hand-rolled SVG like the rest of the dashboard: the
  equity curve, the result per day, and one trade drawn over its bars with
  every fill marked. Gains and losses are told apart by sign and position
  as well as by hue, and every chart has a text summary next to it.
*/
import { useMemo, useState } from "react";
import type { DayResult, EquityPoint, TripBar, JournalTrip } from "../lib/api";

// Formatters are built once: a table of a few thousand trades or a chart
// of a few thousand candles formats tens of thousands of values.
const MONEY = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const PRICE = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const INTEGER = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });

export function fmtMoney(x: number | null, signed = false): string {
  if (x === null) return "—";
  const s = MONEY.format(x);
  return signed && x > 0 ? `+${s}` : s;
}

export function fmtPrice(x: number | null): string {
  if (x === null) return "—";
  return PRICE.format(x);
}

/** Smallest and largest of many values (Math.min(...xs) overflows the stack on big arrays). */
function bounds(values: Iterable<number>): { lo: number; hi: number } {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return { lo, hi };
}

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();

/** A cached Intl.DateTimeFormat per locale, time zone and options. */
export function dateFormat(
  locale: string,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}|${timeZone}|${JSON.stringify(options)}`;
  let f = dateTimeFormats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { ...options, timeZone });
    dateTimeFormats.set(key, f);
  }
  return f;
}

export function moneyTone(x: number | null): string {
  if (x === null || x === 0) return "text-muted-foreground";
  return x > 0 ? "text-success" : "text-destructive";
}

/** Cumulative net result trade by trade, with the zero line and the low point marked. */
export function EquityChart({ points }: { points: EquityPoint[] }) {
  if (points.length === 0) return null;
  const values = [0, ...points.map((p) => p.equity)];
  const { lo, hi } = bounds(values);
  const span = hi - lo || 1;
  const W = 100;
  const H = 40;
  const x = (i: number) => (values.length === 1 ? 0 : (i / (values.length - 1)) * W);
  const y = (v: number) => H - ((v - lo) / span) * H;
  const path = values
    .map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(3)},${y(v).toFixed(3)}`)
    .join(" ");
  const area = `${path} L${W},${y(0)} L0,${y(0)} Z`;
  const last = points.at(-1)?.equity ?? 0;
  const color = last >= 0 ? "var(--success)" : "var(--destructive)";
  return (
    <div>
      <div className="relative">
        <svg
          viewBox={`0 -1 ${W} ${H + 2}`}
          preserveAspectRatio="none"
          className="block h-44 w-full"
          role="img"
          aria-label={`curva de resultado acumulado em ${points.length} trades, final ${fmtMoney(last)}`}
        >
          <path d={area} fill={color} opacity="0.08" />
          <line
            x1="0"
            x2={W}
            y1={y(0)}
            y2={y(0)}
            stroke="var(--border)"
            strokeDasharray="1 1"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={path}
            fill="none"
            stroke={color}
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
      <div className="stat mt-1.5 flex justify-between font-mono text-[11px] text-faint">
        <span>{points[0]?.tradeDate}</span>
        <span>
          máx {fmtMoney(hi)} · mín {fmtMoney(lo)} · {points.length} trades · final{" "}
          <span className={moneyTone(last)}>{fmtMoney(last, true)}</span>
        </span>
        <span>{points.at(-1)?.tradeDate}</span>
      </div>
    </div>
  );
}

/** Net result per trading day: bars above the line are gains, below are losses. */
export function DailyBars({ days }: { days: DayResult[] }) {
  if (days.length === 0) return null;
  const max = Math.max(bounds(days.map((d) => Math.abs(d.net))).hi, 1);
  const W = Math.max(days.length * 6, 100);
  const H = 40;
  const mid = H / 2;
  const green = days.filter((d) => d.net > 0).length;
  const red = days.filter((d) => d.net < 0).length;
  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="block h-24 w-full"
        role="img"
        aria-label={`${days.length} dias: ${green} positivos, ${red} negativos`}
      >
        <line
          x1="0"
          x2={W}
          y1={mid}
          y2={mid}
          stroke="var(--border)"
          vectorEffect="non-scaling-stroke"
        />
        {days.map((d, i) => {
          const h = Math.max((Math.abs(d.net) / max) * (mid - 1), d.net === 0 ? 0 : 0.6);
          return (
            <rect
              key={d.date}
              x={i * (W / days.length) + 0.6}
              width={Math.max(W / days.length - 1.2, 0.8)}
              y={d.net >= 0 ? mid - h : mid}
              height={h}
              fill={d.net >= 0 ? "var(--success)" : "var(--destructive)"}
              opacity="0.85"
            >
              <title>{`${d.date}: ${fmtMoney(d.net, true)} em ${d.trades} trade(s)`}</title>
            </rect>
          );
        })}
      </svg>
      <div className="stat mt-1.5 font-mono text-[11px] text-faint">
        {days.length} dias operados · {green} positivos · {red} negativos
      </div>
    </div>
  );
}

export function clock(ms: number, tz: string): string {
  return dateFormat("pt-BR", tz, { hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
}

function dayLabel(ms: number, tz: string): string {
  return dateFormat("pt-BR", tz, { day: "2-digit", month: "2-digit" }).format(ms);
}

function localDay(ms: number, tz: string): string {
  return dateFormat("sv-SE", tz, {}).format(ms);
}

/** 1m → 60 000, 5m → 300 000, 1h → 3 600 000. */
export function tfToMs(tf: string): number {
  const m = /^(\d+)(m|h|d)$/.exec(tf);
  if (!m) return 60_000;
  return Number(m[1]) * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000);
}

/** 1m → "1 min", 60m → "60 min", 1h → "1 h". */
export function tfLabel(tf: string): string {
  const m = /^(\d+)(m|h|d)$/.exec(tf);
  if (!m) return tf;
  return `${m[1]} ${m[2] === "m" ? "min" : m[2] === "h" ? "h" : "dia"}`;
}

/** Index of the last bar opening at or before `ts` (bars ascending), or -1. */
function barAt(bars: TripBar[], ts: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((bars[mid]?.ts ?? 0) <= ts) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export interface TradeChartLevels {
  /** Planned stop in points (from the trade's note). */
  stopPoints?: number | null;
}

/**
 * One trade over the market around it, at any bar size. The x axis is by
 * bar, not by clock, so nights and weekends take no room; a dashed line
 * marks each new day. Candles on top, volume below. Dashed lines at the
 * average entry and exit; dotted lines at the worst and best price reached
 * while in the trade (MAE / MFE) and at the planned stop when the note has
 * one; a marker at every fill (▲ buy below its price, ▼ sell above it).
 * Hovering shows the bar under the pointer.
 *
 * MAE and MFE come from the server, measured on the finest candles stored
 * for the trade (trip.excursionTf), not on the candles drawn here. They are
 * an upper bound: a candle that holds the entry or the exit counts whole,
 * so price from just before the entry or after the exit can be in them.
 */
export function TradeChart({
  bars,
  trip,
  tz,
  tf,
  levels = {},
}: {
  bars: TripBar[];
  trip: JournalTrip;
  tz: string;
  tf: string;
  levels?: TradeChartLevels;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const stopPoints = levels.stopPoints ?? null;
  // Everything but the hover line is drawn once per data change: moving the
  // pointer over a few thousand candles redraws only the overlay.
  const chart = useMemo(
    () => (bars.length === 0 ? null : drawTrade(bars, trip, tz, tf, stopPoints)),
    [bars, trip, tz, tf, stopPoints],
  );
  if (chart === null) return null;
  const { W, H, padL, padT, plotW, step, volTop, volH, xi } = chart;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const vx = ((e.clientX - rect.left) / rect.width) * W;
    const i = Math.floor((vx - padL) / step);
    setHover(i >= 0 && i < bars.length ? i : null);
  };
  const hb = hover !== null ? bars[hover] : undefined;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="block w-full touch-none font-mono"
      role="img"
      aria-label={`gráfico do trade ${trip.id} em candles de ${tfLabel(tf)}`}
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
    >
      {chart.layer}
      {hb && hover !== null ? (
        <g pointerEvents="none">
          <line
            x1={xi(hover)}
            x2={xi(hover)}
            y1={padT}
            y2={volTop + volH}
            stroke="var(--muted-foreground)"
            strokeWidth="0.75"
            strokeDasharray="2 2"
          />
          <rect
            x={padL + 2}
            y={padT - 14}
            width={plotW - 4}
            height={14}
            fill="var(--background)"
            opacity="0.85"
          />
          <text x={padL + 6} y={padT - 4} fontSize="10" fill="var(--foreground)">
            {`${dayLabel(hb.ts, tz)} ${clock(hb.ts, tz)} · A ${fmtPrice(hb.open)} · M ${fmtPrice(hb.high)} · m ${fmtPrice(hb.low)} · F ${fmtPrice(hb.close)} · ${(hb.close - hb.open >= 0 ? "+" : "") + fmtPrice(hb.close - hb.open)} · vol ${INTEGER.format(hb.volume)}`}
          </text>
        </g>
      ) : null}
    </svg>
  );
}

/** The trade chart's geometry and its static layer (everything but the hover overlay). */
function drawTrade(
  bars: TripBar[],
  trip: JournalTrip,
  tz: string,
  tf: string,
  stopPoints: number | null,
) {
  const tfMs = tfToMs(tf);
  const W = 760;
  const padL = 64;
  const padR = 12;
  const padT = 16;
  const priceH = 260;
  const gap = 8;
  const volH = 56;
  const axisH = 22;
  const H = padT + priceH + gap + volH + axisH;
  const plotW = W - padL - padR;
  const step = plotW / bars.length;
  const dir = trip.direction === "long" ? 1 : -1;
  const maePrice = trip.mae !== null ? trip.avgEntry - dir * trip.mae : null;
  const mfePrice = trip.mfe !== null ? trip.avgEntry + dir * trip.mfe : null;
  const stopPrice = stopPoints !== null && stopPoints > 0 ? trip.avgEntry - dir * stopPoints : null;
  function* prices() {
    for (const b of bars) {
      yield b.high;
      yield b.low;
    }
    for (const l of trip.legs) yield l.price;
    if (stopPrice !== null) yield stopPrice;
  }
  const { lo, hi } = bounds(prices());
  const margin = (hi - lo || 1) * 0.04;
  const pLo = lo - margin;
  const span = hi - lo + 2 * margin || 1;
  const y = (p: number) => padT + (1 - (p - pLo) / span) * priceH;
  const xi = (i: number) => padL + (i + 0.5) * step;
  /** Where a moment falls: inside its bar, proportionally; clamped to the chart. */
  const xt = (ts: number) => {
    const i = barAt(bars, ts);
    if (i < 0) return padL;
    const b = bars[i];
    const frac = b ? Math.min(Math.max((ts - b.ts) / tfMs, 0), 1) : 0.5;
    return Math.min(padL + (i + frac) * step, W - padR);
  };
  const bw = Math.max(step * 0.65, 1);
  const maxVol = Math.max(bounds(bars.map((b) => b.volume)).hi, 1);
  const volTop = padT + priceH + gap;

  // Day boundaries and time ticks (about 6, never crowded).
  const days = bars.map((b) => localDay(b.ts, tz));
  const multiDay = days[0] !== days.at(-1);
  const dayStarts: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    if (days[i] !== days[i - 1]) dayStarts.push(i);
  }
  const tickEvery = Math.max(1, Math.round(bars.length / 6));
  const ticks: number[] = [];
  for (let i = 0; i < bars.length; i += tickEvery) ticks.push(i);

  const priceTicks = 5;
  const tickFormat = span > 50 ? INTEGER : PRICE;
  // Horizontal levels: the line sits at its price; its label is nudged so
  // labels on the same side never overlap.
  type Level = { p: number; color: string; label: string; dash: string; side: "left" | "right" };
  const levelList: Level[] = [];
  if (maePrice !== null && trip.mae !== null && trip.mae > 0) {
    levelList.push({
      p: maePrice,
      color: "var(--destructive)",
      label: `MAE −${fmtPrice(trip.mae)} pts · ${fmtPrice(maePrice)}`,
      dash: "1 3",
      side: "left",
    });
  }
  if (mfePrice !== null && trip.mfe !== null && trip.mfe > 0) {
    levelList.push({
      p: mfePrice,
      color: "var(--success)",
      label: `MFE +${fmtPrice(trip.mfe)} pts · ${fmtPrice(mfePrice)}`,
      dash: "1 3",
      side: "left",
    });
  }
  if (stopPrice !== null) {
    levelList.push({
      p: stopPrice,
      color: "var(--warning)",
      label: `stop planejado ${fmtPrice(stopPrice)}`,
      dash: "6 3",
      side: "left",
    });
  }
  levelList.push({
    p: trip.avgEntry,
    color: "var(--chart-1)",
    label: `entrada ${fmtPrice(trip.avgEntry)}`,
    dash: "4 3",
    side: "right",
  });
  if (trip.avgExit !== null) {
    levelList.push({
      p: trip.avgExit,
      color: "var(--foreground)",
      label: `saída ${fmtPrice(trip.avgExit)}`,
      dash: "4 3",
      side: "right",
    });
  }
  const labelY = new Map<Level, number>();
  for (const side of ["left", "right"] as const) {
    const mine = levelList.filter((l) => l.side === side).sort((a, b) => y(a.p) - y(b.p));
    let last = -Infinity;
    for (const l of mine) {
      const want = Math.max(y(l.p) - 3, padT + 9, last + 11);
      labelY.set(l, Math.min(want, padT + priceH - 2));
      last = want;
    }
  }

  const entryX = xt(trip.entryTs);
  const exitX = xt(trip.exitTs ?? bars.at(-1)!.ts + tfMs);

  const layer = (
    <>
      {Array.from({ length: priceTicks + 1 }, (_, i) => {
        const p = pLo + (span * i) / priceTicks;
        return (
          <g key={`p${i}`}>
            <line x1={padL} x2={W - padR} y1={y(p)} y2={y(p)} stroke="var(--chart-track)" />
            <text x={padL - 6} y={y(p) + 3} textAnchor="end" fontSize="9.5" fill="var(--faint)">
              {tickFormat.format(p)}
            </text>
          </g>
        );
      })}
      {dayStarts.map((i) => (
        <g key={`d${i}`}>
          <line
            x1={padL + i * step}
            x2={padL + i * step}
            y1={padT}
            y2={volTop + volH}
            stroke="var(--border)"
            strokeDasharray="2 3"
          />
          <text x={padL + i * step + 3} y={padT + 9} fontSize="9" fill="var(--faint)">
            {dayLabel(bars[i]!.ts, tz)}
          </text>
        </g>
      ))}
      {ticks.map((i) => (
        <text
          key={`t${i}`}
          x={xi(i)}
          y={H - 6}
          textAnchor="middle"
          fontSize="9.5"
          fill="var(--faint)"
        >
          {multiDay ? `${dayLabel(bars[i]!.ts, tz)} ` : ""}
          {clock(bars[i]!.ts, tz)}
        </text>
      ))}
      <rect
        x={entryX}
        width={Math.max(exitX - entryX, 1.5)}
        y={padT}
        height={priceH}
        fill="var(--chart-1)"
        opacity="0.08"
      />
      {bars.map((b, i) => {
        const up = b.close >= b.open;
        const color = up ? "var(--success)" : "var(--destructive)";
        const cx = xi(i);
        const vh = (b.volume / maxVol) * volH;
        return (
          <g key={b.ts}>
            <line x1={cx} x2={cx} y1={y(b.high)} y2={y(b.low)} stroke={color} strokeWidth="1" />
            <rect
              x={cx - bw / 2}
              width={bw}
              y={y(Math.max(b.open, b.close))}
              height={Math.max(Math.abs(y(b.open) - y(b.close)), 0.8)}
              fill={color}
            />
            {b.volume > 0 ? (
              <rect
                x={cx - bw / 2}
                width={bw}
                y={volTop + volH - vh}
                height={vh}
                fill={color}
                opacity="0.35"
              />
            ) : null}
          </g>
        );
      })}
      <text x={padL - 6} y={volTop + 8} textAnchor="end" fontSize="9" fill="var(--faint)">
        vol
      </text>
      {levelList.map((l) => (
        <g key={l.label}>
          <line
            x1={padL}
            x2={W - padR}
            y1={y(l.p)}
            y2={y(l.p)}
            stroke={l.color}
            strokeDasharray={l.dash}
            strokeWidth="1"
          />
          <text
            x={l.side === "right" ? W - padR - 2 : padL + 4}
            y={labelY.get(l) ?? y(l.p) - 3}
            textAnchor={l.side === "right" ? "end" : "start"}
            fontSize="10"
            fill={l.color}
            stroke="var(--background)"
            strokeWidth="3"
            paintOrder="stroke"
          >
            {l.label}
          </text>
        </g>
      ))}
      {trip.legs.map((l, i) => {
        const cx = xt(l.tsMs);
        const cy = y(l.price);
        const buy = l.side === "buy";
        const tip = buy
          ? `${cx},${cy + 3} ${cx - 6},${cy + 13} ${cx + 6},${cy + 13}`
          : `${cx},${cy - 3} ${cx - 6},${cy - 13} ${cx + 6},${cy - 13}`;
        return (
          <g key={`${l.fillId}-${i}`}>
            <polygon
              points={tip}
              fill={buy ? "var(--success)" : "var(--destructive)"}
              stroke="var(--background)"
              strokeWidth="1"
            />
            <title>{`${buy ? "Compra" : "Venda"} ${l.quantity} @ ${fmtPrice(l.price)} às ${clock(l.tsMs, tz)} (${l.role === "entry" ? "entrada" : "saída"})`}</title>
          </g>
        );
      })}
    </>
  );
  return { W, H, padL, padT, plotW, step, volTop, volH, xi, layer };
}
