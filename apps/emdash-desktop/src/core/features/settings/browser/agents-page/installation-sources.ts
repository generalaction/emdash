import type {
  DependencyStatus,
  HostDependencySelection,
  Installation,
  InstallOption,
  Provenance,
  SelectedSource,
} from '@core/primitives/agents/api';
import { humanizeMethod } from '@core/primitives/agents/browser/install-command-row';

export function toSelection(
  ref: Exclude<SelectedSource, { kind: 'path' | 'cli' }>
): HostDependencySelection {
  if (ref.kind === 'pinned') return { kind: 'path', path: ref.realpath };
  // auto and method → null (clear override)
  return null;
}

export function provenanceLabel(provenance: Provenance): string {
  const { kind } = provenance;
  if (kind === 'manual') return 'Manual';
  if (kind === 'version-manager') return 'Version manager';
  if (kind === 'unknown') return 'Unknown';
  return humanizeMethod(kind);
}

/** A flattened entry for the source-switcher menu. */
export type SourceRow = {
  ref: SelectedSource;
  label: string;
  status: DependencyStatus;
  recommended?: boolean;
  /** Short display path (pathEntry or realpath, truncated). Only for detected rows. */
  displayPath?: string;
};

function shortPath(p: string | null): string | undefined {
  if (!p) return undefined;
  return p.length > 40 ? '…' + p.slice(-37) : p;
}

/**
 * Rows for enumerated discovered installations (from `which -a` enumeration).
 * Each is selectable as { kind: 'pinned', realpath }.
 * Label shows provenance + version + short path.
 */
export function detectedInstallationRows(installations: Installation[]): SourceRow[] {
  return installations
    .filter((i) => i.id !== 'path' && i.id !== 'cli')
    .map((i) => {
      const methodLabel = provenanceLabel(i.provenance);
      const versionPart = i.version ? ` v${i.version}` : '';
      const path = i.pathEntry ?? i.realpath;
      return {
        ref: { kind: 'pinned', realpath: i.realpath } as SelectedSource,
        label: `${methodLabel}${versionPart}`,
        status: i.status,
        displayPath: shortPath(path),
      };
    });
}

/**
 * Rows for install options whose method is NOT already detected on this host.
 * These are "install" recipes, not selectable as a current source.
 */
export function installOptionRows(
  installOptions: InstallOption[],
  installations: Installation[]
): SourceRow[] {
  const detectedKinds = new Set(
    installations.filter((i) => i.id !== 'path' && i.id !== 'cli').map((i) => i.provenance.kind)
  );
  return installOptions
    .filter((o) => !detectedKinds.has(o.method))
    .map((o) => ({
      ref: { kind: 'method', method: o.method },
      label: o.label ?? humanizeMethod(o.method),
      status: 'missing' as const,
      recommended: o.recommended,
    }));
}

/**
 * Builds the full source rows for the source-switcher menu.
 *
 * Order:
 *   1. Auto — follows the current PATH winner
 *   2. Detected installations (real binaries found by `which -a`, selectable as pinned)
 *   3. Install options whose method is not yet detected (install actions)
 *   4. Path override
 *   5. CLI override
 */
export function buildSourceRows(
  installOptions: InstallOption[],
  installations: Installation[]
): SourceRow[] {
  const rows: SourceRow[] = [];

  // Auto row — a policy ("follow the PATH winner"), not a concrete install.
  // It never carries an "Installed" badge; instead the sublabel shows what it
  // currently resolves to so the user can see where auto points.
  const autoInst = installations.find((i) => i.id !== 'path' && i.id !== 'cli');
  rows.push({
    ref: { kind: 'auto' },
    label: 'Auto',
    status: autoInst?.status ?? 'missing',
    displayPath: autoInst ? shortPath(autoInst.pathEntry ?? autoInst.realpath) : undefined,
  });

  rows.push(...detectedInstallationRows(installations));

  rows.push(...installOptionRows(installOptions, installations));

  const pathInst = installations.find((i) => i.id === 'path');
  rows.push({
    ref: { kind: 'path', path: pathInst?.pathEntry ?? '' },
    label: 'Path Override',
    status: pathInst?.status ?? 'missing',
  });

  const cliInst = installations.find((i) => i.id === 'cli');
  rows.push({
    ref: { kind: 'cli', command: cliInst?.pathEntry ?? '' },
    label: 'CLI Override',
    status: cliInst?.status ?? 'missing',
  });

  return rows;
}

/**
 * Derives a SelectedSource from the current `used` value.
 * Falls back to { kind: 'auto' } when undefined.
 */
export function refFromUsed(used: SelectedSource | undefined): SelectedSource {
  return used ?? { kind: 'auto' };
}

/**
 * Derives the initial selectedSource for an agent:
 *   1. A non-auto persisted override (user previously chose explicitly) — use it.
 *   2. Agent is uninstalled + a recommended install option exists — pre-select it.
 *   3. Otherwise fall back to auto.
 */
export function seedSource(
  used: SelectedSource | undefined,
  status: string,
  installOptions: InstallOption[]
): SelectedSource {
  const liveRef = refFromUsed(used);
  if (liveRef.kind !== 'auto') return liveRef;
  if (status !== 'available') {
    const recommended = installOptions.find((o) => o.recommended);
    if (recommended) return { kind: 'method', method: recommended.method };
  }
  return { kind: 'auto' };
}
