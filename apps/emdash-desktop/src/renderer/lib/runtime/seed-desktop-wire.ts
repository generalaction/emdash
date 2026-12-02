import {
  awaitWirePort,
  connect,
  domPortTransport,
  type DomPortLike,
  type WireTransport,
} from '@emdash/wire/rpc';
import { DESKTOP_WIRE_CHANNEL } from '@core/manifests/shared/wire-channels';
import { resetWireConnection, seedWireConnection } from '@core/primitives/wire/browser/connection';

let markBackendAnswered: () => void = () => {};
const backendAnswered = new Promise<void>((resolve) => {
  markBackendAnswered = resolve;
});

/**
 * Resolves on the first frame the main process sends over the desktop wire port. Main sends a
 * frame only when a controller's work settles, and until the backend registers its controllers
 * all work is parked (see `desktop-wire.ts`), so this cannot resolve before the backend answers.
 * Client-side timeouts, cancellations and paused queries settle locally and receive no frame.
 */
export function desktopBackendAnswered(): Promise<void> {
  return backendAnswered;
}

/**
 * The production seed: called once by the renderer bootstrap before React mounts.
 * This is the only host-owned wire code — port acquisition over the Electron
 * preload bridge. Everything downstream reaches the wire through the core seam.
 */
export function seedDesktopWire(): void {
  seedWireConnection(async () => {
    const portPromise = awaitWirePort(window, { channel: DESKTOP_WIRE_CHANNEL });
    await window.electronAPI.requestWirePort(DESKTOP_WIRE_CHANNEL);
    const transport = domPortTransport((await portPromise) as DomPortLike);
    return connect(observeFirstFrame(transport, markBackendAnswered));
  });
}

/** Calls `onFirstFrame` when the peer's first frame arrives, before the connection sees it. */
export function observeFirstFrame(
  transport: WireTransport,
  onFirstFrame: () => void
): WireTransport {
  let seen = false;
  return {
    ...transport,
    onMessage: (cb) =>
      transport.onMessage((message) => {
        if (!seen) {
          seen = true;
          onFirstFrame();
        }
        cb(message);
      }),
  };
}

// Dev-server edits to seeding modules must not leave a stale connection behind.
import.meta.hot?.dispose(() => resetWireConnection());
