import type {
  ManualAccountSwitchBlockedReason,
  ManualAccountSwitchClientMode,
  ManualAccountSwitchCounts
} from '../../../shared/agent-accounts/manual-account-switch-types'
import type { retireLegacyAccountSwitchSettingsPatch } from '../../../shared/settings/account-switch-running-sessions-migration'
import type { AutomaticAccountSwitchProvider } from '../../../shared/settings/host-owned-settings'
import type { OutgrownAccountReleaseOutcome } from '../../native-chat/agent-session-wire/recovery/structured-agent-session-outgrown-child'
import type { AutomaticPaneHolderStore } from '../../runtime/session-lifecycle/projection/automatic-pane-holders'
import type { DeferredPaneAccountMoveTracker } from '../../runtime/session-lifecycle/projection/deferred-pane-account-move'
import {
  classifyPaneForAccountMove,
  moveSingleAgentPane,
  type SinglePaneAccountMoveDeps,
  type SinglePaneMoveOutcome
} from '../../runtime/session-lifecycle/projection/single-pane-account-move'
import type {
  AutomaticSwitchTerminalAdapter,
  AutomaticSwitchTerminalPane
} from './automatic-switch-adapter'
import type { KeptAccountChildGuard } from './manual-account-switch-keep-guard'

export type LiveManualSwitchChat = {
  sessionId: string
  fence: number
  isWorker: boolean
  isAlreadyLimited: boolean
}

export type ManualAccountSwitchSelectionInput = {
  provider: AutomaticAccountSwitchProvider
  previousAccountId: string | null
  targetAccountId: string | null
  targetLabel: string
  mode: ManualAccountSwitchClientMode
  initiatorId: string
  beforeDismissLimitFloor?: () => void
}

export type ManualAccountSwitchHandlerDeps = {
  readRawSettings: () => Readonly<Record<string, unknown>>
  savePreference: (patch: ReturnType<typeof retireLegacyAccountSwitchSettingsPatch>) => void
  terminalAdapter: (
    provider: AutomaticAccountSwitchProvider
  ) => AutomaticSwitchTerminalAdapter | undefined
  currentHostAccount: (provider: AutomaticAccountSwitchProvider) => string | null
  paneMoveDeps: SinglePaneAccountMoveDeps
  holders?: AutomaticPaneHolderStore
  keepGuard?: KeptAccountChildGuard
  listLiveOffAccountChats: (
    provider: AutomaticAccountSwitchProvider,
    targetAccountId: string | null
  ) => Promise<readonly LiveManualSwitchChat[]>
  releaseChatOffAccount: (
    sessionId: string,
    committed: () => boolean
  ) => Promise<OutgrownAccountReleaseOutcome>
  isChatFenceLive: (sessionId: string, fence: number) => boolean
  isWorkerPane?: (paneKey: string) => boolean
  isLimitedPane?: (paneKey: string) => boolean
  recoverAlreadyLimitedChat?: (sessionId: string) => Promise<boolean>
  recoverAlreadyLimitedPane?: (
    provider: AutomaticAccountSwitchProvider,
    terminal: AutomaticSwitchTerminalAdapter,
    pane: AutomaticSwitchTerminalPane,
    targetAccountId: string | null
  ) => Promise<boolean>
  onLatePaneSettled?: (paneKey: string, outcome: SinglePaneMoveOutcome) => void
}

export type PendingManualSwitchAsk = {
  askId: string
  provider: AutomaticAccountSwitchProvider
  generation: string
  initiatorId: string
  targetAccountId: string | null
  chats: readonly { sessionId: string; fence: number; isWorker: boolean }[]
  panes: readonly {
    paneKey: string
    ptyId: string
    incarnationId: string | null
    sessionId: string
    isWorker: boolean
  }[]
}

