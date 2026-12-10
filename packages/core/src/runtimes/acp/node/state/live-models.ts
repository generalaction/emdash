import { type LeasedLiveModelProvider } from '@emdash/wire/rpc';
import {
  cell,
  derived,
  expose,
  family,
  snapshot,
  type Cell,
  type Family,
  type Readable,
} from '@emdash/wire/state';
import {
  acceptsProviderValue,
  acpApiContract,
  initialSessionConfigState,
  type AgentState,
  type PlanState,
  type QueuedPrompt,
  type SessionConfigState,
  type SessionMcpServer,
  type SessionState,
  type SessionSummary,
  type SessionUsage,
  type TerminalState,
  type TranscriptSubagent,
} from '#runtimes/acp/api';

export const closedSessionState: SessionState = {
  lifecycle: 'closed',
  activeTurnId: null,
  transcript: null,
  pendingPermissions: [],
  lastStopReason: null,
  lastTurnErrored: false,
  queuedPrompts: [],
  agentTurnActive: false,
  backgroundAgentCount: 0,
  isGenerating: false,
  canSubmit: false,
  canCancel: false,
};

export const suspendedSessionState: SessionState = {
  ...closedSessionState,
  suspended: true,
  canSubmit: true,
};

const EMPTY_AGENTS: AgentState[] = [];
const EMPTY_TERMINALS: TerminalState[] = [];
const EMPTY_MCP_SERVERS: SessionMcpServer[] = [];
Object.freeze(EMPTY_AGENTS);
Object.freeze(EMPTY_TERMINALS);
Object.freeze(EMPTY_MCP_SERVERS);

export type ActivationSnapshot = {
  state: SessionState;
  config: SessionConfigState;
  usage: SessionUsage | null;
  plan: PlanState | null;
  agents: readonly AgentState[];
  terminals: readonly TerminalState[];
  mcpServers: readonly SessionMcpServer[];
};

export type RetainedConfiguredState = {
  options?: Record<string, string | boolean>;
};

export type RetainedPresentation = {
  configured: RetainedConfiguredState;
  lastKnownCapabilities: SessionConfigState;
  lastKnownMcpServers: readonly SessionMcpServer[];
  lastKnownUsage: SessionUsage | null;
  observedAt: number | null;
};

export type SessionProjectionSource =
  | { kind: 'closed' }
  | {
      kind: 'suspended';
      retained?: RetainedPresentation;
      transcript?: SessionState['transcript'];
      returnedPrompts?: readonly QueuedPrompt[];
    }
  | { kind: 'active'; snapshot: ActivationSnapshot };

export type SessionLiveModels = {
  source: Cell<SessionProjectionSource>;
  states: {
    state: Readable<SessionState | undefined>;
    config: Readable<SessionConfigState | undefined>;
    usage: Readable<SessionUsage | null | undefined>;
    plan: Readable<PlanState | null | undefined>;
    agents: Readable<AgentState[] | undefined>;
    terminals: Readable<TerminalState[] | undefined>;
    mcpServers: Readable<SessionMcpServer[] | undefined>;
  };
};
export type SessionsListModel = {
  states: {
    list: Cell<Record<string, SessionSummary>>;
  };
};
export type AcpSessionLiveHost = LeasedLiveModelProvider<typeof acpApiContract.session> & {
  models: Family<string, SessionLiveModels>;
};
export type AcpSessionsLiveHost = LeasedLiveModelProvider<typeof acpApiContract.sessions> & {
  model: SessionsListModel;
};
export type SubagentSnapshot = {
  state: SessionState;
  config: SessionConfigState;
  info: TranscriptSubagent | null;
};
export type SubagentLiveModel = {
  state: Cell<SessionState | undefined>;
  config: Cell<SessionConfigState | undefined>;
  info: Cell<TranscriptSubagent | null | undefined>;
};
export type AcpSubagentLiveHost = LeasedLiveModelProvider<typeof acpApiContract.subagent> & {
  models: Family<string, SubagentLiveModel>;
};

