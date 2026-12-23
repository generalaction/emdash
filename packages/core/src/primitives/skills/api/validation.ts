import type { SkillFrontmatter } from './types';

type BlockScalarStyle = 'literal' | 'folded';

const DEVICE_NAMES = new Set(
  ['con', 'prn', 'aux', 'nul'].concat(
    [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`com${n}`, `lpt${n}`])
  )
);
const NAME_RULE = 'Name must be lowercase letters, numbers, and hyphens (1-64 chars).';

/**
 * A Windows device name, with any extension or trailing dots and spaces (`con`, `CON`, `con.txt`,
 * `nul.`, `aux `). Linear: trailing dots and spaces are trimmed, the stem is cut at the first dot.
 */
function isDeviceName(name: string): boolean {
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--;
  const dot = name.indexOf('.');
  return DEVICE_NAMES.has(name.slice(0, dot >= 0 && dot < end ? dot : end).toLowerCase());
}

/** A new skill's name. Device names are refused everywhere, so the skill also works on Windows. */
export function isValidSkillName(name: string): boolean {
  return skillNameProblem(name) === null;
}

/** Why `name` is not a valid name for a new skill, or null when it is. */
export function skillNameProblem(name: string): string | null {
  // No file name is longer than 255 characters; nothing longer is matched at all.
  if (name.length > 255) return NAME_RULE;
  if (isDeviceName(name)) return 'This name is reserved by Windows.';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name) || name.includes('--')) return NAME_RULE;
  return null;
}

/**
 * A name that can only mean a direct child of the skills directory: one path segment, not `.`,
 * `..` or Emdash's own `.emdash` folder, with no separator or NUL, and not ending in a dot or a
 * space (Windows drops those, which could turn `.. ` into `..`). Any other folder the skills
 * directory holds passes, whatever its name; new skills still need `isValidSkillName`.
 */
export function isSkillFolderName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.emdash' &&
    isUnicodeScalarString(name) &&
    !/[/\\\0]/.test(name) &&
    !name.endsWith('.') &&
    !name.endsWith(' ')
  );
}

/** Node's Windows filesystem bindings cannot encode an unpaired UTF-16 surrogate. */
function isUnicodeScalarString(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff || Number.isNaN(next)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function parseFrontmatter(content: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return {
      frontmatter: { name: '', description: '' },
      body: content,
    };
  }

  const yamlBlock = match[1];
  const body = match[2];
  const frontmatter: Record<string, string> = {};
  const lines = yamlBlock.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    const blockScalarStyle = getBlockScalarStyle(value);
    if (blockScalarStyle) {
      const { value: blockValue, nextIndex } = parseBlockScalar(lines, i, blockScalarStyle);
      value = blockValue;
      i = nextIndex;
    } else {
      const { value: flowValue, nextIndex } = parseFlowScalar(lines, i, value);
      value = unquoteYamlValue(flowValue);
      i = nextIndex;
    }
    if (key) frontmatter[key] = value;
  }

  return {
    frontmatter: {
      name: frontmatter.name || '',
      description: frontmatter.description || '',
      license: frontmatter.license,
      compatibility: frontmatter.compatibility,
      'allowed-tools': frontmatter['allowed-tools'],
    },
    body,
  };
}

export function generateSkillMd(name: string, description: string, body?: string): string {
  const escapedName = escapeYamlDoubleQuoted(name);
  const escapedDesc = escapeYamlDoubleQuoted(description);
  const defaultBody = `# ${name}\n\n${description}\n`;
  const content = body && body.trim() ? body.trim() : defaultBody;
  return `---
name: "${escapedName}"
description: "${escapedDesc}"
---

${content}
`;
}

function getBlockScalarStyle(value: string): BlockScalarStyle | null {
  if (/^\|[+-]?$/.test(value)) return 'literal';
  if (/^>[+-]?$/.test(value)) return 'folded';
  return null;
}

function parseBlockScalar(
  lines: string[],
  headerIndex: number,
  style: BlockScalarStyle
): { value: string; nextIndex: number } {
  const headerIndent = countIndent(lines[headerIndex]);
  const blockLines: string[] = [];
  let nextIndex = headerIndex;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() && countIndent(line) <= headerIndent) break;
    blockLines.push(line);
    nextIndex = i;
  }

  const contentIndent = Math.min(
    ...blockLines.filter((line) => line.trim()).map((line) => countIndent(line))
  );
  const normalizedLines = blockLines.map((line) =>
    Number.isFinite(contentIndent) ? line.slice(contentIndent) : ''
  );

  if (style === 'folded') {
    return {
      value: normalizedLines.join(' ').replace(/\s+/g, ' ').trim(),
      nextIndex,
    };
  }
  return { value: normalizedLines.join('\n').trim(), nextIndex };
}

/**
 * A plain or quoted value. It may start on the line after its key and continue over more indented
 * lines, whose breaks become spaces. The more indented lines are consumed either way, so the keys
 * of a nested value such as `metadata:` never replace the skill's own.
 */
function parseFlowScalar(
  lines: string[],
  headerIndex: number,
  firstLine: string
): { value: string; nextIndex: number } {
  const headerIndent = countIndent(lines[headerIndex]);
  let firstPart = '';
  let text = firstLine;
  let nextIndex = headerIndex;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() && countIndent(line) <= headerIndent) break;
    nextIndex = i;
    const part = line.trim();
    // A line starting with "#" is a comment, unless a quoted value is still open.
    if (!part || (part.startsWith('#') && !hasOpenQuote(text))) continue;
    firstPart ||= part;
    text = text ? `${text} ${part}` : part;
  }

  const isList = !firstLine && /^-(?:\s|$)/.test(firstPart);
  return { value: isList ? '' : text, nextIndex };
}

function hasOpenQuote(text: string): boolean {
  if (text.startsWith('"')) return !/^"(?:[^"\\]|\\.)*"/.test(text);
  if (text.startsWith("'")) return !/^'(?:[^']|'')*'(?!')/.test(text);
  return false;
}

function countIndent(line: string): number {
  return line.match(/^\s*/)?.[0].length ?? 0;
}

const YAML_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

function unquoteYamlValue(value: string): string {
  const wasDoubleQuoted = value.startsWith('"') && value.endsWith('"');
  const wasSingleQuoted = value.startsWith("'") && value.endsWith("'");
  if (wasDoubleQuoted) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\nrt])/g, (_, char: string) => YAML_ESCAPES[char] ?? char);
  }
  if (wasSingleQuoted) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function escapeYamlDoubleQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
