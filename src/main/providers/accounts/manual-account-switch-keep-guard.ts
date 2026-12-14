import type { AutomaticAccountSwitchProvider } from '../../../shared/settings/host-owned-settings'

/** In-memory exemption binding Keep/unanswered-Ask to an exact live native-chat child fence.
 *  Never persisted: an intentional relaunch or new child gets a new fence and follows selection. */
export class KeptAccountChildGuard {
  private readonly keptFenceBySessionId = new Map<string, number>()

  keep(sessionId: string, fence: number): void {
    this.keptFenceBySessionId.set(sessionId, fence)
  }

  release(sessionId: string): void {
    this.keptFenceBySessionId.delete(sessionId)
  }

  isKept(sessionId: string, fence: number): boolean {
    return this.keptFenceBySessionId.get(sessionId) === fence
  }

  pruneClosed(liveSessionIds: ReadonlySet<string>): void {
    for (const sessionId of this.keptFenceBySessionId.keys()) {
      if (!liveSessionIds.has(sessionId)) {
        this.keptFenceBySessionId.delete(sessionId)
      }
    }
  }

  clear(): void {
    this.keptFenceBySessionId.clear()
  }
}

export const manualAccountSwitchKeepGuard = new KeptAccountChildGuard()

const stagedSelectionsInFlight = new Map<AutomaticAccountSwitchProvider, number>()

/** Runs `task` while suppressing legacy background account-switch chat listeners for `provider`
 *  so staged manual selections own Keep/Ask/Move without premature background release. */
export async function withStagedManualAccountSwitch<T>(
  provider: AutomaticAccountSwitchProvider,
  task: () => Promise<T>
): Promise<T> {
  stagedSelectionsInFlight.set(provider, (stagedSelectionsInFlight.get(provider) ?? 0) + 1)
  try {
    return await task()
  } finally {
    const remaining = (stagedSelectionsInFlight.get(provider) ?? 1) - 1
    if (remaining <= 0) {
      stagedSelectionsInFlight.delete(provider)
    } else {
      stagedSelectionsInFlight.set(provider, remaining)
    }
  }
}

export function isStagedManualAccountSwitchActive(
  provider: AutomaticAccountSwitchProvider
): boolean {
  return (stagedSelectionsInFlight.get(provider) ?? 0) > 0
}
