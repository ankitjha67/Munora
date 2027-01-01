import { useId } from 'react'
import { Area, AreaChart, CartesianGrid, PieChart, Pie, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { fmtDay, fmtDayShort, fmtMoney, fmtPct } from '../lib/format'
import type { RankRow } from '../lib/selectors'
import { monthLabel } from '../lib/dates'

export const chartTooltipStyle = {
  borderRadius: 10,
  border: '1px solid var(--border)',
  background: 'var(--card)',
  color: 'var(--ink)',
  fontSize: 12,
  boxShadow: 'var(--shadow-lg)',
} as const

/** Recharts tooltip values can be number | string | array | undefined, coerce to number. */
export type TooltipValue = number | string | readonly (number | string)[] | undefined
export type TooltipName = number | string | undefined
export const tv = (v: TooltipValue): number => Number(Array.isArray(v) ? (v[0] ?? 0) : (v ?? 0))

/** Donut with center total. */
export function Donut({ rows, total, size = 240, onSliceClick }: { rows: RankRow[]; total: number; size?: number; onSliceClick?: (row: RankRow) => void }) {
  // A slice cannot be negative: a row whose refunds beat its spending is left out of
  // the ring. It still counts in the total and stays in the list beside the chart.
  const data = rows.filter((r) => r.amount > 0).map((r) => ({ ...r, value: r.amount }))
  return (
    <div style={{ width: size, height: size, position: 'relative', flexShrink: 0 }}>
      <ResponsiveContainer>
        <PieChart>
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius="68%"
            outerRadius="100%"
            paddingAngle={1.5}
            strokeWidth={0}
            onClick={(entry) => {
              const row = rows.find((r) => r.key === (entry as unknown as RankRow).key)
              if (row) onSliceClick?.(row)
            }}
          >
            {data.map((d) => (
              <Cell key={d.key} fill={d.color} style={{ cursor: onSliceClick ? 'pointer' : 'default', outline: 'none' }} />
            ))}
          </Pie>
          <Tooltip
            contentStyle={chartTooltipStyle}
            formatter={(value: TooltipValue, name: TooltipName, item: { payload?: { share?: number } }) => [
              `${fmtMoney(tv(value))} · ${fmtPct(item?.payload?.share ?? tv(value) / (total || 1))}`,
              String(name ?? ''),
            ]}
          />
        </PieChart>
      </ResponsiveContainer>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'grid',
          placeItems: 'center',
          pointerEvents: 'none',
          textAlign: 'center',
        }}
      >
        <div>
          <div style={{ fontSize: 11, color: 'var(--ink-3)', fontWeight: 600 }}>Total</div>
          <div style={{ fontSize: 19, fontWeight: 650, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(total, 0)}</div>
        </div>
      </div>
    </div>
  )
}

/** Plain axis numbers for a price or a rate: no currency sign, sensible precision at any size. */
function axisNumber(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  if (a >= 1e4) return `${(v / 1e3).toFixed(0)}k`
  if (a >= 100) return v.toFixed(0)
  if (a >= 1) return v.toFixed(2)
  return a === 0 ? '0' : v.toPrecision(3)
}

/**
 * One series over dated points: a price history or an exchange rate.
 * `daily` shows day-and-month ticks (short ranges); otherwise month-and-year.
 */
export function SeriesChart({
  points,
  label,
  formatValue,
  daily,
  height = 240,
}: {
  points: { date: string; value: number }[]
  label: string
  formatValue: (n: number) => string
  daily: boolean
  height?: number
}) {
  // Gradient ids are document-wide; two charts on one page must not share one.
  const gradient = `series-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  return (
    <div style={{ width: '100%', height }}>
      <ResponsiveContainer>
        <AreaChart data={points} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#E8590C" stopOpacity={0.22} />
              <stop offset="100%" stopColor="#E8590C" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--border-soft)" />
          <XAxis dataKey="date" tickFormatter={(d: string) => (daily ? fmtDayShort(d) : monthLabel(d.slice(0, 7), true))} tickLine={false} axisLine={false} minTickGap={48} />
          <YAxis tickFormatter={axisNumber} tickLine={false} axisLine={false} width={58} domain={['auto', 'auto']} />
          <Tooltip contentStyle={chartTooltipStyle} labelFormatter={(d) => fmtDay(String(d))} formatter={(v: TooltipValue) => [formatValue(tv(v)), label]} />
          <Area dataKey="value" stroke="#E8590C" strokeWidth={2} fill={`url(#${gradient})`} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}
