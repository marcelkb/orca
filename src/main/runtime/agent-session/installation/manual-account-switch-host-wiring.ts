import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { AutomaticAccountSwitchProvider } from '../../../../shared/settings/host-owned-settings'
import type { AgentTransitionDetector } from '../../../agent-hooks/observations/agent-transition-detector'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type {
  AutomaticSwitchAdapter,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'
import {
  ManualAccountSwitchHandler,
  type LiveManualSwitchChat
} from '../../../providers/accounts/manual-account-switch-handler'
import type { AutomaticPaneMover } from '../../session-lifecycle/projection/automatic-pane-move'
import {
  isAgentPaneIdlePhase,
  moveSingleAgentPane,
  type SinglePaneAccountMoveDeps
} from '../../session-lifecycle/projection/single-pane-account-move'
import type { TerminalRunFactsRegister } from '../../terminal/lifecycle/terminal-run-facts'

const PROVIDER_CHAT_ALIASES: Readonly<Record<AutomaticAccountSwitchProvider, readonly string[]>> = {
  claude: ['claude'],
  codex: ['codex'],
  antigravity: ['antigravity'],
  opencode: ['opencode', 'opencode2'],
  devin: []
}

export function createHostManualAccountSwitchHandler(
  rt: {
    requireStore: () => {
      getSettings: () => Readonly<Record<string, unknown>>
      updateSettings?: (patch: Record<string, unknown>) => void
    }
    terminalRunFacts: Pick<
      TerminalRunFactsRegister,
      'readLastTypedInputAt' | 'readHeldMailNoticeAt' | 'readTypedInputRevision'
    >
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    agentTransitions: Pick<AgentTransitionDetector, 'subscribe' | 'phaseOf'>
  },
  adapters: ReadonlyMap<AutomaticSwitchProvider, AutomaticSwitchAdapter>,
  paneMover: AutomaticPaneMover,
  paneMoveDeps: SinglePaneAccountMoveDeps
): ManualAccountSwitchHandler {
  const deps = {
    readRawSettings: () => rt.requireStore().getSettings(),
    savePreference: (patch: Record<string, unknown>) => rt.requireStore().updateSettings?.(patch),
    adapters,
    paneMover,
    paneMoveDeps,
    terminalRunFacts: rt.terminalRunFacts,
    getAgentStatusRowsForPane: (paneKey: string) => rt.getAgentStatusRowsForPane(paneKey),
    agentTransitions: rt.agentTransitions
  }
  const enrichedPaneMoveDeps: SinglePaneAccountMoveDeps = {
    ...deps.paneMoveDeps,
    readStatusRow: (paneKey, agent) =>
      deps.getAgentStatusRowsForPane(paneKey).find((row) => row.agentType === agent) ?? null,
    readLastTypedInputAt: (ptyId) => deps.terminalRunFacts.readLastTypedInputAt(ptyId),
    readHeldMailNoticeAt: (ptyId) => deps.terminalRunFacts.readHeldMailNoticeAt(ptyId),
    readTypedInputRevision: (ptyId) => deps.terminalRunFacts.readTypedInputRevision(ptyId)
  }
  const handler = new ManualAccountSwitchHandler({
    readRawSettings: deps.readRawSettings,
    savePreference: (patch) => deps.savePreference(patch),
    terminalAdapter: (provider) => deps.adapters.get(provider)?.terminal,
    currentHostAccount: (provider) => deps.adapters.get(provider)?.terminal?.hostAccount() ?? null,
    paneMoveDeps: enrichedPaneMoveDeps,
    holders: deps.paneMover.holderStore,
    isWorkerPane: (paneKey) =>
      deps.getAgentStatusRowsForPane(paneKey).some((row) => Boolean(row.orchestration?.dispatchId)),
    isLimitedPane: (paneKey) => {
      const now = Date.now()
      return deps.getAgentStatusRowsForPane(paneKey).some((row) => {
        if (!row.agentType) {
          return false
        }
        const adapter = [...deps.adapters.values()].find((a) =>
          a.terminal?.agents.some((agent) => agent === row.agentType)
        )
        return Boolean(adapter?.terminal?.limit?.(row, now))
      })
    },
    listLiveOffAccountChats: async (provider, targetAccountId) => {
      const host = getStructuredAgentSessionHost()
      if (!host) {
        return []
      }
      const aliases = PROVIDER_CHAT_ALIASES[provider]
      const results: LiveManualSwitchChat[] = []
      for (const sessionId of host.loadedSessionIds()) {
        const agent = host.sessionAgent(sessionId)
        if (!agent || !aliases.includes(agent) || !host.agentRunning(sessionId)) {
          continue
        }
        const record = host.deps.store.getRecord(sessionId)
        const fence = record?.lease.runtimeFence
        if (fence === undefined) {
          continue
        }
        const launchedId =
          provider === 'antigravity'
            ? (host.reads.childAccountKey(sessionId) ?? record?.launchedAccount?.accountId ?? null)
            : (record?.launchedAccount?.accountId ?? null)
        // Skip chats already proven to be running on the target account.
        if (launchedId === targetAccountId) {
          continue
        }
        const isAlreadyLimited = Boolean(
          record?.usageLimitContinueCancel === undefined &&
          deps
            .getAgentStatusRowsForPane(sessionId)
            .some((row) => Boolean(deps.adapters.get(provider)?.terminal?.limit?.(row, Date.now())))
        )
        results.push({
          sessionId,
          fence,
          isWorker: host.deps.adapter.holdsDispatch?.(sessionId) === true,
          isAlreadyLimited
        })
      }
      return results
    },
    releaseChatOffAccount: async (sessionId, committed) => {
      const host = getStructuredAgentSessionHost()
      return host ? host.releaseOffAccount(sessionId, committed) : 'skipped'
    },
    isChatFenceLive: (sessionId, fence) => {
      const host = getStructuredAgentSessionHost()
      return Boolean(
        host &&
        host.agentRunning(sessionId) &&
        host.deps.store.getRecord(sessionId)?.lease.runtimeFence === fence
      )
    },
    recoverAlreadyLimitedChat: async (sessionId) => {
      const host = getStructuredAgentSessionHost()
      if (!host) {
        return false
      }
      const outcome = await host.releaseOffAccount(sessionId, () => true)
      return outcome === 'released'
    },
    recoverAlreadyLimitedPane: async (provider, terminal, pane, targetAccountId) => {
      const outcome = await moveSingleAgentPane(enrichedPaneMoveDeps, {
        provider,
        terminal,
        pane,
        targetAccount: targetAccountId,
        continueAfterLimit: true,
        holders: deps.paneMover.holderStore,
        stillAllowed: () => terminal.hostAccount() === targetAccountId
      })
      return outcome.status === 'moved'
    }
  })
  deps.agentTransitions.subscribe((change) => {
    const phase = change.kind === 'moved' ? change.to : change.phase
    if (isAgentPaneIdlePhase(phase)) {
      void handler.onPaneSafeEdge(change.paneKey)
      void handler.onChatSettled(change.paneKey)
    }
  })
  return handler
}
