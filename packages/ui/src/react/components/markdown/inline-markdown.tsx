import { stripMarkdown } from './strip-markdown';

export interface InlineMarkdownProps {
  content: string;
  className?: string;
}

/**
 * Renders markdown as stripped plain text — no syntax characters, no line breaks.
 * Intended for compact single-line previews like issue descriptions.
 */
export function InlineMarkdown({ content, className }: InlineMarkdownProps) {
  return <div className={className}>{stripMarkdown(content)}</div>;
}
