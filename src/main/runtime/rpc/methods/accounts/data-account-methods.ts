import {
  AddDataAccountParams,
  RemoveDataAccountParams,
  SelectDataAccountParams
} from '../../../../../shared/rpc-contract/accounts/accounts-params'
import { dismissAutomaticAccountSwitchCuts } from '../../../../../shared/settings/host-owned-settings'
import { getManagedDataAccountService } from '../../../../managed-data-accounts/service'
import { rpcInitiatorId } from './manual-account-switch-rpc'
import { defineMethod, notShared } from '../../core'

// OpenCode and Devin saved profiles.
export const DATA_ACCOUNT_METHODS = [
  defineMethod({
    name: 'accounts.listData',
    ...notShared('workspace'),
    params: null,
    handler: async (_, { runtime }) => runtime.getDataAccountsSnapshot()
  }),
  defineMethod({
    name: 'accounts.addDataFromHome',
    ...notShared('accounts-admin'),
    params: AddDataAccountParams,
    handler: async (params, { runtime, clientKind }) => {
      if (clientKind !== undefined) {
        throw new Error('Adding accounts is only available on the Orca host runtime.')
      }
      return runtime.addDataAccountFromHome(params.provider, params.sourceDataHome, params.label)
    }
  }),
  defineMethod({
    name: 'accounts.selectData',
    ...notShared('accounts-admin'),
    params: SelectDataAccountParams,
    handler: async (params, ctx) => {
      const { runtime } = ctx
      const before = params.manualSwitchMode
        ? getManagedDataAccountService().snapshot(params.provider).activeAccountId
        : null
      const state = await runtime.selectDataAccount(params.provider, params.accountId)
      let dismissed = false
      const dismissFloor = () => {
        if (dismissed) {
          return
        }
        dismissed = true
        const store = runtime.requireStore?.()
        const settings = store?.getSettings()
        if (settings) {
          store?.updateSettings?.(dismissAutomaticAccountSwitchCuts(settings, [params.provider]))
        }
      }
      if (!params.manualSwitchMode) {
        dismissFloor()
        return state
      }
      const acct = state.accounts.find((a) => a.id === state.activeAccountId)
      const manualSwitch = await runtime.getManualAccountSwitchHandler().handleCommittedSelection({
        provider: params.provider,
        previousAccountId: before,
        targetAccountId: state.activeAccountId,
        targetLabel: acct?.label ?? 'System default',
        mode: params.manualSwitchMode,
        initiatorId: rpcInitiatorId(ctx),
        beforeDismissLimitFloor: dismissFloor
      })
      // Ensure Devin and no-op selections still dismiss automatic-switch limit floors.
      dismissFloor()
      return { ...state, manualSwitch }
    }
  }),
  defineMethod({
    name: 'accounts.removeData',
    ...notShared('accounts-admin'),
    params: RemoveDataAccountParams,
    handler: async (params, { runtime }) =>
      runtime.removeDataAccount(params.provider, params.accountId)
  })
]