export function subagentModelKey(conversationId: string, sessionId: string): string {
  return JSON.stringify([conversationId, sessionId]);
}

/**
 * Subagent models are created when observed, seeded from `read`; the runtime then updates
 * the models that exist (`models.peekMember`) as the subagent's transcript changes.
 */
export function createAcpSubagentLiveHost(
  read: (conversationId: string, sessionId: string) => SubagentSnapshot | undefined
): AcpSubagentLiveHost {
  const models = family<string, SubagentLiveModel>(
    (key) => {
      const [conversationId, sessionId] = JSON.parse(key) as [string, string];
      const current = read(conversationId, sessionId);
      return {
        state: cell<SessionState | undefined>(current?.state, { name: 'acp-subagent-state' }),
        config: cell<SessionConfigState | undefined>(current?.config, {
          name: 'acp-subagent-config',
        }),
        info: cell<TranscriptSubagent | null | undefined>(current?.info, {
          name: 'acp-subagent-info',
        }),
      };
    },
    { key: (key) => key, name: 'acp-subagent-projections' }
  );
  const model = (key: { conversationId: string; sessionId: string }) =>
    models(subagentModelKey(key.conversationId, key.sessionId));
  const provider = expose(
    acpApiContract.subagent,
    {
      state: (key) => model(key).state,
      config: (key) => wireConfig(model(key).config),
      info: (key) => model(key).info,
    },
    { publish: 'diff' }
  );
  return {
    ...provider,
    models,
    async dispose() {
      await provider.dispose();
      await models.dispose();
    },
  };
}

export function createAcpSessionLiveHost(): AcpSessionLiveHost {
  const models = family<string, SessionLiveModels>(() => createProjection(), {
    key: (conversationId) => conversationId,
    name: 'acp-session-projections',
  });
  const provider = expose(
    acpApiContract.session,
    {
      state: (key) => models(key.conversationId).states.state,
      config: (key) => wireConfig(models(key.conversationId).states.config),
      usage: (key) => models(key.conversationId).states.usage,
      plan: (key) => models(key.conversationId).states.plan,
      agents: (key) => models(key.conversationId).states.agents,
      terminals: (key) => models(key.conversationId).states.terminals,
      mcpServers: (key) => models(key.conversationId).states.mcpServers,
    },
    { publish: 'diff' }
  );
  return {
    ...provider,
    models,
    async dispose() {
      await provider.dispose();
      await models.dispose();
    },
  };
}

export function createAcpSessionsLiveHost(): AcpSessionsLiveHost {
  const model = { states: { list: cell<Record<string, SessionSummary>>({}) } };
  return Object.assign(
    expose(
      acpApiContract.sessions,
      {
        list: model.states.list,
      },
      { publish: { list: 'diff' } }
    ),
    { model }
  );
}

export type {
  AgentState,
  PlanState,
  SessionConfigState,
  SessionMcpServer,
  SessionState,
  SessionSummary,
  SessionUsage,
  TerminalState,
};

// Session and child projections are shared by all clients. Keep the 13.3 field readable
// even when two desktops with different protocol minors observe the same worker.
function wireConfig(source: Readable<SessionConfigState | undefined>) {
  return derived(() => {
    const config = snapshot(source).value;
    return config && compatibleConfig(config);
  });
}

export function persistedPresentation(retained: RetainedPresentation): RetainedPresentation {
  return { ...retained, lastKnownCapabilities: compatibleConfig(retained.lastKnownCapabilities) };
}

function compatibleConfig(config: SessionConfigState): SessionConfigState {
  if (!config.options) return config;
  let mixed = false;
  const options = config.options.map((option) => {
    if (
      option.type !== 'select' ||
      !option.options.some((item) => 'group' in item) ||
      !option.options.some((item) => 'value' in item)
    )
      return option;
    mixed = true;
    const groupIds = new Set(
      option.options.flatMap((item) => ('group' in item ? [item.group] : []))
    );
    return {
      ...option,
      options: option.options.map((item) => {
        if ('group' in item) return item;
        let group = `choice:${item.value}`;
        while (groupIds.has(group)) group = `:${group}`;
        groupIds.add(group);
        return { group, name: '', ungrouped: true as const, options: [item] };
      }),
    };
  });
  return mixed ? { ...config, options } : config;
}

