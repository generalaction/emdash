import { readFile, stat } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { parseAst } from 'rolldown/parseAst';
import type { AdapterAsset } from './adapter-assets';
import { adapterAssetFileName } from './adapter-assets';

export const ADAPTER_BUNDLE_MAX_BYTES = 15 * 1024 * 1024;

const builtinModuleNames = new Set(builtinModules);

export type AdapterBundleValidationOptions = {
  readonly adapterDirectory: string;
  readonly assets: readonly AdapterAsset[];
  readonly maxBytes?: number;
};

export async function validateAdapterBundleAssets(
  options: AdapterBundleValidationOptions
): Promise<void> {
  const errors: string[] = [];
  const maxBytes = options.maxBytes ?? ADAPTER_BUNDLE_MAX_BYTES;

  for (const asset of options.assets) {
    const fileName = adapterAssetFileName(asset);
    const filePath = join(options.adapterDirectory, fileName);
    let source: string;
    let sizeBytes: number;

    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) {
        errors.push(`${fileName} is not a file`);
        continue;
      }
      sizeBytes = fileStat.size;
      source = await readFile(filePath, 'utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${fileName} is missing or unreadable: ${message}`);
      continue;
    }

    errors.push(...validateAdapterBundleSource({ fileName, source, sizeBytes, maxBytes }));
  }

  if (errors.length > 0) {
    throw new Error(`Adapter bundles failed validation:\n${errors.join('\n')}`);
  }
}

export function validateAdapterBundleSource(options: {
  readonly fileName: string;
  readonly source: string;
  readonly sizeBytes: number;
  readonly maxBytes?: number;
}): string[] {
  const errors: string[] = [];
  const maxBytes = options.maxBytes ?? ADAPTER_BUNDLE_MAX_BYTES;

  if (options.sizeBytes > maxBytes) {
    errors.push(
      `${options.fileName} is ${options.sizeBytes} bytes, above the ${maxBytes} byte limit`
    );
  }
  if (/['"][^'"\n]*\.node['"]/.test(options.source)) {
    errors.push(`${options.fileName} contains a native .node binding reference`);
  }

  for (const specifier of collectModuleSpecifiers(options.source)) {
    if (!isAllowedAdapterSpecifier(specifier)) {
      errors.push(`${options.fileName} contains unexpected external '${specifier}'`);
    }
  }

  return errors;
}

/**
 * The module specifiers a bundle loads at runtime: static imports and re-exports, dynamic
 * `import()` and `require()`/`__require()` calls with a string literal. The bundle is
 * parsed, so text that only looks like an import (inside strings, template literals,
 * regular expressions or comments) is never counted.
 */
export function collectModuleSpecifiers(source: string): Set<string> {
  const specifiers = new Set<string>();
  const program = parseAst(source, { sourceType: 'unambiguous' }) as unknown as AstNode;
  visit(program, (node) => {
    const specifier = moduleSpecifierOf(node);
    if (specifier !== undefined) specifiers.add(specifier);
  });
  return specifiers;
}

type AstNode = { readonly type: string; readonly [key: string]: unknown };

const REQUIRE_CALLEES: ReadonlySet<string> = new Set(['require', '__require']);

function moduleSpecifierOf(node: AstNode): string | undefined {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
      return stringLiteralValue(node.source);
    case 'CallExpression': {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type !== 'Identifier' || !REQUIRE_CALLEES.has(callee.name as string)) {
        return undefined;
      }
      return stringLiteralValue((node.arguments as unknown[] | undefined)?.[0]);
    }
    default:
      return undefined;
  }
}

function stringLiteralValue(node: unknown): string | undefined {
  if (!isAstNode(node) || node.type !== 'Literal') return undefined;
  return typeof node.value === 'string' ? node.value : undefined;
}

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';
}

/** Visits every node depth-first without recursion, so a deeply nested bundle cannot overflow. */
function visit(root: AstNode, onNode: (node: AstNode) => void): void {
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as AstNode;
    onNode(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isAstNode(item)) stack.push(item);
      } else if (isAstNode(value)) {
        stack.push(value);
      }
    }
  }
}

export function isAllowedAdapterSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) {
    return builtinModuleNames.has(specifier.slice('node:'.length));
  }
  return builtinModuleNames.has(specifier);
}
