/*
  Journal charts, hand-rolled SVG like the rest of the dashboard: the
  equity curve, the result per day, and one trade drawn over its bars with
  every fill marked. Gains and losses are told apart by sign and position
  as well as by hue, and every chart has a text summary next to it.
*/
import type { DayResult, EquityPoint, TripBar, JournalTrip } from "../lib/api";

export function fmtMoney(x: number | null, signed = false): string {
  if (x === null) return "—";
  const s = x.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return signed && x > 0 ? `+${s}` : s;
}

export function fmtPrice(x: number | null): string {
  if (x === null) return "—";
  return x.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
}

export function moneyTone(x: number | null): string {
  if (x === null || x === 0) return "text-muted-foreground";
  return x > 0 ? "text-success" : "text-destructive";
}

/** Cumulative net result trade by trade, with the zero line and the low point marked. */
export function EquityChart({ points }: { points: EquityPoint[] }) {
  if (points.length === 0) return null;
  const values = [0, ...points.map((p) => p.equity)];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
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
  const max = Math.max(...days.map((d) => Math.abs(d.net)), 1);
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

function clock(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: tz,
  }).format(new Date(ms));
}

/**
 * One trade over its bars: candles, a dashed line at the average entry and
 * one at the average exit, and a marker at every fill (▲ buy below its
 * price, ▼ sell above it) labelled with side, quantity and price.
 */
export function TradeChart({
  bars,
  trip,
  tz,
  tf,
}: {
  bars: TripBar[];
  trip: JournalTrip;
  tz: string;
  tf: string;
}) {
  if (bars.length === 0) return null;
  const tfMs = /^(\d+)m$/.test(tf) ? Number(tf.slice(0, -1)) * 60_000 : 60_000;
  const W = 760;
  const H = 280;
  const padL = 64;
  const padR = 12;
  const padT = 14;
  const padB = 24;
  const prices = [...bars.flatMap((b) => [b.high, b.low]), ...trip.legs.map((l) => l.price)];
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  const span = hi - lo || 1;
  const t0 = bars[0]?.ts ?? trip.entryTs;
  const t1 = (bars.at(-1)?.ts ?? trip.entryTs) + tfMs;
  const x = (ts: number) => padL + ((ts - t0) / (t1 - t0)) * (W - padL - padR);
  const y = (p: number) => padT + (1 - (p - lo) / span) * (H - padT - padB);
  const bw = Math.max(((W - padL - padR) / bars.length) * 0.65, 1);
  const ticks = 4;
  const timeTicks = 5;
  const lineAt = (p: number, color: string, label: string) => (
    <g>
      <line
        x1={padL}
        x2={W - padR}
        y1={y(p)}
        y2={y(p)}
        stroke={color}
        strokeDasharray="4 3"
        strokeWidth="1"
      />
      <text x={W - padR - 2} y={y(p) - 3} textAnchor="end" fontSize="10" fill={color}>
        {label} {fmtPrice(p)}
      </text>
    </g>
  );
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="block w-full font-mono"
      role="img"
      aria-label={`gráfico do trade ${trip.id}`}
    >
      {Array.from({ length: ticks + 1 }, (_, i) => {
        const p = lo + (span * i) / ticks;
        return (
          <g key={`p${i}`}>
            <line x1={padL} x2={W - padR} y1={y(p)} y2={y(p)} stroke="var(--chart-track)" />
            <text x={padL - 6} y={y(p) + 3} textAnchor="end" fontSize="9.5" fill="var(--faint)">
              {p.toLocaleString("pt-BR", { maximumFractionDigits: span > 20 ? 0 : 2 })}
            </text>
          </g>
        );
      })}
      {Array.from({ length: timeTicks }, (_, i) => {
        const ts = t0 + ((t1 - t0) * (i + 0.5)) / timeTicks;
        return (
          <text
            key={`t${i}`}
            x={x(ts)}
            y={H - 6}
            textAnchor="middle"
            fontSize="9.5"
            fill="var(--faint)"
          >
            {clock(ts, tz)}
          </text>
        );
      })}
      <rect
        x={x(trip.entryTs)}
        width={Math.max(x(trip.exitTs ?? t1) - x(trip.entryTs), 1)}
        y={padT}
        height={H - padT - padB}
        fill="var(--chart-1)"
        opacity="0.07"
      />
      {bars.map((b) => {
        const up = b.close >= b.open;
        const color = up ? "var(--success)" : "var(--destructive)";
        const cx = x(b.ts + tfMs / 2);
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
          </g>
        );
      })}
      {lineAt(trip.avgEntry, "var(--chart-1)", "entrada")}
      {trip.avgExit !== null ? lineAt(trip.avgExit, "var(--foreground)", "saída") : null}
      {trip.legs.map((l, i) => {
        const cx = x(l.tsMs);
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
            <text
              x={cx}
              y={buy ? cy + 24 : cy - 17}
              textAnchor="middle"
              fontSize="9.5"
              fill="var(--foreground)"
            >
              {buy ? "C" : "V"} {l.quantity} @ {fmtPrice(l.price)}
            </text>
            <title>{`${buy ? "Compra" : "Venda"} ${l.quantity} @ ${fmtPrice(l.price)} às ${clock(l.tsMs, tz)} (${l.role === "entry" ? "entrada" : "saída"})`}</title>
          </g>
        );
      })}
    </svg>
  );
}
