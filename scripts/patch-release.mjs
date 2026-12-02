const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

/** Only one forward patch step within the same major/minor is eligible. */
export function patchRelease(previous, current) {
  const before = STABLE_VERSION.exec(previous)
  const after = STABLE_VERSION.exec(current)
  if (!before || !after || before[1] !== after[1] || before[2] !== after[2] || Number(after[3]) !== Number(before[3]) + 1) return null
  return { tag: `v${current}`, version: current, series: `${after[1]}.${after[2]}` }
}
