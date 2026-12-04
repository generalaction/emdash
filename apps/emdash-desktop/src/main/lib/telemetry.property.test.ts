/**
 * Property: every telemetry event that leaves the app carries the base properties, the
 * signed-in identity when there is one, and nothing outside the property allowlist, with
 * strings bounded and numbers clamped; the PostHog host is normalized.
 *
 * The real `telemetryService` is initialized with its KV persistence replaced by an in-memory
 * map (the service only reads and writes its `telemetry` KV namespace) and fetch stubbed, then
 * driven with `fc.commands` against a model holding the identified user: captures (random event
 * names, random property records mixing allowed and unknown keys with strings, long strings,
 * numbers, objects, arrays, null), identify and clear-identity. Identify and clear each send
 * a probe event so the service's identity is compared with the model after every command.
 *
 * Laws, for every sent `/capture/` body:
 *  - `properties.source === 'desktop_app'`, `$lib`, `app_version`, `platform`,
 *    `distinct_id` present;
 *  - `github_username` equals the identified user while one is identified, absent otherwise;
 *  - every other key is a base key or in the allowlist; an unknown input key is never sent;
 *  - every allowlisted input key with a primitive value is sent: a string as a prefix of its
 *    trimmed input of length min(100, trimmed length), a number clamped to [-1e6, 1e6],
 *    booleans and null unchanged; objects and arrays are dropped;
 * and for every host spelling (with or without scheme, trailing slashes) events go to
 * `https://<host>/capture/` exactly, once.
 *
 * Guards:
 *  - 0771045427 events lacked the `source` property;
 *  - pr1059 (#1059) `github_username` was missing from most events (not in the base props);
 *  - pr250 (#250), host-normalization half: a configured host without scheme or with a
 *    trailing slash broke ingestion. Its appConfig.json loading and app_session halves have
 *    no counterpart today and are not tested.
 */
import fc from 'fast-check';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

// The service's only persistence is its `telemetry` KV namespace; keep it in memory so the
// test needs no SQLite file. Each boot starts from an empty store.
const kvStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@main/db/kv', () => ({
  KV: class {
    constructor(private readonly namespace: string) {}
    async get(key: string) {
      return kvStore.get(`${this.namespace}:${key}`) ?? null;
    }
    async set(key: string, value: unknown) {
      kvStore.set(`${this.namespace}:${key}`, value);
    }
    async del(key: string) {
      kvStore.delete(`${this.namespace}:${key}`);
    }
  },
}));

type Body = { api_key: string; event: string; properties: Record<string, unknown> };
const sent: Array<{ url: string; body: Body }> = [];

const BASE_KEYS = new Set([
  'distinct_id',
  'schema_version',
  'app_version',
  'build_variant',
  'source',
  'electron_version',
  'platform',
  'arch',
  'is_dev',
  'install_source',
  '$lib',
  'github_username',
  'account_id',
  'session_id',
]);
const ALLOWLIST = new Set([
  'active_view',
  'active_main_panel',
  'active_right_panel',
  'focused_region',
  'view',
  'from_view',
  'to_view',
  'main_panel',
  'right_panel',
  'trigger',
  'event_ts_ms',
  'session_id',
  'project_id',
  'task_id',
  'conversation_id',
  'side',
  'region',
  'panel',
  'from_status',
  'to_status',
  'has_issue',
  'is_first_in_task',
  'is_draft',
  'exit_code',
  'setting',
  'severity',
  'component',
  'action',
  'user_action',
  'operation',
  'endpoint',
  'session_errors',
  'error_timestamp',
  'schema_version',
  'provider',
  'source',
  'has_initial_prompt',
  'state',
  'success',
  'error_type',
  'github_username',
  'account_id',
  'enabled',
  'app',
  'applied_migrations_bucket',
  'recovered',
  'date',
  'timezone',
  'scope',
  'strategy',
  'conflicts',
  'count',
  'terminal_id',
  'was_crash',
  'type',
  'status',
  'automation_id',
  'trigger_kind',
  'duration_ms',
  'error_step',
  'error_code',
  'stuck_phase',
  'backend_completed',
  'window_loaded',
  'window_visible_ms',
  'usable_workspace_ms',
  'process_name',
  'rss_mb',
  'heap_used_mb',
  'heap_total_mb',
  'detached_contexts',
  'cpu_percent',
  'elu_percent',
  'loop_delay_p95_ms',
  'loop_delay_max_ms',
  'interval_ms',
  'app_process_count',
  'app_total_rss_mb',
  'renderer_rss_mb',
  'gpu_rss_mb',
  'long_tasks',
  'long_task_total_ms',
  'inp_ms',
]);
const ALLOWED = ['view', 'trigger', 'project_id', 'task_id', 'severity', 'action', 'exit_code'];
const UNKNOWN = ['email', 'path', 'prompt', 'token', 'cwd'];
const EVENTS = ['task_created', 'task_deleted', 'project_added', 'setting_changed', 'app_closed'];

