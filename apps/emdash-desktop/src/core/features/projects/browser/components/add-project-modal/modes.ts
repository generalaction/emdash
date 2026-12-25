import { useState } from 'react';
import { repositoryNameError } from '@core/features/repository/api/browser/repository-name';
import { useRepositoryOwnerSelect } from '@core/features/repository/api/browser/use-repository-owner-select';
import type { ProjectPathInspection } from '@core/primitives/projects/api';

export function resolvePickTarget(
  pickedPath: string,
  inspection: ProjectPathInspection | undefined,
  initializeOverride: boolean | undefined
) {
  const enclosing = inspection?.enclosingRepository;
  const pickedProject = inspection?.isGitRepo ? inspection.existingProject : undefined;
  const canInitialize =
    !!inspection?.isDirectory &&
    !inspection.error &&
    !pickedProject &&
    (!inspection.isGitRepo || !!enclosing);
  const initGitRepository =
    canInitialize && (initializeOverride ?? enclosing?.hasTrackedFiles === false);
  const parentTarget = !initGitRepository && !pickedProject ? enclosing : undefined;
  return {
    pickedPath,
    enclosing,
    path: parentTarget?.path ?? pickedPath,
    initGitRepository,
    canInitialize,
    existingProject: pickedProject ?? parentTarget?.project,
  };
}

export type PickTarget = ReturnType<typeof resolvePickTarget>;
export type CreateRepositoryModeState = ReturnType<typeof useCreateRepositoryMode>;
export type CloneModeState = ReturnType<typeof useCloneMode>;

export function useCreateRepositoryMode(
  defaultPath: string,
  provider: 'github' | 'gitlab',
  accountId: string | null
) {
  const [repositoryName, setRepositoryName] = useState('');
  const [repositoryVisibility, setRepositoryVisibility] = useState<'public' | 'private'>('private');
  const [pathOverride, setPathOverride] = useState<string | undefined>(undefined);
  const path = pathOverride ?? defaultPath;
  const {
    owners,
    owner: repositoryOwner,
    errorMessage: repositoryOwnersErrorMessage,
    handleOwnerChange,
  } = useRepositoryOwnerSelect(provider, accountId);

  const handleRepositoryNameChange = (newRepositoryName: string) => {
    setRepositoryName(newRepositoryName);
  };

  const isValid =
    repositoryName.trim().length > 0 &&
    !repositoryNameError(provider, repositoryName) &&
    !!repositoryOwner &&
    path.trim().length > 0;

  return {
    repositoryName,
    repositoryOwner,
    repositoryVisibility,
    owners,
    repositoryOwnersErrorMessage,
    setRepositoryVisibility,
    path,
    setPath: setPathOverride,
    handleRepositoryNameChange,
    handleOwnerChange,
    isValid,
  };
}

export function useCloneMode(defaultPath: string) {
  const [repositoryUrl, setRepositoryUrl] = useState('');
  const [pathOverride, setPathOverride] = useState<string | undefined>(undefined);
  const path = pathOverride ?? defaultPath;

  const handleRepositoryUrlChange = (newRepositoryUrl: string) => {
    setRepositoryUrl(newRepositoryUrl);
  };

  const isValid = repositoryUrl.trim().length > 0 && path.trim().length > 0;

  return {
    repositoryUrl,
    path,
    setPath: setPathOverride,
    handleRepositoryUrlChange,
    isValid,
  };
}

export function extractRepoName(url: string): string {
  // Drops `scheme://host:port` or the `user@host:` of an scp-style remote.
  const path = url.trim().replace(/^[^/:]*:(?:\/\/[^/]*)?/, '');
  const lastSegment = path.split('/').filter(Boolean).at(-1) ?? '';
  return lastSegment.replace(/\.git$/, '');
}
