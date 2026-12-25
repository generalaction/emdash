import { Button, useToast } from '@emdash/ui/react/primitives';
import { Loader2, LogIn, LogOut, User } from 'lucide-react';
import { useState } from 'react';
import {
  useAccountHealth,
  useAccountSession,
  useAccountSignIn,
  useAccountSignOut,
} from '@core/features/account/api/browser/useAccount';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { ServerUnavailableMessage } from './ServerUnavailableMessage';

export function AccountTab() {
  const { data: session, isLoading, isError, isFetching, refetch } = useAccountSession();
  const { data: serverAvailable } = useAccountHealth();
  const signInMutation = useAccountSignIn();
  const signOutMutation = useAccountSignOut();
  const { toast } = useToast();
  const openConfirmSignOut = useOpenModal('confirmActionModal');
  const [error, setError] = useState<string | null>(null);

  const user = session?.user ?? null;
  const isSignedIn = session?.isSignedIn ?? false;
  const hasAccount = session?.hasAccount ?? false;
  const displayName = user?.name?.trim() || user?.username || '';

  const handleSignIn = async () => {
    setError(null);
    try {
      const result = await signInMutation.mutateAsync(undefined);
      if (!result.success) {
        const message = result.error || 'Sign in failed';
        setError(message);
        toast.error('Sign in failed', { description: message });
        return;
      }
      if (result.providerTokenWarning) {
        toast.warning('Signed in, but GitHub was not connected', {
          description: result.providerTokenWarning,
        });
        return;
      }
      toast('Signed in to Emdash', {
        description: result.user
          ? `Connected as ${result.user.name?.trim() || result.user.username}`
          : 'Signed in',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sign in failed';
      setError(message);
      toast.error('Sign in failed', { description: message });
    }
  };

  const performSignOut = async () => {
    try {
      const result = await signOutMutation.mutateAsync();
      if (!result.success) toast.error('Sign out failed', { description: result.error });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sign out failed';
      toast.error('Sign out failed', { description: message });
    }
  };

  const handleSignOut = () => {
    void openConfirmSignOut({
      title: 'Sign out of Emdash?',
      description: 'You will need to sign in again to reconnect your Emdash account.',
      confirmLabel: 'Sign Out',
      variant: 'default',
    }).then((outcome) => {
      if (outcome.success) void performSignOut();
    });
  };

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading account...
      </div>
    );
  }

  // After a failed refetch, `session` still holds the last session that was read.
  const readError = isError ? (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-destructive">Could not read your Emdash account.</p>
      <Button
        type="button"
        variant="secondary"
        className="w-fit"
        onClick={() => void refetch()}
        disabled={isFetching}
      >
        Try again
      </Button>
    </div>
  ) : null;

  if (!session && readError) return readError;

  if (isSignedIn && user) {
    return (
      <div className="flex flex-col gap-3">
        {readError}
        <div className="flex items-center gap-3">
          {user.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={displayName}
              className="h-10 w-10 rounded-full border border-border/60"
            />
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-full border border-border/60 bg-muted">
              <User className="h-6 w-6 text-muted-foreground" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">{displayName}</p>
            {user.email && <p className="text-xs text-foreground-muted">{user.email}</p>}
          </div>
          <Button
            variant="secondary"
            size="xs"
            onClick={handleSignOut}
            disabled={signOutMutation.isPending}
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </Button>
        </div>
      </div>
    );
  }

  if (hasAccount && !isSignedIn) {
    return (
      <div className="flex flex-col gap-3">
        {readError}
        <div>
          <p className="text-sm font-medium text-foreground">Session expired</p>
          <p className="text-xs text-muted-foreground">
            Sign in again to reconnect your Emdash account.
          </p>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {serverAvailable === false ? (
          <ServerUnavailableMessage />
        ) : (
          <Button
            type="button"
            className="w-fit"
            onClick={() => void handleSignIn()}
            disabled={signInMutation.isPending}
          >
            <LogIn className="h-3.5 w-3.5" />
            {signInMutation.isPending ? 'Signing in...' : 'Sign In'}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {readError}
      <div>
        <p className="text-sm font-medium text-foreground">Emdash Account</p>
        <p className="text-xs text-muted-foreground">
          Create an Emdash account to automatically connect GitHub using OAuth2.
        </p>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {serverAvailable === false ? (
        <ServerUnavailableMessage />
      ) : (
        <Button
          type="button"
          className="w-fit"
          onClick={() => void handleSignIn()}
          disabled={signInMutation.isPending}
        >
          <LogIn className="h-3.5 w-3.5" />
          {signInMutation.isPending ? 'Creating account...' : 'Create Account'}
        </Button>
      )}
    </div>
  );
}
