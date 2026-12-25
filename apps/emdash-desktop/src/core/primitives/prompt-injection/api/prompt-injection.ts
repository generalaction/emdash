export function buildPromptInjectionPayload(args: {
  providerId: string | undefined;
  text: string;
  forceBracketedPaste?: boolean;
}): string {
  const normalized = args.text
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '');
  const trimmed = normalized.trim();
  const hasMultilinePayload = trimmed.includes('\n');
  const shouldUseBracketedPaste =
    args.forceBracketedPaste || (args.providerId !== 'claude' && hasMultilinePayload);
  if (!shouldUseBracketedPaste) return trimmed;
  return `\x1b[200~${trimmed}\x1b[201~`;
}
