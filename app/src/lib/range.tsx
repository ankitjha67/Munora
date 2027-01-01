import { createContext, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { DateRange, PresetId } from './dates'
import { canShiftForward, normalizeRange, presetRange, shiftRange } from './dates'
import { useStoreCtx } from './store'
import { useToday } from './hooks'
import { historyStart } from './selectors'

interface RangeContextValue {
  range: DateRange
  preset: PresetId
  /** False when the next period would lie entirely in the future. */
  canNext: boolean
  setPreset(p: PresetId): void
  setCustom(range: DateRange): void
  shift(dir: -1 | 1): void
}

const Ctx = createContext<RangeContextValue | null>(null)

export function RangeProvider({ children }: { children: ReactNode }) {
  const { store } = useStoreCtx()
  // Presets are relative to today, so they must move when the date does: a desktop
  // app is often left open across midnight and month ends.
  const today = useToday()
  const minDate = useMemo(() => (store ? historyStart(store) : undefined), [store])

  const [preset, setPresetState] = useState<PresetId>('ytd')
  const [custom, setCustomState] = useState<DateRange | null>(null)

  const range = useMemo(() => {
    const r = preset === 'custom' && custom ? custom : presetRange(preset, minDate)
    return normalizeRange(r, today)
  }, [preset, custom, minDate, today])

  const value: RangeContextValue = useMemo(() => {
    const canNext = canShiftForward(range, today)
    return {
      range,
      preset,
      canNext,
      setPreset: (p) => {
        setPresetState(p)
        if (p !== 'custom') setCustomState(null)
      },
      setCustom: (r) => {
        setPresetState('custom')
        setCustomState(normalizeRange(r, today))
      },
      shift: (dir) => {
        if (dir === 1 && !canNext) return
        setCustomState(normalizeRange(shiftRange(range, dir), today))
        setPresetState('custom')
      },
    }
  }, [range, preset, today])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useRange(): RangeContextValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useRange outside provider')
  return v
}
