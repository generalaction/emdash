/**
 * @vitest-environment jsdom
 */
import type { HostAbsolutePath } from '@emdash/core/primitives/path/api';
import type { DirectoryEntry } from '@emdash/core/runtimes/files/api';
import { ok } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import type * as uiComponents from '@emdash/ui/react/components';
import { toast } from '@emdash/ui/react/primitives';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectDirectoryPicker,
  type ProjectDirectoryPickerClient,
} from './project-directory-picker';

const picker = vi.hoisted(() => ({
  createFolder: undefined as
    | ((parentPath: string, name: string) => void | Promise<void>)
    | undefined,
}));

// The real selector, plus a handle on the callback its "New folder" dialog submits to.
vi.mock('@emdash/ui/react/components', async (importOriginal) => {
  const actual = await importOriginal<typeof uiComponents>();
  return {
    ...actual,
    DirectorySelector: (props: ComponentProps<typeof actual.DirectorySelector>) => {
      picker.createFolder = props.onCreateFolder;
      return createElement(actual.DirectorySelector, props);
    },
  };
});

const homeRoot: HostAbsolutePath = {
  root: { kind: 'posix' },
  segments: ['home', 'dev'],
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ProjectDirectoryPicker', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('lists the browsed remote directory once, folders first', async () => {
    const listHostDirectory = vi.fn(async () =>
      ok({
        entries: [
          entry('notes.txt', 'file'),
          entry('repo', 'directory', true),
          entry('plain', 'directory'),
        ],
      })
    );
    const getProjectsClient = async () =>
      ({ listHostDirectory }) as unknown as ProjectDirectoryPickerClient;
    const props = {
      strategy: 'ssh' as const,
      connectionId: 'machine-1',
      initialPath: '/home/dev',
      homePath: '/home/dev',
      homePending: false,
      homeError: null,
      value: '/home/dev',
      getProjectsClient,
      onSelect: vi.fn(),
    };

    await act(async () => root.render(createElement(ProjectDirectoryPicker, props)));
    await act(async () => {
      await waitFor(() => container.textContent?.includes('repo') ?? false);
    });

    expect(listHostDirectory).toHaveBeenCalledExactlyOnceWith({
      host: { type: 'ssh', connectionId: 'machine-1' },
      path: homeRoot,
    });
    const text = container.textContent ?? '';
    expect(text.indexOf('plain')).toBeLessThan(text.indexOf('notes.txt'));
    expect(text.indexOf('repo')).toBeLessThan(text.indexOf('notes.txt'));
    expect(text).not.toContain('Loading folder');

    await act(async () => root.render(createElement(ProjectDirectoryPicker, props)));
    expect(listHostDirectory).toHaveBeenCalledOnce();
  });

  it('shows why a directory cannot be listed', async () => {
    const listHostDirectory = vi.fn(async () => ({
      success: false as const,
      error: { type: 'permission-denied' as const, path: '/home/dev' },
    }));
    const getProjectsClient = async () =>
      ({ listHostDirectory }) as unknown as ProjectDirectoryPickerClient;

    await act(async () =>
      root.render(
        createElement(ProjectDirectoryPicker, {
          strategy: 'local',
          homePath: '/home/dev',
          homePending: false,
          homeError: null,
          value: '/home/dev',
          getProjectsClient,
          onSelect: vi.fn(),
        })
      )
    );
    await act(async () => {
      await waitFor(() => container.textContent?.includes('permission-denied') ?? false);
    });
  });

  it('a home lookup error does not hide a loaded listing', async () => {
    const listHostDirectory = vi.fn(async () => ok({ entries: [entry('repo', 'directory')] }));
    await render({ listHostDirectory }, { homePath: '', homeError: new Error('no home') });
    await act(async () => {
      await waitFor(() => listHostDirectory.mock.calls.length > 0);
    });

    expect(container.textContent).toContain('repo');
    expect(container.textContent).not.toContain('no home');
  });

  it('shows the home lookup error when nothing is listed', async () => {
    await render(
      { listHostDirectory: vi.fn() },
      { initialPath: '', homePath: '', homeError: new Error('no home') }
    );

    expect(container.textContent).toContain('no home');
  });

  it('shows an error when folder creation rejects', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const onSelect = vi.fn();
    const createHostDirectory = vi.fn(async () => {
      throw new Error('connection lost');
    });
    await render(
      { listHostDirectory: vi.fn(async () => ok({ entries: [] })), createHostDirectory },
      { onSelect }
    );

    await act(async () => picker.createFolder?.('/home/dev', 'new-folder'));

    expect(createHostDirectory).toHaveBeenCalledOnce();
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Could not create folder', {
      description: 'connection lost',
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  async function render(
    client: Record<string, unknown>,
    props: Partial<ComponentProps<typeof ProjectDirectoryPicker>>
  ) {
    await act(async () =>
      root.render(
        createElement(ProjectDirectoryPicker, {
          strategy: 'local',
          initialPath: '/home/dev',
          homePath: '/home/dev',
          homePending: false,
          homeError: null,
          value: '',
          getProjectsClient: async () => client as unknown as ProjectDirectoryPickerClient,
          onSelect: vi.fn(),
          ...props,
        })
      )
    );
  }
});

function entry(name: string, kind: DirectoryEntry['kind'], isRepository = false): DirectoryEntry {
  return { name, kind, size: 0, mtimeMs: 0, isRepository };
}
