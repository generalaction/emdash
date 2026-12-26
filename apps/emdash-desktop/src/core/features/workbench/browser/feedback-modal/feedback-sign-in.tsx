import { Button, Dialog, Spinner, useToast } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import { useAccountSession, useAccountSignIn } from '@core/features/account/api/browser/useAccount';
import { GitHubIssueLink } from './github-issue-link';

/** Replaces the feedback form until an Emdash session is available. */
export function FeedbackSignIn({
  notice,
  onSignedIn,
}: {
  /** Why the user has to sign in again, when a submission was refused. */
  notice: string | null;
  onSignedIn: () => void;
}) {
  const { data: session, isPending, isFetching, refetch } = useAccountSession();
  const { mutateAsync: signIn } = useAccountSignIn();
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const { toast } = useToast();

  const handleSignIn = async () => {
    setSigningIn(true);
    setSignInError(null);
    try {
      const result = await signIn(undefined);
      if (!result.success) {
        setSignInError(result.error || 'Sign in failed');
        return;
      }
      if (result.providerTokenWarning) {
        toast.warning('Signed in, but GitHub was not connected', {
          description: result.providerTokenWarning,
        });
      }
      onSignedIn();
      // Stay in the pending state until the session is read and the form replaces this view.
      await refetch();
    } catch (error) {
      setSignInError(error instanceof Error ? error.message : 'Sign in failed');
    } finally {
      setSigningIn(false);
    }
  };

  if (isPending) {
    return (
      <Dialog.Body>
        <div
          role="status"
          className="flex items-center justify-center gap-2 py-10 text-sm text-foreground-muted"
        >
          <Spinner size="sm" />
          <span>Loading account...</span>
        </div>
      </Dialog.Body>
    );
  }

  const error = signInError ?? notice;
  return (
    <>
      <Dialog.Body>
        <div className="flex flex-col gap-3 pt-0.5 text-sm">
          {session ? (
            <p>Sign in to your Emdash account to send feedback from the app.</p>
          ) : (
            <p role="alert">Could not read your Emdash account.</p>
          )}
          <p className="text-foreground-muted">
            You can also report bugs and request features on GitHub without signing in to Emdash.
          </p>
          {signingIn ? (
            <p className="text-foreground-muted">Finish signing in in your browser.</p>
          ) : null}
          {error ? (
            <p className="text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog.Body>
      <Dialog.Footer className="items-center">
        <GitHubIssueLink />
        {session ? (
          <Button
            type="button"
            variant="primary"
            className="gap-2 px-4"
            onClick={() => void handleSignIn()}
            disabled={signingIn}
            aria-busy={signingIn}
          >
            {signingIn ? <Spinner size="sm" /> : null}
            <span>{signingIn ? 'Signing in...' : 'Sign in'}</span>
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            Try again
          </Button>
        )}
      </Dialog.Footer>
    </>
  );
}
