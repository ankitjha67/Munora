// Money arithmetic helpers. Amounts are stored as plain numbers, so every place that
// rounds one for storage goes through here.

/**
 * Round to `decimals` places the way a person would: half away from zero on the
 * decimal value. `Math.round(n * 100) / 100` rounds the binary approximation instead,
 * so 1.005 becomes 1.00 and 2250.555 becomes 2250.55.
 */
export function roundMoney(n: number, decimals = 2): number {
  // Beyond 2^53 / 100 a double has no fractional digits left to round.
  if (!Number.isFinite(n) || Math.abs(n) >= 1e15) return n
  const abs = String(Math.abs(n))
  // Tiny values print in exponent notation (1e-7), which cannot take a second exponent.
  const rounded = abs.includes('e') ? Math.round(Math.abs(n) * 10 ** decimals) / 10 ** decimals : Number(`${Math.round(Number(`${abs}e${decimals}`))}e-${decimals}`)
  return n < 0 ? -rounded || 0 : rounded
}