export function buildPendingManualSwitchAsk(
  provider: AutomaticAccountSwitchProvider,
  generation: string,
  initiatorId: string,
  targetAccountId: string | null,
  chats: readonly LiveManualSwitchChat[],
  panes: readonly { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[]
): PendingManualSwitchAsk {
  return {
    askId: generation,
    provider,
    generation,
    initiatorId,
    targetAccountId,
    chats: chats.map(({ sessionId, fence, isWorker }) => ({ sessionId, fence, isWorker })),
    panes: panes.map(({ pane, isWorker }) => ({
      paneKey: pane.paneKey,
      ptyId: pane.pty.ptyId,
      incarnationId: pane.pty.incarnationId ?? null,
      sessionId: pane.session!.id,
      isWorker
    }))
  }
}

export function resolveLivePendingPanes(
  panes: PendingManualSwitchAsk['panes'],
  terminal: AutomaticSwitchTerminalAdapter | undefined
): { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[] {
  const livePanes: { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[] = []
  for (const ref of panes) {
    const current = terminal?.paneForKey?.(ref.paneKey) ?? null
    if (
      current &&
      current.pty.ptyId === ref.ptyId &&
      (current.pty.incarnationId ?? null) === ref.incarnationId &&
      current.session?.id === ref.sessionId
    ) {
      livePanes.push({ pane: current, isWorker: ref.isWorker })
    }
  }
  return livePanes
}

export const ZERO_MANUAL_SWITCH_COUNTS: ManualAccountSwitchCounts = {
  chats: 0,
  terminals: 0,
  workers: 0
}

export async function recoverAlreadyLimitedManualSessions(input: {
  provider: AutomaticAccountSwitchProvider
  targetAccountId: string | null
  limitedChats: readonly LiveManualSwitchChat[]
  limitedPanes: readonly AutomaticSwitchTerminalPane[]
  terminal: AutomaticSwitchTerminalAdapter | undefined
  keepGuard: KeptAccountChildGuard
  recoverChat?: ManualAccountSwitchHandlerDeps['recoverAlreadyLimitedChat']
  recoverPane?: ManualAccountSwitchHandlerDeps['recoverAlreadyLimitedPane']
}): Promise<number> {
  let moved = 0
  for (const chat of input.limitedChats) {
    input.keepGuard.release(chat.sessionId)
    if (await input.recoverChat?.(chat.sessionId).catch(() => false)) {
      moved += 1
    }
  }
  if (input.terminal) {
    for (const pane of input.limitedPanes) {
      if (
        await input
          .recoverPane?.(input.provider, input.terminal, pane, input.targetAccountId)
          .catch(() => false)
      ) {
        moved += 1
      }
    }
  }
  return moved
}

export async function collectManualSwitchPanes(input: {
  provider: AutomaticAccountSwitchProvider
  targetAccountId: string | null
  terminal: AutomaticSwitchTerminalAdapter | undefined
  holders?: AutomaticPaneHolderStore
  paneMoveDeps: SinglePaneAccountMoveDeps
  isWorkerPane?: (paneKey: string) => boolean
  isLimitedPane?: (paneKey: string) => boolean
}): Promise<{
  limitedPanes: AutomaticSwitchTerminalPane[]
  actionablePanes: { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[]
  blockedReasons: ManualAccountSwitchBlockedReason[]
}> {
  const { provider, targetAccountId, terminal, holders, paneMoveDeps } = input
  if (!terminal) {
    return { limitedPanes: [], actionablePanes: [], blockedReasons: [] }
  }
  const scanned = holders
    ? await holders.scan(provider, terminal, targetAccountId)
    : { panes: await terminal.panes(), snapshot: undefined }
  const limitedPanes: AutomaticSwitchTerminalPane[] = []
  const actionablePanes: { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[] = []
  const blockedReasons: ManualAccountSwitchBlockedReason[] = []
  const seenPaneKeys = new Set<string>()
  for (const pane of scanned.panes) {
    if (seenPaneKeys.has(pane.paneKey)) {
      continue
    }
    seenPaneKeys.add(pane.paneKey)
    const isShared = pane.session
      ? (scanned.snapshot?.holders.get(pane.session.id) ?? 0) > 1
      : false
    const cls = classifyPaneForAccountMove(pane, terminal, targetAccountId, paneMoveDeps, isShared)
    if (cls.kind === 'skipped') {
      continue
    }
    if (cls.kind === 'blocked') {
      blockedReasons.push(cls.reason)
      continue
    }
    if (input.isLimitedPane?.(pane.paneKey)) {
      limitedPanes.push(pane)
    } else {
      actionablePanes.push({ pane, isWorker: input.isWorkerPane?.(pane.paneKey) === true })
    }
  }
  return { limitedPanes, actionablePanes, blockedReasons }
}

export async function executeManualSwitchMove(input: {
  provider: AutomaticAccountSwitchProvider
  generation: string
  targetAccountId: string | null
  chats: readonly { sessionId: string; fence: number; isWorker: boolean }[]
  panes: readonly { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[]
  terminal: AutomaticSwitchTerminalAdapter | undefined
  paneMoveDeps: SinglePaneAccountMoveDeps
  holders?: AutomaticPaneHolderStore
  keepGuard: KeptAccountChildGuard
  deferredPanes: DeferredPaneAccountMoveTracker
  deferredChats: Map<
    string,
    { provider: AutomaticAccountSwitchProvider; generation: string; fence: number }
  >
  releaseChatOffAccount: (
    sessionId: string,
    committed: () => boolean
  ) => Promise<OutgrownAccountReleaseOutcome>
  isCurrent: () => boolean
}) {
  const { provider, generation, targetAccountId, chats, panes, terminal, isCurrent } = input
  const moved: ManualAccountSwitchCounts = { ...ZERO_MANUAL_SWITCH_COUNTS }
  const deferred: ManualAccountSwitchCounts = { ...ZERO_MANUAL_SWITCH_COUNTS }
  const lateBlocked: ManualAccountSwitchBlockedReason[] = []
  const bump = (
    bucket: ManualAccountSwitchCounts,
    kind: 'chats' | 'terminals',
    isWorker: boolean
  ) => {
    bucket[kind] += 1
    if (isWorker) {
      bucket.workers += 1
    }
  }
  await Promise.all(
    chats.map(async (chat) => {
      input.keepGuard.release(chat.sessionId)
      const outcome = await input.releaseChatOffAccount(chat.sessionId, isCurrent)
      if (outcome === 'released') {
        bump(moved, 'chats', chat.isWorker)
      } else if (outcome === 'deferred') {
        input.deferredChats.set(chat.sessionId, { provider, generation, fence: chat.fence })
        bump(deferred, 'chats', chat.isWorker)
      }
    })
  )
  if (terminal) {
    await Promise.all(
      panes.map(async ({ pane, isWorker }) => {
        const outcome = await moveSingleAgentPane(input.paneMoveDeps, {
          provider,
          terminal,
          pane,
          targetAccount: targetAccountId,
          continueAfterLimit: false,
          holders: input.holders,
          stillAllowed: isCurrent
        })
        if (outcome.status === 'moved') {
          bump(moved, 'terminals', isWorker)
        } else if (outcome.status === 'deferred') {
          input.deferredPanes.defer({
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
    )
  }
  return { moved, deferred, lateBlocked }
}
