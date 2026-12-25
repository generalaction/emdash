type Flushable = {
  __flush(): void;
};

let scheduled = false;
let flushing = false;
const dirty = new Set<Flushable>();
const notifications = new Set<Flushable>();

export function enqueueDirty(node: Flushable): void {
  dirty.add(node);
  scheduleFlush();
}

export function enqueueNotification(node: Flushable): void {
  notifications.add(node);
  scheduleFlush();
}

export function flushStateTurn(): void {
  if (flushing) return;
  scheduled = false;
  flushing = true;
  try {
    while (dirty.size > 0) {
      const current = [...dirty];
      dirty.clear();
      for (const node of current) {
        node.__flush();
      }
    }

    const pending = [...notifications];
    notifications.clear();
    for (const node of pending) {
      node.__flush();
    }
  } finally {
    flushing = false;
    if (dirty.size > 0 || notifications.size > 0) scheduleFlush();
  }
}

function scheduleFlush(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(flushStateTurn);
}
