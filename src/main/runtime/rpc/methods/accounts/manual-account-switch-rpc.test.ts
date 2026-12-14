import { expect, it, vi } from 'vitest'
import { selectClaudeAccountRpc } from './manual-account-switch-rpc'

it('stages manual switch handling behind manualSwitchMode and leaves legacy calls unchanged', async () => {
  const handleCommittedSelection = vi.fn(async () => ({
    decision: 'keep' as const,
    provider: 'claude' as const,
    generation: 'claude:1',
    targetAccountId: 'acct-b',
    targetLabel: 'b@example.test',
    counts: { chats: 1, terminals: 0, workers: 0 },
    blocked: [],
    limitedMoved: 0,
    keptCount: 1
  }))
  const selectClaudeAccount = vi.fn(async () => ({
    activeAccountId: 'acct-b',
    accounts: [{ id: 'acct-b', email: 'b@example.test' }]
  }))
  const getAccountsSnapshot = vi.fn()
  const ctx = {
    clientKind: 'cli',
    runtime: {
      getAccountsSnapshot,
      requireStore: () => ({ getSettings: () => ({ activeClaudeManagedAccountId: 'acct-a' }) }),
      selectClaudeAccount,
      getManualAccountSwitchHandler: () => ({ handleCommittedSelection })
    }
  } as never

  await selectClaudeAccountRpc({ accountId: 'acct-b' }, ctx)
  expect(handleCommittedSelection).not.toHaveBeenCalled()
  expect(selectClaudeAccount).toHaveBeenCalledWith('acct-b', {})

  const staged = await selectClaudeAccountRpc({ accountId: 'acct-b', manualSwitchMode: 'cli' }, ctx)
  expect(getAccountsSnapshot).not.toHaveBeenCalled()
  expect(handleCommittedSelection).toHaveBeenCalledTimes(1)
  expect(staged).toMatchObject({ manualSwitch: { keptCount: 1 } })
})
