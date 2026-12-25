import { createContext, useCallback, useContext, type ReactNode } from 'react';

export type OpenExternalLink = (href: string) => void;

const OpenExternalLinkContext = createContext<OpenExternalLink | undefined>(undefined);

export function ExternalLinkProvider({
  children,
  openExternalLink,
}: {
  readonly children: ReactNode;
  readonly openExternalLink: OpenExternalLink;
}) {
  return (
    <OpenExternalLinkContext.Provider value={openExternalLink}>
      {children}
    </OpenExternalLinkContext.Provider>
  );
}

export function useOpenExternalLink(): OpenExternalLink | undefined {
  return useContext(OpenExternalLinkContext);
}

export function openInPageFragment(href: string): boolean {
  if (!href.startsWith('#') || typeof window === 'undefined') return false;
  window.history.replaceState(window.history.state, '', href);
  if (typeof document !== 'undefined') {
    const rawTargetId = href.slice(1);
    let targetId = rawTargetId;
    try {
      targetId = decodeURIComponent(rawTargetId);
    } catch {
      targetId = rawTargetId;
    }
    const target = document.getElementById(targetId) ?? document.getElementsByName(targetId)[0];
    target?.scrollIntoView({ block: 'nearest' });
  }
  return true;
}

/**
 * Builds an `onOpenLink` handler for the @emdash/ui Markdown component: tries
 * the optional custom handler first (e.g. workspace-relative links), then
 * claims http(s) links and routes them through the app's open-external flow.
 */
export function useMarkdownLinkOpener(
  custom?: (href: string) => boolean | void
): (href: string) => boolean {
  const openExternalLink = useOpenExternalLink();
  return useCallback(
    (href: string) => {
      if (custom?.(href)) return true;
      if (openInPageFragment(href)) return true;
      if (/^https?:\/\//i.test(href)) {
        openExternalLink?.(href);
        return true;
      }
      return false;
    },
    [custom, openExternalLink]
  );
}
