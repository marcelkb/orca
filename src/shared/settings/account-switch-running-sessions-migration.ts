import type { AccountSwitchRunningSessionsPreference } from '../agent-accounts/manual-account-switch-types'

function isNewPreference(value: unknown): value is AccountSwitchRunningSessionsPreference {
  return value === 'ask' || value === 'move' || value === 'keep'
}

type LegacyMapped = 'move' | 'keep' | 'ask'

function mapLegacyValue(value: unknown): LegacyMapped {
  if (value === 'restart') {
    return 'move'
  }
  if (value === 'keep') {
    return 'keep'
  }
  return 'ask'
}

/** Deterministic raw migration before defaults are applied:
 *  - A valid new `accountSwitchRunningSessions` key always wins, including explicit `ask`.
 *  - Otherwise preserve a single or agreed legacy choice (`restart` -> `move`, `keep` -> `keep`).
 *  - Conflicting choices, neither present, invalid values, old `ask`, or `choose` become `ask`. */
export function resolveAccountSwitchRunningSessions(
  raw: Readonly<Record<string, unknown>>
): AccountSwitchRunningSessionsPreference {
  const explicit = raw.accountSwitchRunningSessions
  if (isNewPreference(explicit)) {
    return explicit
  }
  const present: LegacyMapped[] = []
  if (raw.claudeAccountSwitchRunningSessions !== undefined) {
    present.push(mapLegacyValue(raw.claudeAccountSwitchRunningSessions))
  }
  if (raw.antigravityAccountSwitchRunningSessions !== undefined) {
    present.push(mapLegacyValue(raw.antigravityAccountSwitchRunningSessions))
  }
  if (present.length === 0) {
    return 'ask'
  }
  if (present.every((choice) => choice === 'move')) {
    return 'move'
  }
  if (present.every((choice) => choice === 'keep')) {
    return 'keep'
  }
  return 'ask'
}

/** Atomically writes the new host setting and retires both legacy per-agent keys. */
export function retireLegacyAccountSwitchSettingsPatch(
  value: AccountSwitchRunningSessionsPreference
): {
  accountSwitchRunningSessions: AccountSwitchRunningSessionsPreference
  claudeAccountSwitchRunningSessions: undefined
  antigravityAccountSwitchRunningSessions: undefined
} {
  return {
    accountSwitchRunningSessions: value,
    claudeAccountSwitchRunningSessions: undefined,
    antigravityAccountSwitchRunningSessions: undefined
  }
}
