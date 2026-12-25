import { joinHostPath } from '@core/primitives/desktop-runtime/api';

export function defaultRepositoriesRoot(homeDirectory: string): string {
  return joinHostPath(homeDirectory, 'emdash', 'repositories');
}

// The built-in worktree root lives in the portable resolver module
// (`builtInWorktreeRootFor` in @core/primitives/project-settings/api) so
// placement, the settings page, and the create-task preview share one
// definition.
