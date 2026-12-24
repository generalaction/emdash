import {
  EMDASH_EXECUTABLE_FIELDS,
  type EmdashExecutableConfig,
  type EmdashExecutableField,
} from '@emdash/core/primitives/emdash-config/api';

const LABELS: Record<EmdashExecutableField, string> = {
  prepare: 'Prepare script',
  setup: 'Setup script',
  run: 'Run script',
  teardown: 'Teardown script',
  shellSetup: 'Shell setup (runs in every new terminal and agent session)',
};

/** Spells out invisible and direction-changing characters, which could disguise a command. */
export function visibleCommandText(command: string): string {
  return command.replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/gu, (character) => {
    return `\\u{${character.codePointAt(0)!.toString(16)}}`;
  });
}

/** The exact commands a config would run, in full: nothing is truncated or scrolled away. */
export function CommandList({ commands }: { commands: EmdashExecutableConfig }) {
  return (
    <dl className="flex flex-col gap-2">
      {EMDASH_EXECUTABLE_FIELDS.map((field) => {
        const command = commands[field];
        if (command === undefined) return null;
        return (
          <div key={field} className="flex flex-col gap-1">
            <dt className="text-xs text-foreground-muted">{LABELS[field]}</dt>
            <dd
              data-command={field}
              className="rounded-md bg-background-quaternary-1 px-2 py-1.5 font-mono text-xs wrap-anywhere whitespace-pre-wrap text-foreground"
            >
              {visibleCommandText(command)}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
