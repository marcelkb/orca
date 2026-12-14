import type {
  ManualAccountSwitchClientMode,
  ManualAccountSwitchResult
} from '../../../../../shared/agent-accounts/manual-account-switch-types'
import type { AutomaticAccountSwitchProvider } from '../../../../../shared/settings/host-owned-settings'
import { hostSelectionId } from '../../../../providers/accounts/host-account-mutation-queue'
import { withStagedManualAccountSwitch } from '../../../../providers/accounts/manual-account-switch-keep-guard'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { rpcCallerOperationKey } from '../../callers/rpc-caller-identity'
import type { RpcContext } from '../../core'

export function rpcInitiatorId(ctx: RpcContext): string {
  return ctx.caller ? rpcCallerOperationKey(ctx.caller) : (ctx.clientKind ?? 'local')
}

export async function runStagedManualAccountSelect<
  T extends { activeAccountId: string | null }
>(input: {
  ctx: RpcContext
  provider: AutomaticAccountSwitchProvider
  mode: ManualAccountSwitchClientMode
  previousAccountId: string | null
  select: () => Promise<T>
  resolveLabel: (state: T) => string
  beforeDismissLimitFloor?: () => void
}): Promise<T & { manualSwitch: ManualAccountSwitchResult }> {
  const { ctx, provider, mode, previousAccountId } = input
  const state = await withStagedManualAccountSwitch(provider, input.select)
  const manualSwitch = await ctx.runtime.getManualAccountSwitchHandler().handleCommittedSelection({
    provider,
    previousAccountId,
    targetAccountId: state.activeAccountId,
    targetLabel: input.resolveLabel(state),
    mode,
    initiatorId: rpcInitiatorId(ctx),
    ...(input.beforeDismissLimitFloor
      ? { beforeDismissLimitFloor: input.beforeDismissLimitFloor }
      : {})
  })
  return { ...state, manualSwitch }
}

export function answerManualAccountSwitchRpc(
  runtime: OrcaRuntimeService,
  params: Parameters<
    ReturnType<OrcaRuntimeService['getManualAccountSwitchHandler']>['answerRunningSessions']
  >[0],
  ctx: RpcContext
) {
  return runtime.getManualAccountSwitchHandler().answerRunningSessions(params, rpcInitiatorId(ctx))
}

const managedLabel = (
  accounts: readonly { id: string; displayName?: string; email?: string }[],
  activeId: string | null
): string => {
  const a = accounts.find((c) => c.id === activeId)
  return a?.displayName ?? a?.email ?? 'System default'
}

export async function selectClaudeAccountRpc(
  params: Parameters<OrcaRuntimeService['selectClaudeAccount']>[1] & {
    accountId: string | null
    manualSwitchMode?: ManualAccountSwitchClientMode
  },
  ctx: RpcContext
) {
  const { accountId, manualSwitchMode, ...options } = params
  if (!manualSwitchMode) {
    return ctx.runtime.selectClaudeAccount(accountId, options)
  }
  const before = hostSelectionId('claude', ctx.runtime.requireStore().getSettings())
  return runStagedManualAccountSelect({
    ctx,
    provider: 'claude',
    mode: manualSwitchMode,
    previousAccountId: before,
    select: () => ctx.runtime.selectClaudeAccount(accountId, { movesRunningSessions: true }),
    resolveLabel: (s) => managedLabel(s.accounts, s.activeAccountId)
  })
}

export async function selectCodexAccountRpc(
  params: { accountId: string | null; manualSwitchMode?: ManualAccountSwitchClientMode },
  ctx: RpcContext
) {
  if (!params.manualSwitchMode) {
    return ctx.runtime.selectCodexAccount(params.accountId)
  }
  const before = hostSelectionId('codex', ctx.runtime.requireStore().getSettings())
  return runStagedManualAccountSelect({
    ctx,
    provider: 'codex',
    mode: params.manualSwitchMode,
    previousAccountId: before,
    select: () => ctx.runtime.selectCodexAccount(params.accountId),
    resolveLabel: (s) => managedLabel(s.accounts, s.activeAccountId)
  })
}

export async function selectCodexForTargetRpc(
  params: {
    accountId: string | null
    target: Parameters<OrcaRuntimeService['selectCodexAccountForTarget']>[1]
    manualSwitchMode?: ManualAccountSwitchClientMode
  },
  ctx: RpcContext
) {
  if (!params.manualSwitchMode || params.target.runtime !== 'host') {
    return ctx.runtime.selectCodexAccountForTarget(params.accountId, params.target)
  }
  const before = hostSelectionId('codex', ctx.runtime.requireStore().getSettings())
  return runStagedManualAccountSelect({
    ctx,
    provider: 'codex',
    mode: params.manualSwitchMode,
    previousAccountId: before,
    select: () => ctx.runtime.selectCodexAccountForTarget(params.accountId, params.target),
    resolveLabel: (s) => managedLabel(s.accounts, s.activeAccountId)
  })
}
