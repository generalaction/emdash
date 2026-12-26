import type {
  CheckoutSelector,
  GitFilePath,
  RepositorySelector,
} from '@emdash/core/runtimes/git/api';
import { hostPathFromNative, portablePath } from '@core/primitives/desktop-runtime/api';

export function repositorySelector(nativePath: string): RepositorySelector {
  return { repository: hostPathFromNative(nativePath) };
}

export function checkoutSelector(nativePath: string): CheckoutSelector {
  return { checkout: hostPathFromNative(nativePath) };
}

export function gitFilePath(relativePath: string): GitFilePath {
  return portablePath(relativePath.replaceAll('\\', '/')) as GitFilePath;
}

export function gitErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
    const type = (error as { type?: unknown }).type;
    if (typeof type === 'string') return type.replaceAll('_', ' ');
  }
  return String(error);
}