function createProjection(): SessionLiveModels {
  const source = cell<SessionProjectionSource>({ kind: 'closed' }, { name: 'acp-session-source' });
  const retainedSlice = <T>(
    readActive: (current: ActivationSnapshot) => T,
    readRetained: (retained: RetainedPresentation) => T,
    inactive: T,
    name: string
  ) =>
    derived(
      () => {
        const current = snapshot(source).value;
        if (current.kind === 'active') return readActive(current.snapshot);
        if (current.kind === 'suspended' && current.retained) {
          return readRetained(current.retained);
        }
        return inactive;
      },
      { name }
    );

  return {
    source,
    states: {
      state: derived(
        () => {
          const current = snapshot(source).value;
          if (current.kind === 'active') return current.snapshot.state;
          if (current.kind !== 'suspended') return closedSessionState;
          if (!current.transcript && !current.returnedPrompts?.length) return suspendedSessionState;
          return {
            ...suspendedSessionState,
            transcript: current.transcript ?? null,
            ...(current.returnedPrompts?.length
              ? { returnedPrompts: [...current.returnedPrompts] }
              : {}),
          };
        },
        { name: 'acp-session-state' }
      ),
      config: retainedSlice(
        (current) => current.config,
        suspendedConfig,
        initialSessionConfigState,
        'acp-session-config'
      ),
      usage: retainedSlice(
        (current) => current.usage,
        (retained) => retained.lastKnownUsage,
        null,
        'acp-session-usage'
      ),
      plan: retainedSlice(
        (current) => current.plan,
        () => null,
        null,
        'acp-session-plan'
      ),
      agents: retainedSlice(
        (current) => asMutable(current.agents),
        () => EMPTY_AGENTS,
        EMPTY_AGENTS,
        'acp-session-agents'
      ),
      terminals: retainedSlice(
        (current) => asMutable(current.terminals),
        () => EMPTY_TERMINALS,
        EMPTY_TERMINALS,
        'acp-session-terminals'
      ),
      mcpServers: retainedSlice(
        (current) => asMutable(current.mcpServers),
        (retained) => asMutable(retained.lastKnownMcpServers),
        EMPTY_MCP_SERVERS,
        'acp-session-mcp-servers'
      ),
    },
  };
}

export function emptyRetainedPresentation(
  configured: RetainedConfiguredState
): RetainedPresentation {
  return {
    configured,
    lastKnownCapabilities: initialSessionConfigState,
    lastKnownMcpServers: EMPTY_MCP_SERVERS,
    lastKnownUsage: null,
    observedAt: null,
  };
}

export function retainedConfig(retained: RetainedPresentation): SessionConfigState {
  const { configured, lastKnownCapabilities } = retained;
  return {
    ...lastKnownCapabilities,
    configuredOptions: configured.options,
  };
}

/**
 * Suspended projection overlays accepted `configured.options` onto retained
 * provider catalog entries so option changes made while suspended appear
 * immediately in the picker before the provider wakes.
 */
function suspendedConfig(retained: RetainedPresentation): SessionConfigState {
  const base = retainedConfig(retained);
  const configured = retained.configured.options;
  if (!configured || !base.options) return base;
  let changed = false;
  const options = base.options.map((option) => {
    const desired = configured[option.id];
    if (
      desired === undefined ||
      desired === option.currentValue ||
      !acceptsProviderValue(option, desired)
    ) {
      return option;
    }
    changed = true;
    return option.type === 'boolean'
      ? { ...option, currentValue: desired as boolean }
      : { ...option, currentValue: desired as string };
  });
  return changed ? { ...base, options } : base;
}

function asMutable<T>(value: readonly T[]): T[] {
  return value as T[];
}
