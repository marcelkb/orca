import type {
  ManualAccountSwitchBlockedReason,
  ManualAccountSwitchCounts
} from '../../../shared/agent-accounts/manual-account-switch-types'
import type { AutomaticAccountSwitchProvider } from '../../../shared/settings/host-owned-settings'
import type { DeferredPaneAccountMoveTracker } from '../../runtime/session-lifecycle/projection/deferred-pane-account-move'
import { moveSingleAgentPane } from '../../runtime/session-lifecycle/projection/single-pane-account-move'
import type {
  AutomaticSwitchTerminalAdapter,
  AutomaticSwitchTerminalPane
} from './automatic-switch-adapter'
import type { ManualAccountSwitchHandlerDeps } from './manual-account-switch-inventory'
import type { KeptAccountChildGuard } from './manual-account-switch-keep-guard'

export const ZERO_MANUAL_SWITCH_COUNTS: ManualAccountSwitchCounts = {
  chats: 0,
  terminals: 0,
  workers: 0
}

export type DeferredManualSwitchChat = {
  provider: AutomaticAccountSwitchProvider
  generation: string
  fence: number
  targetAccountId: string | null
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  ok: () => boolean,
  run: (item: T) => Promise<void>
) {
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length && ok()) {
        await run(items[i++]!)
      }
    })
  )
}

export async function executeManualSwitchMove(
  deps: Pick<ManualAccountSwitchHandlerDeps, 'paneMoveDeps' | 'holders' | 'releaseChatOffAccount'>,
  state: {
    keepGuard: KeptAccountChildGuard
    deferredPanes: DeferredPaneAccountMoveTracker
    deferredChats: Map<string, DeferredManualSwitchChat>
  },
  run: {
    provider: AutomaticAccountSwitchProvider
    generation: string
    targetAccountId: string | null
    chats: readonly { sessionId: string; fence: number; isWorker: boolean }[]
    panes: readonly { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[]
    terminal: AutomaticSwitchTerminalAdapter | undefined
    isCurrent: () => boolean
  }
) {
  const { provider, generation, targetAccountId, chats, panes, terminal, isCurrent } = run
  const moved: ManualAccountSwitchCounts = { ...ZERO_MANUAL_SWITCH_COUNTS }
  const deferred: ManualAccountSwitchCounts = { ...ZERO_MANUAL_SWITCH_COUNTS }
  const lateBlocked: ManualAccountSwitchBlockedReason[] = []
  const bump = (b: ManualAccountSwitchCounts, k: 'chats' | 'terminals', w: boolean) => {
    b[k] += 1
    if (w) {
      b.workers += 1
    }
  }
  await runBounded(chats, 8, isCurrent, async (chat) => {
    if (!isCurrent()) {
      return
    }
    state.keepGuard.release(chat.sessionId)
    const outcome = await deps.releaseChatOffAccount(chat.sessionId, isCurrent)
    if (!isCurrent()) {
      return
    }
    if (outcome === 'released') {
      bump(moved, 'chats', chat.isWorker)
    } else if (outcome === 'deferred') {
      state.deferredChats.set(chat.sessionId, {
        provider,
        generation,
        fence: chat.fence,
        targetAccountId
      })
      bump(deferred, 'chats', chat.isWorker)
    }
  })
  if (terminal) {
    await runBounded(panes, 4, isCurrent, async ({ pane, isWorker }) => {
      if (!isCurrent()) {
        return
      }
      const outcome = await moveSingleAgentPane(deps.paneMoveDeps, {
        provider,
        terminal,
        pane,
        targetAccount: targetAccountId,
        continueAfterLimit: false,
        holders: deps.holders,
        stillAllowed: isCurrent
      })
      if (!isCurrent()) {
        return
      }
      if (outcome.status === 'moved') {
        bump(moved, 'terminals', isWorker)
      } else if (outcome.status === 'deferred') {
        state.deferredPanes.defer({
          provider,
          paneKey: pane.paneKey,
          ptyId: pane.pty.ptyId,
          incarnationId: pane.pty.incarnationId ?? null,
          sessionId: pane.session!.id,
          targetAccount: targetAccountId,
          generation,
          continueAfterLimit: false,
          terminal
        })
        bump(deferred, 'terminals', isWorker)
      } else if (outcome.status === 'blocked') {
        lateBlocked.push(outcome.reason)
      }
    })
  }
  return { moved, deferred, lateBlocked }
}
