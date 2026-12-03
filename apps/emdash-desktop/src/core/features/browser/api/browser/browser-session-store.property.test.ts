// Law: browser sessions of different tasks and workspaces are isolated. For any interleaving of
// createSession / updateSession / removeSession over several sessions, getSession(id) reflects
// only the creation and updates made to that id, and a new session starts from its own initial
// URL, never another session's.
//
// Guards no past fix. #293 (1f8c7f1381, 77bf037c80, f3a67540e9) fixed one shared preview view
// that skipped reloading an equal URL after a workspace switch; that view and its URL check no
// longer exist (each browser tab now has its own session and webview), so no mutation of today's
// code reproduces those fixes and they are not claimed.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BROWSER_DEFAULT_URL, normalizeBrowserUrl } from '@core/primitives/browser/api';
import { BrowserSessionStore } from './browser-session-store';

// Four owners in distinct projects/workspaces/tasks; two share a workspace, two share a task id
// across workspaces, so identity is never just one of the three.
const OWNERS = [
  { projectId: 'p1', workspaceId: 'w1', taskId: 't1' },
  { projectId: 'p1', workspaceId: 'w1', taskId: 't2' },
  { projectId: 'p1', workspaceId: 'w2', taskId: 't1' },
  { projectId: 'p2', workspaceId: 'w3', taskId: 't3' },
] as const;

const URLS = [
  'http://localhost:3000/',
  'http://localhost:5173/app',
  'https://example.com/a',
  undefined,
];

type SessionModel = { url: string; title: string };
type Model = { sessions: Map<number, SessionModel> };
type Real = { store: BrowserSessionStore; ids: Map<number, string> };

function normalized(url: string | undefined): string {
  if (url === undefined) return BROWSER_DEFAULT_URL;
  const result = normalizeBrowserUrl(url);
  return result.ok ? result.url : BROWSER_DEFAULT_URL;
}

function checkAll(model: Model, real: Real) {
  expect(real.store.activeSessions).toHaveLength(model.sessions.size);
  for (const [owner, expected] of model.sessions) {
    const session = real.store.getSession(real.ids.get(owner)!);
    expect(session, `session of owner ${owner}`).toBeDefined();
    expect(session).toMatchObject({ ...OWNERS[owner], currentUrl: expected.url });
    expect(session!.title).toBe(expected.title);
  }
}

class Create implements fc.Command<Model, Real> {
  constructor(
    readonly owner: number,
    readonly url: string | undefined,
    readonly explicitId: boolean
  ) {}
  check = (model: Readonly<Model>) => !model.sessions.has(this.owner);
  run(model: Model, real: Real) {
    const snapshot = real.store.createSession({
      ...OWNERS[this.owner],
      browserId: this.explicitId ? `browser-${this.owner}` : undefined,
      initialUrl: this.url,
    });
    expect(snapshot.currentUrl).toBe(normalized(this.url));
    expect(snapshot.title).toBe('');
    real.ids.set(this.owner, snapshot.browserId);
    model.sessions.set(this.owner, { url: normalized(this.url), title: '' });
    checkAll(model, real);
  }
  toString = () =>
    `Create(${this.owner}, ${this.url ?? 'default'}${this.explicitId ? ', id' : ''})`;
}

class Update implements fc.Command<Model, Real> {
  constructor(
    readonly owner: number,
    readonly url: string | undefined,
    readonly title: string | undefined
  ) {}
  check = (model: Readonly<Model>) => model.sessions.has(this.owner);
  run(model: Model, real: Real) {
    real.store.updateSession(real.ids.get(this.owner)!, {
      ...(this.url === undefined ? {} : { currentUrl: this.url }),
      ...(this.title === undefined ? {} : { title: this.title }),
    });
    const session = model.sessions.get(this.owner)!;
    if (this.url !== undefined) session.url = normalized(this.url);
    if (this.title !== undefined) session.title = this.title;
    checkAll(model, real);
  }
  toString = () => `Update(${this.owner}, ${this.url ?? '-'}, ${this.title ?? '-'})`;
}

class Remove implements fc.Command<Model, Real> {
  constructor(readonly owner: number) {}
  check = (model: Readonly<Model>) => model.sessions.has(this.owner);
  run(model: Model, real: Real) {
    real.store.removeSession(real.ids.get(this.owner)!);
    expect(real.store.getSession(real.ids.get(this.owner)!)).toBeUndefined();
    real.ids.delete(this.owner);
    model.sessions.delete(this.owner);
    checkAll(model, real);
  }
  toString = () => `Remove(${this.owner})`;
}

const owner = fc.integer({ min: 0, max: OWNERS.length - 1 });
const url = fc.constantFrom(...URLS);
const commands = fc.commands(
  [
    fc.tuple(owner, url, fc.boolean()).map(([o, u, id]) => new Create(o, u, id)),
    fc
      .tuple(owner, url, fc.constantFrom('Home', 'App', undefined))
      .map(([o, u, t]) => new Update(o, u, t)),
    owner.map((o) => new Remove(o)),
  ],
  { maxCommands: 20 }
);

describe('BrowserSessionStore properties', () => {
  it('keeps each browser session isolated from the others', () => {
    fc.assert(
      fc.property(commands, (cmds) => {
        fc.modelRun(
          () => ({
            model: { sessions: new Map() },
            real: { store: new BrowserSessionStore(), ids: new Map() },
          }),
          cmds
        );
      })
    );
  });
});
