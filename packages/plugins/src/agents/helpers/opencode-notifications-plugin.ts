export function buildPostToEmdash(label: string): string {
  return `async function postToEmdash({ port, token, ptyId, type, body }) {
  try {
    await fetch(\`http://127.0.0.1:\${port}/hook\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Emdash-Token': token,
        'X-Emdash-Pty-Id': ptyId,
        'X-Emdash-Event-Type': type,
      },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify(body),
    });
  } catch {
    // Hook delivery is best-effort and must never interrupt ${label}.
  }
}
`;
}

export function buildOpenCodeNotificationsPlugin(label: string, sessionIdentifier: string): string {
  return `\
/* global fetch, process */

const settledSessions = new Set();
const childSessions = new Set();

export const EmdashNotifications = async () => ({
  event: async ({ event }) => {
    const port = process.env.EMDASH_HOOK_PORT;
    const token = process.env.EMDASH_HOOK_NONCE ?? process.env.EMDASH_HOOK_TOKEN;
    const ptyId = process.env.EMDASH_PTY_ID;
    if (!port || !token || !ptyId) return;

    const sessionId = get${sessionIdentifier}SessionId(event);
    recordChildSession(event);
    if (sessionId && childSessions.has(sessionId)) {
      if (event.type === 'session.deleted') childSessions.delete(sessionId);
      return;
    }
    if (sessionId) {
      await postToEmdash({ port, token, ptyId, type: 'session', body: { sessionId } });
    }

    const payload = toEmdashPayload(event, sessionId);
    if (!payload) return;

    await postToEmdash({ port, token, ptyId, type: payload.type, body: payload.body });
  },
});

${buildPostToEmdash(label)}
function get${sessionIdentifier}SessionId(event) {
  if (!event.type?.startsWith('session.')) return undefined;

  const infoId = event.properties?.info?.id;
  if (is${sessionIdentifier}SessionId(infoId)) return infoId.trim();

  const sessionId = event.properties?.sessionID;
  if (is${sessionIdentifier}SessionId(sessionId)) return sessionId.trim();

  const dataInfoId = event.data?.info?.id;
  if (is${sessionIdentifier}SessionId(dataInfoId)) return dataInfoId.trim();

  const dataSessionId = event.data?.sessionID;
  if (is${sessionIdentifier}SessionId(dataSessionId)) return dataSessionId.trim();

  return undefined;
}

function recordChildSession(event) {
  if (event.type !== 'session.created' && event.type !== 'session.updated') return;

  const info = event.properties?.info ?? event.data?.info;
  if (is${sessionIdentifier}SessionId(info?.id) && info?.parentID) childSessions.add(info.id.trim());
}

function is${sessionIdentifier}SessionId(value) {
  return typeof value === 'string' && value.trim().startsWith('ses');
}

function toEmdashPayload(event, sessionId) {
  const key = sessionId ?? '__unknown__';

  if (event.type === 'session.deleted') {
    settledSessions.delete(key);
    return undefined;
  }

  const status = event.properties?.status?.type ?? event.data?.status?.type;
  if (
    status === 'busy' ||
    event.type === 'session.busy' ||
    event.type === 'session.start' ||
    event.type === 'session.started'
  ) {
    settledSessions.delete(key);
    return undefined;
  }

  if (event.type === 'session.idle') {
    if (settledSessions.has(key)) return undefined;
    settledSessions.add(key);
    return {
      type: 'notification',
      body: {
        notification_type: 'idle_prompt',
        title: '${label}',
        message: '${label} is ready for input.',
      },
    };
  }

  if (event.type === 'session.error') {
    settledSessions.add(key);
    return {
      type: 'error',
      body: {
        title: '${label} error',
        message: typeof event.properties?.error === 'string' ? event.properties.error : undefined,
      },
    };
  }

  return undefined;
}
`;
}
