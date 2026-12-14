import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  connectorReplyStampsOf,
  connectorReplyWords,
  type ConnectorReplyStamp
} from '../../shared/agent-session/journal/journal-connector-reply-turn'
import { readAgentJournalTurn } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { isRootTurnRecord, isRootUserMessage, turnMessages } from '../bots/bot-turn-messages'
import { typedOnAnotherDevice } from '../bots/bot-typed-in-orca'
import type { ConversationChat } from './external-conversation-chat'
import { connectorPostAttempts } from './connector-post-attempts'
import type { EndedChatTurn } from './external-conversation-ended-turn'
import type { LinkedConversation } from './external-conversation-links'
import { conversationHeardTurn } from './external-conversation-restart-cuts'
import { legacyTurnWords, turnReply, type RepliedTurnEnd } from './external-conversation-turn-ends'
import {
  endedChatTurnRow,
  isConversationReport,
  opensConversationReport,
  reportClaimMatches
} from './external-conversation-turn-opener'

/** Background-origin follow-up routing, reply words, and live-link claim check for an ended turn. */
export function resolveOriginTurnEnd(input: {
  turn: EndedChatTurn
  linked: LinkedConversation
  origin: 'delivery' | 'local'
  paneKey: string
  ended: { turnId: number | null; at: number }
}) {
  const { turn, linked, origin, paneKey, ended } = input
  const { link } = linked
  const opener = turn.opener ?? turn.latestOpener
  const nonHome = link.bot?.kind !== 'bot-chat'
  const matched =
    origin === 'local' &&
    nonHome &&
    conversationHeardTurn(linked, turn.originOpener, { requireActiveMirror: true })
  const originReported = matched && !turn.turnHasLocalSteer
  const turnId =
    originReported && ended.turnId === null ? (turn.turnStartedAt ?? ended.at) : ended.turnId
  const reported =
    originReported || (origin === 'local' && nonHome && opensConversationReport(opener?.body, link))
  const answerDeliveryId =
    reported && !turn.typedByAnother && !turn.turnHasLocalSteer
      ? turn.reportOriginStamps?.find(
          (stamp) =>
            stamp.conversation.source === link.source &&
            stamp.conversation.externalId === link.externalId
        )?.deliveryId
      : undefined
  return {
    reported,
    endFields: {
      turnId,
      origin: (reported ? 'delivery' : origin) as 'delivery' | 'local',
      ...(answerDeliveryId ? { answerDeliveryId } : {})
    },
    words: (replied: Exclude<RepliedTurnEnd, 'told'>): string | null => {
      if (!matched) {
        return legacyTurnWords(turn, link, replied, turnReply(link, turn))
      }
      const start = Math.min(turnId ?? Infinity, turn.turnStartedAt ?? Infinity)
      if (
        !originReported ||
        (Number.isFinite(start) &&
          connectorPostAttempts.since(paneKey, start, ended.at, link.externalId))
      ) {
        return null
      }
      return connectorReplyWords((link.bot ? turn.turnBotProse : turn.turnProse) ?? '', {
        bot: Boolean(link.bot)
      })
    },
    matches: (current?: LinkedConversation): boolean =>
      reportClaimMatches(opener, link, current?.link) &&
      (!matched ||
        (current !== undefined &&
          current.link.source === link.source &&
          current.link.externalId === link.externalId &&
          conversationHeardTurn(current, turn.originOpener, { requireActiveMirror: true })))
  }
}

export const isReportOpener = (body: AgentJournalRenderItem['body'] | undefined): boolean =>
  body?.kind === 'message' &&
  (isConversationReport(body) || Boolean(body.connectorClaim?.reportConversation))

const isConnectorMessage = (item: AgentJournalRenderItem): boolean =>
  item.body.kind === 'message' &&
  (item.body.origin === 'connector' ||
    Boolean(item.body.connectorDelivery) ||
    Boolean(item.body.connectorClaim?.origin.length))

const stampsOfOriginWindow = (window: readonly AgentJournalRenderItem[]): ConnectorReplyStamp[] =>
  window.length > 0 && !window.some(typedOnAnotherDevice) && window.every(isConnectorMessage)
    ? connectorReplyStampsOf(window[0], window)
    : []

export async function readOriginTurnStamps(
  chat: Pick<ConversationChat, 'journalReads'>,
  sessionId: string,
  originId: string,
  originOpener?: AgentJournalRenderItem | null,
  visited = new Set<string>()
): Promise<ConnectorReplyStamp[]> {
  if (visited.has(originId)) {
    return []
  }
  visited.add(originId)
  const read = await chat
    .journalReads(sessionId)
    .then((reads) => reads.turnAttribution(originId, Number.MAX_SAFE_INTEGER))
    .catch(() => null)
  if (read?.messages?.some(typedOnAnotherDevice)) {
    return []
  }
  if (read?.messages?.length && !read.messages.every(isConnectorMessage)) {
    return read.messages.every((item) => isReportOpener(item.body))
      ? readReportOriginStamps(chat, sessionId, originId, visited)
      : []
  }
  if (read?.stamps?.length) {
    return read.stamps
  }
  const opener = originOpener ?? read?.opener
  if (isReportOpener(opener?.body)) {
    return readReportOriginStamps(chat, sessionId, originId, visited)
  }
  return opener ? stampsOfOriginWindow([opener]) : []
}

export async function readReportOriginStamps(
  chat: Pick<ConversationChat, 'journalReads'>,
  sessionId: string,
  beforeTurnId: string,
  visited = new Set<string>()
): Promise<ConnectorReplyStamp[]> {
  if (visited.has(beforeTurnId)) {
    return []
  }
  visited.add(beforeTurnId)
  const reads = await chat.journalReads(sessionId).catch(() => null)
  if (!reads) {
    return []
  }
  for (let newestTurns = 8; ; newestTurns *= 4) {
    const { snapshot, complete } = await reads
      .operationWindow({ latestTurns: newestTurns, turnShape: true })
      .catch(() => ({ snapshot: null, complete: true }))
    if (!snapshot) {
      return []
    }
    const row = endedChatTurnRow(snapshot.items, beforeTurnId)
    if (!row) {
      if (complete) {
        return []
      }
      continue
    }
    const earlier = snapshot.items.filter((item) => item.sequence < row.sequence)
    const turns = earlier.filter(isRootTurnRecord).toReversed()
    const windows =
      turns.length > 0
        ? turnMessages(earlier, snapshot.submissions, turns)
        : complete
          ? earlier
              .filter(isRootUserMessage)
              .toReversed()
              .map((item) => [item])
          : []
    for (let index = 0; index < windows.length; index++) {
      const originId = turns[index]
        ? readAgentJournalTurn(turns[index]!.body)?.originTurnItemId
        : undefined
      if (originId) {
        return readOriginTurnStamps(chat, sessionId, originId, undefined, visited)
      }
      const window = windows[index] ?? []
      if (window.every((item) => isReportOpener(item.body))) {
        continue
      }
      return stampsOfOriginWindow(window)
    }
    if (complete) {
      return []
    }
  }
}