async function boot(host: string) {
  vi.resetModules();
  kvStore.clear();
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_POSTHOG_KEY', 'phc_test_key');
  vi.stubEnv('VITE_POSTHOG_HOST', host);
  const { loadAppConfig, setAppConfig } = await import('@main/bootstrap/core/config');
  const { telemetryService } = await import('@main/lib/telemetry');
  setAppConfig({ ...loadAppConfig({}), telemetryEnabled: true, disableNativeDb: false });
  await telemetryService.initialize({ appVersion: '1.2.14', isPackaged: true });
  return {
    telemetryService,
    close: async () => {
      await telemetryService.dispose();
    },
  };
}

beforeAll(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        sent.push({ url: String(input), body: JSON.parse(init.body) as Body });
      }
      return new Response('{}', { status: 200 });
    })
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const MAX_NUMBER = 1_000_000;

/**
 * What an allowlisted value must look like once sent, stated without the sanitizer: a string
 * is a prefix of its trimmed input of length min(100, trimmed length); a number inside
 * [-1e6, 1e6] is unchanged and one outside is clamped to the nearer bound (NaN is sent as
 * null by JSON); booleans and null are unchanged; objects and arrays are dropped.
 */
function checkValue(key: string, input: unknown, sent: Record<string, unknown>): void {
  const has = Object.prototype.hasOwnProperty.call(sent, key);
  const got = sent[key];
  if (input !== null && typeof input === 'object') {
    if (has) throw new Error(`${key}: object/array sent as ${JSON.stringify(got)}`);
    return;
  }
  if (!has) throw new Error(`${key}: allowlisted ${JSON.stringify(input)} was dropped`);
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const ok =
      typeof got === 'string' &&
      got.length === Math.min(100, trimmed.length) &&
      trimmed.startsWith(got);
    if (!ok) throw new Error(`${key}: ${JSON.stringify(input)} sent as ${JSON.stringify(got)}`);
  } else if (typeof input === 'number') {
    const want = Number.isNaN(input)
      ? null
      : input > MAX_NUMBER
        ? MAX_NUMBER
        : input < -MAX_NUMBER
          ? -MAX_NUMBER
          : input;
    // JSON sends -0 as 0, and 0 === -0.
    if (got !== want) throw new Error(`${key}: ${input} sent as ${String(got)}`);
  } else if (got !== input) {
    throw new Error(`${key}: ${String(input)} sent as ${String(got)}`);
  }
}

