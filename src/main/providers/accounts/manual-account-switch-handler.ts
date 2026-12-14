import {
  groupManualAccountSwitchBlocked,
  type ManualAccountSwitchAnswerParams,
  type ManualAccountSwitchAnswerResult,
  type ManualAccountSwitchCounts,
  type ManualAccountSwitchResult
} from '../../../shared/agent-accounts/manual-account-switch-types'
import {
  resolveAccountSwitchRunningSessions,
  retireLegacyAccountSwitchSettingsPatch
} from '../../../shared/settings/account-switch-running-sessions-migration'
import type { AutomaticAccountSwitchProvider } from '../../../shared/settings/host-owned-settings'
import { DeferredPaneAccountMoveTracker } from '../../runtime/session-lifecycle/projection/deferred-pane-account-move'
import type { SinglePaneMoveOutcome } from '../../runtime/session-lifecycle/projection/single-pane-account-move'
import type { AutomaticSwitchTerminalPane } from './automatic-switch-adapter'
import {
  executeManualSwitchMove,
  ZERO_MANUAL_SWITCH_COUNTS,
  type DeferredManualSwitchChat
} from './manual-account-switch-execute'
import {
  buildPendingManualSwitchAsk,
  collectManualSwitchPanes,
  emptyManualSwitchResult,
  recoverAlreadyLimitedManualSessions,
  resolveLivePendingPanes,
  type LiveManualSwitchChat,
  type ManualAccountSwitchHandlerDeps,
  type ManualAccountSwitchSelectionInput,
  type PendingManualSwitchAsk
} from './manual-account-switch-inventory'
import {
  manualAccountSwitchKeepGuard,
  type KeptAccountChildGuard
} from './manual-account-switch-keep-guard'

export type {
  LiveManualSwitchChat,
  ManualAccountSwitchHandlerDeps,
  ManualAccountSwitchSelectionInput
}

const toManagedProvider = (p: string): AutomaticAccountSwitchProvider =>
  p === 'opencode2' ? 'opencode' : (p as AutomaticAccountSwitchProvider)

export class ManualAccountSwitchHandler {
  private seq = 0
  private readonly generationByProvider = new Map<AutomaticAccountSwitchProvider, string>()
  private readonly pendingByProvider = new Map<
    AutomaticAccountSwitchProvider,
    PendingManualSwitchAsk
  >()
  private readonly deferredChats = new Map<string, DeferredManualSwitchChat>()
  private readonly keepGuard: KeptAccountChildGuard
  private readonly deferredPanes: DeferredPaneAccountMoveTracker

  constructor(private readonly deps: ManualAccountSwitchHandlerDeps) {
    this.keepGuard = deps.keepGuard ?? manualAccountSwitchKeepGuard
    this.deferredPanes = new DeferredPaneAccountMoveTracker(deps.paneMoveDeps, {
      holders: deps.holders,
      isGenerationCurrent: (p, gen) => this.isGenerationCurrent(toManagedProvider(p), gen),
      onSettled: (entry, outcome) => deps.onLatePaneSettled?.(entry.paneKey, outcome)
    })
  }

  isGenerationCurrent = (provider: AutomaticAccountSwitchProvider, generation: string): boolean =>
    this.generationByProvider.get(provider) === generation

  onClientDisconnected(initiatorId: string): void {
    for (const [provider, pending] of this.pendingByProvider) {
      if (pending.initiatorId === initiatorId) {
        this.pendingByProvider.delete(provider)
      }
    }
  }

  notePtyExited = (ptyId: string): void => this.deferredPanes.notePtyExited(ptyId)
  noteChatClosed = (sessionId: string): void => {
    this.keepGuard.release(sessionId)
    this.deferredChats.delete(sessionId)
  }
  onPaneSafeEdge = (paneKey: string): Promise<SinglePaneMoveOutcome | null> =>
    this.deferredPanes.onPaneSafeEdge(paneKey)

  async onChatSettled(sessionId: string): Promise<void> {
    const entry = this.deferredChats.get(sessionId)
    if (!entry) {
      return
    }
    const isCurrent = () =>
      this.isGenerationCurrent(entry.provider, entry.generation) &&
      this.deps.currentHostAccount(entry.provider) === entry.targetAccountId
    if (!isCurrent() || !this.deps.isChatFenceLive(sessionId, entry.fence)) {
      this.deferredChats.delete(sessionId)
      return
    }
    const outcome = await this.deps.releaseChatOffAccount(sessionId, isCurrent)
    if (outcome !== 'deferred' && this.deferredChats.get(sessionId) === entry) {
      this.deferredChats.delete(sessionId)
    }
  }

