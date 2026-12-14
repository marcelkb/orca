import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ConnectorEvent,
  ConnectorTurnFor
} from '../../shared/connectors/connector-cloud-contract'
import { ConnectorTurnEndFile } from './connector-turn-outbox-file'

type TurnEnded = Extract<ConnectorEvent, { kind: 'turn-ended' }>

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-turn-outbox-'))
  dirs.push(dir)
  return join(dir, 'turn-ends.json')
}

const turnEnd = (
  fields: { turnFor?: ConnectorTurnFor; answerDeliveryId?: string } = {}
): TurnEnded => ({
  kind: 'turn-ended',
  conversation: { source: 'slack', externalId: 'T1:C1:1712.1:UBOT' },
  paneKey: 'chat:1',
  turnId: 7,
  at: 9,
  stopReason: 'success',
  lastAssistantMessage: 'follow-up report',
  origin: 'delivery',
  ...(fields.turnFor ? { turnFor: fields.turnFor } : {}),
  ...(fields.answerDeliveryId ? { answerDeliveryId: fields.answerDeliveryId } : {})
})

describe('ConnectorTurnEndFile', () => {
  it('preserves turnFor and answerDeliveryId when persisted to disk and read back after restart', async () => {
    for (const turnFor of ['owner', 'someone_else', 'none'] as const) {
      const path = tempFile()
      const writer = new ConnectorTurnEndFile(path, 'acct-1')
      writer.save([turnEnd({ turnFor, answerDeliveryId: 'd-report-1' })])
      await ConnectorTurnEndFile.settled()
      const reader = new ConnectorTurnEndFile(path, 'acct-1')
      expect(reader.read()).toEqual([
        expect.objectContaining({ turnFor, answerDeliveryId: 'd-report-1' })
      ])
    }
  })

  it('still reads a stored turn end without turnFor or answerDeliveryId', async () => {
    const path = tempFile()
    const writer = new ConnectorTurnEndFile(path, 'acct-1')
    writer.save([turnEnd()])
    await ConnectorTurnEndFile.settled()
    const reader = new ConnectorTurnEndFile(path, 'acct-1')
    const [restored] = reader.read()
    expect(restored).toBeDefined()
    expect(restored).not.toHaveProperty('turnFor')
    expect(restored).not.toHaveProperty('answerDeliveryId')
  })
})