function checkBody(body: Body, user: string | null, input: Record<string, unknown> = {}): void {
  const p = body.properties;
  if (p.source !== 'desktop_app') throw new Error(`source=${String(p.source)}`);
  for (const key of ['$lib', 'app_version', 'platform', 'distinct_id']) {
    if (p[key] === undefined) throw new Error(`missing ${key}`);
  }
  if (user !== null && p.github_username !== user) {
    throw new Error(`github_username ${String(p.github_username)} ≠ ${user}`);
  }
  if (user === null && 'github_username' in p) throw new Error('github_username after sign-out');
  for (const key of Object.keys(p)) {
    if (BASE_KEYS.has(key)) continue;
    if (!ALLOWLIST.has(key)) throw new Error(`unexpected property ${key}`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (ALLOWLIST.has(key)) checkValue(key, value, p);
    else if (key in p) throw new Error(`unknown key ${key} was sent`);
  }
}

// Model: the user telemetry believes is signed in. Real: the booted service.
type Model = { user: string | null };
type Real = Awaited<ReturnType<typeof boot>>['telemetryService'];

/** Captures one event and returns its single sent body. */
async function captureOne(
  real: Real,
  event: string,
  props?: Record<string, unknown>
): Promise<Body> {
  const before = sent.length;
  real.capture(event as never, props as never);
  await Promise.resolve();
  const mine = sent.slice(before).filter((r) => r.body.event === event);
  if (mine.length !== 1) throw new Error(`${event} sent ${mine.length}×`);
  return mine[0]!.body;
}

class Capture implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly event: string,
    readonly props: Record<string, unknown>
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    checkBody(await captureOne(real, this.event, this.props), model.user, this.props);
  }
  toString = () => `capture(${this.event}, ${JSON.stringify(this.props)})`;
}

class Identify implements fc.AsyncCommand<Model, Real> {
  constructor(readonly user: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    await real.identify(this.user, `id-${this.user}`, `${this.user}@example.test`);
    model.user = this.user;
    checkBody(await captureOne(real, 'app_closed'), model.user);
  }
  toString = () => `identify(${this.user})`;
}

class Clear implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real) {
    real.clearIdentity();
    model.user = null;
    checkBody(await captureOne(real, 'app_closed'), model.user);
  }
  toString = () => 'clear';
}

describe('telemetry payloads (property)', () => {
  it(
    'carry base props and identity, and only allowlisted primitives',
    async () => {
      const app = await boot('https://telemetry.example.test');
      try {
        const value = fc.oneof(
          fc.string({ maxLength: 20 }),
          fc.string({ minLength: 101, maxLength: 140 }).map((s) => `  ${s}  `),
          fc.integer(),
          fc.double(),
          fc.boolean(),
          fc.constant(null),
          fc.object({ maxDepth: 1 }),
          fc.array(fc.integer(), { maxLength: 3 })
        );
        const commands = fc.commands(
          [
            fc
              .record({
                event: fc.constantFrom(...EVENTS),
                props: fc.dictionary(fc.constantFrom(...ALLOWED, ...UNKNOWN), value, {
                  maxKeys: 5,
                }),
              })
              .map(({ event, props }) => new Capture(event, props)),
            fc.constantFrom('octo', 'cat').map((user) => new Identify(user)),
            fc.constant(null).map(() => new Clear()),
          ],
          { maxCommands: 10 }
        );
        await fc.assert(
          fc.asyncProperty(commands, async (cmds) => {
            app.telemetryService.clearIdentity();
            await fc.asyncModelRun(
              () => ({ model: { user: null }, real: app.telemetryService }),
              cmds
            );
          }),
          { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
        );
      } finally {
        await app.close();
      }
    },
    TIMEOUT_MS
  );

  it(
    'normalizes every host spelling (exhaustive)',
    async () => {
      for (const host of [
        'telemetry.example.test',
        'telemetry.example.test/',
        'https://telemetry.example.test',
        'https://telemetry.example.test//',
        ' https://telemetry.example.test/ ',
      ]) {
        const app = await boot(host);
        try {
          const before = sent.length;
          app.telemetryService.capture('app_closed' as never);
          await Promise.resolve();
          const urls = sent.slice(before).map((r) => r.url);
          if (urls.length !== 1 || urls[0] !== 'https://telemetry.example.test/capture/') {
            throw new Error(`${JSON.stringify(host)} → ${JSON.stringify(urls)}`);
          }
        } finally {
          await app.close();
        }
      }
    },
    TIMEOUT_MS
  );
});
