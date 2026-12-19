/**
 * Whether an agent may send into a conversation right now. The agent speaks
 * only while it owns the thread and the decision's ownership version still
 * holds. One exception: the goodbye of a conversation the agent itself just
 * ended (`farewell`, decided in the same transaction that closed it) is the
 * last word on that thread, so it may leave while the conversation is
 * `closed` at that very ownership version. Any later change (a person taking
 * over or reopening it) moves the version and blocks it again.
 */
export function agentSendBlocked(
  conversation: {
    ownershipState: string;
    aiEnabled: boolean;
    ownershipVersion: number;
  },
  actor: { ownershipVersion: number; farewell?: boolean },
): boolean {
  if (conversation.ownershipVersion !== actor.ownershipVersion) return true;
  if (conversation.ownershipState === 'ai_active' && conversation.aiEnabled)
    return false;
  return !(actor.farewell === true && conversation.ownershipState === 'closed');
}
