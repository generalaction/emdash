import { buildLoopbackHookPost } from '../../helpers/loopback-hook-post';

export const OPENCODE_PLUGIN_CONTENT = `\
/* global process */

import net from 'node:net';

// Keep terminal outcomes until the next start: OpenCode can emit both idle
// events after an error, interruption, or successful execution.
const settledSessions = new Set();
const childSessions = new Set();

// OpenCode 1.x does not wait for event handlers. Queue the requests so a late
// start cannot arrive after its stop and leave the task marked as working.
let delivery = Promise.resolve();

// OpenCode up to 1.3.3 calls the named export. Later 1.x releases call only
// default.server(), and 2.x calls only default.setup().
export const EmdashNotifications = async () => ({
  event: handleOpenCodeEvent,
  dispose: flushDelivery,
});

export default {
  id: 'emdash-notifications',
  server: EmdashNotifications,
  setup: ({ event }) => {
    const controller = new AbortController();

    void consumeEvents(event, controller.signal);

    return () => controller.abort();
  },
};

async function consumeEvents(eventApi, signal) {
  try {
    for await (const event of eventApi.subscribe({ signal })) {
      await handleOpenCodeEvent({ event });
    }
  } catch {
    // Hook delivery is best-effort and must never interrupt OpenCode.
  }
}

async function handleOpenCodeEvent({ event }) {
  const port = process.env.EMDASH_HOOK_PORT;
  const token = process.env.EMDASH_HOOK_NONCE ?? process.env.EMDASH_HOOK_TOKEN;
  const ptyId = process.env.EMDASH_PTY_ID;
  if (!port || !token || !ptyId) return;

  const sessionId = getOpenCodeSessionId(event);
  recordChildSession(event);
  if (sessionId && childSessions.has(sessionId)) {
    if (event.type === 'session.deleted') childSessions.delete(sessionId);
    return;
  }
  const payload = toEmdashPayload(event, sessionId ?? ptyId);
  if (!sessionId && !payload) return;

  delivery = delivery.then(async () => {
    if (sessionId) {
      await postToEmdash({ port, token, ptyId, type: 'session', body: { sessionId } });
    }
    if (payload) {
      await postToEmdash({ port, token, ptyId, type: payload.type, body: payload.body });
    }
  });
  await delivery;
}

// Send the last stop before a one-shot run exits, without holding up shutdown.
async function flushDelivery() {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, 2000);
  });
  await Promise.race([delivery, timeout]);
  clearTimeout(timer);
}

function recordChildSession(event) {
  if (event.type !== 'session.created' && event.type !== 'session.updated') return;

  const info = event.properties?.info ?? event.data?.info;
  if (isOpenCodeSessionId(info?.id) && info?.parentID) {
    childSessions.add(info.id.trim());
  }
}

${buildLoopbackHookPost('OpenCode')}
function getOpenCodeSessionId(event) {
  if (!event.type?.startsWith('session.')) return undefined;

  const infoId = event.properties?.info?.id;
  if (isOpenCodeSessionId(infoId)) return infoId.trim();

  const sessionId = event.properties?.sessionID;
  if (isOpenCodeSessionId(sessionId)) return sessionId.trim();

  const dataSessionId = event.data?.sessionID;
  if (isOpenCodeSessionId(dataSessionId)) return dataSessionId.trim();

  return undefined;
}

function isOpenCodeSessionId(value) {
  return typeof value === 'string' && value.trim().startsWith('ses');
}

function sessionStatusType(event) {
  const status = event.properties?.status ?? event.data?.status;
  return typeof status?.type === 'string' ? status.type : undefined;
}

function toEmdashPayload(event, sessionId) {
  if (event.type === 'session.deleted') {
    settledSessions.delete(sessionId);
    return undefined;
  }

  // Prefer session.status — reliable for custom OpenAI-compatible providers
  // (Unbar/MiniMax/etc.) where session.execution.* may never fire.
  const status = event.type === 'session.status' ? sessionStatusType(event) : undefined;
  if (status === 'busy' || status === 'retry' || event.type === 'session.execution.started') {
    settledSessions.delete(sessionId);
    return { type: 'start', body: { title: 'OpenCode' } };
  }

  if (event.type === 'session.error' || event.type === 'session.execution.failed') {
    settledSessions.add(sessionId);
    return {
      type: 'error',
      body: {
        title: 'OpenCode error',
        message: getErrorMessage(event.properties?.error ?? event.data?.error),
      },
    };
  }

  if (
    status === 'idle' ||
    event.type === 'session.idle' ||
    event.type === 'session.execution.succeeded' ||
    event.type === 'session.execution.interrupted'
  ) {
    if (settledSessions.has(sessionId)) return undefined;
    settledSessions.add(sessionId);
    if (event.type === 'session.execution.interrupted') {
      return {
        type: 'notification',
        body: { title: 'OpenCode', message: 'OpenCode execution was interrupted.' },
      };
    }
    return { type: 'stop', body: { title: 'OpenCode' } };
  }

  return undefined;
}

function getErrorMessage(error) {
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string') return error.message;
  return undefined;
}
`;
