import type {
  ManualAccountSwitchBlockedReason,
  ManualAccountSwitchClientMode
} from '../../../shared/agent-accounts/manual-account-switch-types'
import type { retireLegacyAccountSwitchSettingsPatch } from '../../../shared/settings/account-switch-running-sessions-migration'
import type { AutomaticAccountSwitchProvider } from '../../../shared/settings/host-owned-settings'
import type { OutgrownAccountReleaseOutcome } from '../../native-chat/agent-session-wire/recovery/structured-agent-session-outgrown-child'
import type { AutomaticPaneHolderStore } from '../../runtime/session-lifecycle/projection/automatic-pane-holders'
import {
  classifyPaneForAccountMove,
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

export function emptyManualSwitchResult(
  provider: AutomaticAccountSwitchProvider,
  generation: string,
  targetAccountId: string | null,
  targetLabel: string
) {
  return {
    decision: 'none' as const,
    provider,
    generation,
    targetAccountId,
    targetLabel,
    counts: { chats: 0, terminals: 0, workers: 0 },
    blocked: [],
    limitedMoved: 0,
    keptCount: 0
  }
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

export const resolveLivePendingPanes = (
  panes: PendingManualSwitchAsk['panes'],
  terminal: AutomaticSwitchTerminalAdapter | undefined
) =>
  panes.flatMap((ref) => {
    const cur = terminal?.paneForKey?.(ref.paneKey)
    return cur &&
      cur.pty.ptyId === ref.ptyId &&
      (cur.pty.incarnationId ?? null) === ref.incarnationId &&
      cur.session?.id === ref.sessionId
      ? [{ pane: cur, isWorker: ref.isWorker }]
      : []
  })

export async function recoverAlreadyLimitedManualSessions(
  provider: AutomaticAccountSwitchProvider,
  targetAccountId: string | null,
  limitedChats: readonly LiveManualSwitchChat[],
  limitedPanes: readonly AutomaticSwitchTerminalPane[],
  terminal: AutomaticSwitchTerminalAdapter | undefined,
  keepGuard: KeptAccountChildGuard,
  recoverChat?: ManualAccountSwitchHandlerDeps['recoverAlreadyLimitedChat'],
  recoverPane?: ManualAccountSwitchHandlerDeps['recoverAlreadyLimitedPane']
): Promise<number> {
  let moved = 0
  for (const chat of limitedChats) {
    keepGuard.release(chat.sessionId)
    if (await recoverChat?.(chat.sessionId).catch(() => false)) {
      moved += 1
    }
  }
  if (terminal) {
    for (const pane of limitedPanes) {
      if (await recoverPane?.(provider, terminal, pane, targetAccountId).catch(() => false)) {
        moved += 1
      }
    }
  }
  return moved
}

export async function collectManualSwitchPanes(
  provider: AutomaticAccountSwitchProvider,
  targetAccountId: string | null,
  terminal: AutomaticSwitchTerminalAdapter | undefined,
  deps: Pick<
    ManualAccountSwitchHandlerDeps,
    'holders' | 'paneMoveDeps' | 'isWorkerPane' | 'isLimitedPane'
  >
) {
  if (!terminal) {
    return {
      limitedPanes: [],
      actionablePanes: [],
      blockedReasons: [] as ManualAccountSwitchBlockedReason[]
    }
  }
  const scanned = deps.holders
    ? await deps.holders.scan(provider, terminal, targetAccountId)
    : { panes: await terminal.panes(), snapshot: undefined }
  const limitedPanes: AutomaticSwitchTerminalPane[] = []
  const actionablePanes: { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[] = []
  const blockedReasons: ManualAccountSwitchBlockedReason[] = []
  const seen = new Set<string>()
  for (const pane of scanned.panes) {
    if (seen.has(pane.paneKey)) {
      continue
    }
    seen.add(pane.paneKey)
    const isShared = pane.session
      ? (scanned.snapshot?.holders.get(pane.session.id) ?? 0) > 1
      : false
    const cls = classifyPaneForAccountMove(
      pane,
      terminal,
      targetAccountId,
      deps.paneMoveDeps,
      isShared
    )
    if (cls.kind === 'blocked') {
      blockedReasons.push(cls.reason)
    } else if (cls.kind !== 'skipped') {
      if (deps.isLimitedPane?.(pane.paneKey)) {
        limitedPanes.push(pane)
      } else {
        actionablePanes.push({ pane, isWorker: deps.isWorkerPane?.(pane.paneKey) === true })
      }
    }
  }
  return { limitedPanes, actionablePanes, blockedReasons }
}
