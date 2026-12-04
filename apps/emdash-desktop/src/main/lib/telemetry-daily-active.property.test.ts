// Law: with telemetry enabled, `daily_active_user` is reported exactly once per
// UTC calendar day in which the app starts or its window gains focus — never
// twice for the same day (also not across a restart, since the last reported
// day is persisted), and again on every new day even if the app never restarts.
//
// Guards 131b55eae8 (daily active use tracked inaccurately), telemetry-service
// half: DAU was only derived from app starts, so a long-running app missed days;
// the service now reports once per UTC day and persists the last reported day.
// Its window-focus hook that triggers the check is not tested (the property
// calls the service directly).
import fc from 'fast-check';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('@main/db/kv', () => ({
  KV: class {
    constructor(private readonly namespace: string) {}
    async get(key: string) {
      return store.get(`${this.namespace}:${key}`) ?? null;
    }
    async set(key: string, value: string) {
      store.set(`${this.namespace}:${key}`, value);
    }
    async del(key: string) {
      store.delete(`${this.namespace}:${key}`);
    }
  },
}));
vi.mock('@main/bootstrap/core/config', () => ({
  getAppConfig: () => ({ telemetryEnabled: true, installSource: 'test' }),
}));
vi.mock('@main/lib/env', () => ({
  env: {
    build: {
      VITE_POSTHOG_KEY: 'phc_test',
      VITE_POSTHOG_HOST: 'https://posthog.example',
      VITE_BUILD: 'prod',
    },
    dev: {},
  },
}));

type Service = {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  checkAndReportDailyActiveUser(): Promise<void>;
};
let createService: () => Service;

beforeAll(async () => {
  // The service reads import.meta.env.DEV once at module load.
  vi.stubEnv('DEV', false);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}'))
  );
  const { telemetryService } = await import('./telemetry');
  const Ctor = telemetryService.constructor as new () => Service;
  createService = () => new Ctor();
});

afterEach(() => {
  vi.useRealTimers();
});

type Model = { now: number; lastReportedDay: string | undefined; reported: string[] };
type Real = { service: Service; captured: string[] };

const utcDay = (ms: number) => new Date(ms).toISOString().split('T')[0]!;

function spyOnCaptures(service: Service, captured: string[]): void {
  const target = service as unknown as {
    posthogCapture(event: string, props?: { date?: string }): Promise<void>;
  };
  target.posthogCapture = async (event, props) => {
    if (event === 'daily_active_user') captured.push(props?.date ?? '?');
  };
}

function expectReport(model: Model, real: Real): void {
  const today = utcDay(model.now);
  if (model.lastReportedDay !== today) {
    model.reported.push(today);
    model.lastReportedDay = today;
  }
  expect(real.captured).toEqual(model.reported);
}

class Advance implements fc.AsyncCommand<Model, Real> {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(model: Model): Promise<void> {
    model.now += this.ms;
    vi.setSystemTime(model.now);
  }
  toString = () => `advance(${(this.ms / 3_600_000).toFixed(2)}h)`;
}

class Focus implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    await real.service.checkAndReportDailyActiveUser();
    expectReport(model, real);
  }
  toString = () => 'focus';
}

class Restart implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    await real.service.dispose();
    real.service = createService();
    spyOnCaptures(real.service, real.captured);
    await real.service.initialize();
    expectReport(model, real);
  }
  toString = () => 'restart';
}

const HOUR = 3_600_000;
const commands = [
  fc.integer({ min: 1, max: 30 * HOUR }).map((ms) => new Advance(ms)),
  fc.constantFrom(1 * HOUR, 23 * HOUR, 24 * HOUR).map((ms) => new Advance(ms)),
  fc.constant(new Focus()),
  fc.constant(new Restart()),
];

describe('daily active user telemetry', () => {
  it('reports each UTC day with activity exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.date({
          min: new Date('2026-01-01T00:00:00Z'),
          max: new Date('2027-01-01T00:00:00Z'),
          noInvalidDate: true,
        }),
        fc.commands(commands, { maxCommands: 25 }),
        async (start, cmds) => {
          // Fake timers live only inside one run (testing.md "Fake timers").
          vi.useFakeTimers({ toFake: ['Date'] });
          let real: Real | undefined;
          try {
            store.clear();
            const model: Model = {
              now: start.getTime(),
              lastReportedDay: undefined,
              reported: [],
            };
            vi.setSystemTime(model.now);
            const run: Real = { service: createService(), captured: [] };
            real = run;
            spyOnCaptures(run.service, run.captured);
            await run.service.initialize();
            expectReport(model, run);
            await fc.asyncModelRun(() => ({ model, real: run }), cmds);
          } finally {
            await real?.service.dispose();
            vi.clearAllTimers();
            vi.useRealTimers();
          }
        }
      )
    );
  });
});