  async handleCommittedSelection(
    input: ManualAccountSwitchSelectionInput
  ): Promise<ManualAccountSwitchResult> {
    const { provider, previousAccountId, targetAccountId, targetLabel, mode, initiatorId } = input
    const generation = `${provider}:${++this.seq}`
    const noop = () => emptyManualSwitchResult(provider, generation, targetAccountId, targetLabel)
    if (provider === 'devin' || previousAccountId === targetAccountId) {
      return noop()
    }
    this.supersedeProvider(provider, generation)
    const stillCurrent = () =>
      this.isGenerationCurrent(provider, generation) &&
      this.deps.currentHostAccount(provider) === targetAccountId
    const chats = await this.deps.listLiveOffAccountChats(provider, targetAccountId)
    if (!stillCurrent()) {
      return noop()
    }
    const terminal = this.deps.terminalAdapter(provider)
    const { limitedPanes, actionablePanes, blockedReasons } = await collectManualSwitchPanes(
      provider,
      targetAccountId,
      terminal,
      this.deps
    )
    if (!stillCurrent()) {
      return noop()
    }
    const limitedChats = chats.filter((c) => c.isAlreadyLimited)
    const normalChats = chats.filter((c) => !c.isAlreadyLimited)
    const limitedMoved = await recoverAlreadyLimitedManualSessions(
      provider,
      targetAccountId,
      limitedChats,
      limitedPanes,
      terminal,
      this.keepGuard,
      this.deps.recoverAlreadyLimitedChat,
      this.deps.recoverAlreadyLimitedPane
    )
    if (!stillCurrent()) {
      return noop()
    }
    input.beforeDismissLimitFloor?.()

    const counts: ManualAccountSwitchCounts = {
      chats: normalChats.length,
      terminals: actionablePanes.length,
      workers:
        normalChats.filter((c) => c.isWorker).length +
        actionablePanes.filter((p) => p.isWorker).length
    }
    const total = counts.chats + counts.terminals
    const blocked = groupManualAccountSwitchBlocked(blockedReasons)
    const base = { provider, generation, targetAccountId, targetLabel, counts, limitedMoved }
    const keepChats = () =>
      normalChats.forEach((c) => this.keepGuard.keep(c.sessionId, c.fence, provider))
    if (mode === 'cli') {
      keepChats()
      return {
        ...base,
        decision: total > 0 ? 'keep' : 'none',
        blocked,
        keptCount: total + blockedReasons.length
      }
    }
    if (total === 0) {
      return { ...base, decision: 'none', blocked, keptCount: blockedReasons.length }
    }
    const preference = resolveAccountSwitchRunningSessions(this.deps.readRawSettings())
    if (preference === 'keep' || (preference === 'ask' && mode !== 'interactive')) {
      keepChats()
      return { ...base, decision: 'keep', blocked, keptCount: total + blockedReasons.length }
    }
    if (preference === 'move') {
      const exec = await this.runMove(
        provider,
        generation,
        targetAccountId,
        normalChats,
        actionablePanes,
        terminal
      )
      return {
        ...base,
        decision: 'move',
        blocked: groupManualAccountSwitchBlocked([...blockedReasons, ...exec.lateBlocked]),
        keptCount: blockedReasons.length + exec.lateBlocked.length
      }
    }
    keepChats()
    this.pendingByProvider.set(
      provider,
      buildPendingManualSwitchAsk(
        provider,
        generation,
        initiatorId,
        targetAccountId,
        normalChats,
        actionablePanes
      )
    )
    return {
      ...base,
      decision: 'ask',
      blocked,
      keptCount: total + blockedReasons.length,
      askId: generation
    }
  }

  async answerRunningSessions(
    params: ManualAccountSwitchAnswerParams,
    initiatorId: string
  ): Promise<ManualAccountSwitchAnswerResult> {
    const pending = [...this.pendingByProvider.values()].find((p) => p.askId === params.askId)
    if (
      !pending ||
      pending.initiatorId !== initiatorId ||
      !this.isGenerationCurrent(pending.provider, pending.generation) ||
      this.deps.currentHostAccount(pending.provider) !== pending.targetAccountId
    ) {
      return {
        accepted: false,
        stale: true,
        moved: { ...ZERO_MANUAL_SWITCH_COUNTS },
        deferred: { ...ZERO_MANUAL_SWITCH_COUNTS },
        blocked: []
      }
    }
    this.pendingByProvider.delete(pending.provider)
    let preferenceSaved: boolean | undefined
    if (params.remember) {
      try {
        this.deps.savePreference(retireLegacyAccountSwitchSettingsPatch(params.action))
        preferenceSaved = true
      } catch {
        preferenceSaved = false
      }
    }
    const saved = preferenceSaved !== undefined ? { preferenceSaved } : {}
    if (params.action === 'keep') {
      return {
        accepted: true,
        moved: { ...ZERO_MANUAL_SWITCH_COUNTS },
        deferred: { ...ZERO_MANUAL_SWITCH_COUNTS },
        blocked: [],
        ...saved
      }
    }
    const terminal = this.deps.terminalAdapter(pending.provider)
    const exec = await this.runMove(
      pending.provider,
      pending.generation,
      pending.targetAccountId,
      pending.chats.filter((c) => this.deps.isChatFenceLive(c.sessionId, c.fence)),
      resolveLivePendingPanes(pending.panes, terminal),
      terminal
    )
    return {
      accepted: true,
      moved: exec.moved,
      deferred: exec.deferred,
      blocked: groupManualAccountSwitchBlocked(exec.lateBlocked),
      ...saved
    }
  }

  private runMove(
    provider: AutomaticAccountSwitchProvider,
    generation: string,
    targetAccountId: string | null,
    chats: readonly { sessionId: string; fence: number; isWorker: boolean }[],
    panes: readonly { pane: AutomaticSwitchTerminalPane; isWorker: boolean }[],
    terminal: ReturnType<ManualAccountSwitchHandlerDeps['terminalAdapter']>
  ) {
    return executeManualSwitchMove(
      this.deps,
      {
        keepGuard: this.keepGuard,
        deferredPanes: this.deferredPanes,
        deferredChats: this.deferredChats
      },
      {
        provider,
        generation,
        targetAccountId,
        chats,
        panes,
        terminal,
        isCurrent: () =>
          this.isGenerationCurrent(provider, generation) &&
          this.deps.currentHostAccount(provider) === targetAccountId
      }
    )
  }

  private supersedeProvider(provider: AutomaticAccountSwitchProvider, generation: string): void {
    this.generationByProvider.set(provider, generation)
    this.pendingByProvider.delete(provider)
    this.keepGuard.releaseProvider(provider)
    this.deferredPanes.supersede(provider, generation)
    for (const [id, e] of this.deferredChats) {
      if (e.provider === provider) {
        this.deferredChats.delete(id)
      }
    }
  }
}
