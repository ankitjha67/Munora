// Record ids: a short type prefix plus something unique (`txn_`, `acc_`, `hld_`).

let seq = 0

/**
 * A new id. The millisecond clock alone is not enough: an import creates thousands of
 * records in the same few milliseconds, and a purely random suffix then collides often
 * enough to matter (two transactions sharing an id are edited and deleted together).
 * A per-session counter makes ids unique within a run; the random tail keeps ids made
 * on different devices apart when a household merges backups.
 */
export function newId(prefix: string): string {
  seq = (seq + 1) % 1_679_616 // 36^4
  const random = Math.floor(Math.random() * 1_679_616)
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36).padStart(4, '0')}${random.toString(36).padStart(4, '0')}`
}
