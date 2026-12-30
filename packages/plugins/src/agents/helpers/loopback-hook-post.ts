/** The longest a hook POST may hold up the agent. */
export const HOOK_DEADLINE_MS = 2_000;

/**
 * Source of the `postToEmdash()` function shared by the hook plugins Emdash installs into agents.
 * The plugin around it must `import net from 'node:net'`.
 *
 * It writes the request to a socket because the HTTP clients honour `HTTP_PROXY` even for
 * 127.0.0.1, which hands the hook token to the proxy and loses the hook: `fetch` does in Bun and in
 * Node with `NODE_USE_ENV_PROXY=1`, and `node:http` does in Bun before 1.4, even with
 * `agent: false`. The source is plain JavaScript so it fits both `.js` and `.ts` plugins.
 */
export function buildLoopbackHookPost(label: string): string {
  return `// Uses a plain socket because fetch and node:http can send loopback requests to HTTP_PROXY.
// Hook delivery is best-effort and must never interrupt ${label}.
async function postToEmdash({ port, token, ptyId, type, body }) {
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return;
  // Only printable ASCII, so a value cannot add lines to the request.
  if (/[^ -~]/.test(token + ptyId + type)) return;

  await new Promise((resolve) => {
    let socket;
    let timer;
    const finish = () => {
      clearTimeout(timer);
      socket?.destroy();
      resolve();
    };
    try {
      const payload = JSON.stringify(body);
      const request = [
        'POST /hook HTTP/1.1',
        'Host: 127.0.0.1:' + portNumber,
        'Connection: close',
        'Content-Type: application/json',
        'Content-Length: ' + new TextEncoder().encode(payload).byteLength,
        'X-Emdash-Token: ' + token,
        'X-Emdash-Pty-Id: ' + ptyId,
        'X-Emdash-Event-Type: ' + type,
        '',
        payload,
      ].join('\\r\\n');

      socket = net.connect({ host: '127.0.0.1', port: portNumber });
      timer = setTimeout(finish, ${HOOK_DEADLINE_MS});
      timer.unref?.();
      // Emdash answers once it has handled the hook, so the first bytes are enough.
      socket.on('data', finish);
      socket.on('error', finish);
      socket.on('close', finish);
      socket.write(request);
    } catch {
      finish();
    }
  });
}
`;
}
