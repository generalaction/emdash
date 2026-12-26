import { createEmitter, ok, type Result, type Unsubscribe } from '@emdash/shared';

export type MachineEvolveResult<State, Effect> = {
  state: State;
  effects?: readonly Effect[];
};

export type MachineDefinition<State, Command, Event, Effect, CommandError, Context = void> = {
  decide(state: State, command: Command, context: Context): Result<readonly Event[], CommandError>;
  evolve(state: State, event: Event): MachineEvolveResult<State, Effect>;
};

export type MachineBatch<State, Event, Effect> = {
  previous: State;
  state: State;
  events: readonly Event[];
  effects: readonly Effect[];
  changed: boolean;
};

export type Machine<State, Command, Event, Effect, CommandError, Context = void> = {
  current(): State;
  dispatch(command: Command, context: Context): Result<readonly Effect[], CommandError>;
  apply(...events: readonly Event[]): readonly Effect[];
  subscribe(listener: (batch: MachineBatch<State, Event, Effect>) => void): Unsubscribe;
};

export function createMachine<State, Command, Event, Effect, CommandError, Context = void>(
  definition: MachineDefinition<State, Command, Event, Effect, CommandError, Context>,
  initialState: State
): Machine<State, Command, Event, Effect, CommandError, Context> {
  let state = initialState;
  const batches = createEmitter<MachineBatch<State, Event, Effect>>();

  const fold = (events: readonly Event[]): readonly Effect[] => {
    if (events.length === 0) return [];

    const previous = state;
    const effects: Effect[] = [];

    for (const event of events) {
      const result = definition.evolve(state, event);
      state = result.state;
      effects.push(...(result.effects ?? []));
    }

    const batch = {
      previous,
      state,
      events,
      effects,
      changed: !Object.is(previous, state),
    } satisfies MachineBatch<State, Event, Effect>;
    batches.emit(batch);
    return effects;
  };

  return {
    current() {
      return state;
    },

    dispatch(command, context) {
      const decision = definition.decide(state, command, context);
      if (!decision.success) return decision;
      return ok(fold(decision.data));
    },

    apply(...events) {
      return fold(events);
    },

    subscribe(listener) {
      return batches.subscribe(listener);
    },
  };
}
