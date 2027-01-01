// Financial-independence projection math. Pure helpers; the page supplies numbers
// pulled from the selectors.
//
// Everything here is in today's money. The return is a real one (after inflation), so
// the target does not need to be grown: a number reached in real terms buys what it
// buys today.

export interface FireInputs {
  /** What the household expects to spend in a year once independent. */
  annualExpenses: number
  annualIncome: number
  /**
   * What is actually being set aside each year. This is income less what is spent
   * now, which is not the same as income less the planned spending above: someone
   * planning to live on less later is not saving the difference today.
   */
  annualSavings: number
  /** Assets that compound and can be drawn on (property is left out). */
  investable: number
  withdrawalRate: number // e.g. 0.04
  realReturn: number // annual return after inflation, e.g. 0.05
  currentAge?: number
}

export type FireStatus =
  /** No spending figure yet, so there is no target to measure against. */
  | 'no-spending'
  | 'reached'
  | 'on-track'
  /** Not reached within a century at the current saving and return. */
  | 'out-of-reach'

export interface FireResult {
  status: FireStatus
  /** The pot that supports the spending at the withdrawal rate. 0 when unknown. */
  fireNumber: number
  /** Investable assets as a fraction of the target, 0..1. */
  progress: number
  annualSavings: number
  savingsRate: number // 0..1
  yearsToFire: number | null
  targetAge: number | null
}

export const DEFAULT_WITHDRAWAL_RATE = 0.04
export const DEFAULT_REAL_RETURN = 0.05

export function fireNumber(annualExpenses: number, withdrawalRate: number): number {
  const wr = withdrawalRate > 0 ? withdrawalRate : DEFAULT_WITHDRAWAL_RATE
  return annualExpenses / wr
}

/** Years for `investable` growing at `realReturn` plus `annualSavings` to reach target. */
export function yearsToTarget(investable: number, annualSavings: number, realReturn: number, target: number): number | null {
  if (investable >= target) return 0
  if (annualSavings <= 0 && realReturn <= 0) return null
  let bal = investable
  for (let y = 1; y <= 100; y++) {
    bal = bal * (1 + realReturn) + annualSavings
    if (bal >= target) return y
  }
  return null
}

export function computeFire(i: FireInputs): FireResult {
  const annualSavings = Math.max(0, i.annualSavings)
  const savingsRate = i.annualIncome > 0 ? Math.min(1, annualSavings / i.annualIncome) : 0
  // Without a spending figure the target would be zero and anyone would count as
  // "there already", which is the opposite of what an empty ledger means.
  if (!(i.annualExpenses > 0)) {
    return { status: 'no-spending', fireNumber: 0, progress: 0, annualSavings, savingsRate, yearsToFire: null, targetAge: null }
  }
  const target = fireNumber(i.annualExpenses, i.withdrawalRate)
  const years = yearsToTarget(i.investable, annualSavings, i.realReturn, target)
  return {
    status: years === 0 ? 'reached' : years === null ? 'out-of-reach' : 'on-track',
    fireNumber: target,
    // Measured on the same assets the projection grows, so the bar and the years agree.
    progress: Math.max(0, Math.min(1, i.investable / target)),
    annualSavings,
    savingsRate,
    yearsToFire: years,
    targetAge: years !== null && i.currentAge ? i.currentAge + years : null,
  }
}

/** Projected investable assets for charting, one point per year for `years` years. */
export function projectSeries(investable: number, annualSavings: number, realReturn: number, years: number): { year: number; value: number }[] {
  const out: { year: number; value: number }[] = [{ year: 0, value: Math.round(investable) }]
  let bal = investable
  for (let y = 1; y <= years; y++) {
    bal = bal * (1 + realReturn) + annualSavings
    out.push({ year: y, value: Math.round(bal) })
  }
  return out
}
