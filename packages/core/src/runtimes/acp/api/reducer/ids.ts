/**
 * Deterministic, stable id synthesis for transcript items.
 *
 * Ids are synthesized once in the parser and never re-derived downstream.
 * Content ids distinguish roles and provider/generated origins. Provider ids
 * are JSON-encoded opaque strings; generated ordinals never share their namespace.
 */

/**
 * Stable turn id.
 * `turnIndex` is 0-based and reflects the turn's position in the session.
 */
export function makeTurnId(conversationId: string, turnIndex: number): string {
  return `${conversationId}:turn:${turnIndex}`;
}

/**
 * Stable message item id.
 */
export function makeMessageId(
  turnId: string,
  messageId: string | null,
  role: string,
  ordinal = 0
): string {
  const identity =
    messageId === null ? `generated:${ordinal}` : `provider:${JSON.stringify(messageId)}`;
  return `${turnId}:message:${role}:${identity}`;
}

/**
 * Stable thinking item id.
 */
export function makeThinkingId(turnId: string, messageId: string | null, ordinal = 0): string {
  const identity = messageId === null ? 'generated' : `provider:${JSON.stringify(messageId)}`;
  return `${turnId}:thinking:${identity}:${ordinal}`;
}

/**
 */
export function makeToolId(turnId: string, toolCallId: string): string {
  return `${turnId}:tool:${toolCallId}`;
}

/**
 */
export function makeToolGroupId(firstChildId: string): string {
  return `${firstChildId}:group`;
}

/**
 */
export function makeDiffId(toolId: string, path: string): string {
  return `${toolId}:${path}`;
}

/**
 */
export function makePlanId(turnId: string): string {
  return `${turnId}:plan`;
}
