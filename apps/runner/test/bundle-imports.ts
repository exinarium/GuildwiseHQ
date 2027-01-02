import { builtinModules } from 'node:module';
import { parse } from 'acorn';

type AstNode = { type?: unknown; source?: { type?: unknown; value?: unknown } | null };

const isNode = (v: unknown): v is AstNode =>
  !!v && typeof v === 'object' && typeof (v as AstNode).type === 'string';

/** The module specifiers a bundle really loads: static import/export-from and import(); never text inside strings. */
export function bundleImports(src: string): string[] {
  const ast = parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const out: string[] = [];
  for (const n of ast.body as AstNode[])
    if (
      (n.type === 'ImportDeclaration' ||
        n.type === 'ExportAllDeclaration' ||
        n.type === 'ExportNamedDeclaration') &&
      n.source
    )
      out.push(String(n.source.value));
  const walk = (node: AstNode): void => {
    if (node.type === 'ImportExpression')
      out.push(node.source?.type === 'Literal' ? String(node.source.value) : '<import() of a computed name>');
    for (const v of Object.values(node))
      if (Array.isArray(v)) {
        for (const x of v) if (isNode(x)) walk(x);
      } else if (isNode(v)) walk(v);
  };
  walk(ast as unknown as AstNode);
  return out;
}

const builtins = new Set(builtinModules);

/** The imports a bundle needs beyond node's built-ins (relative chunks count: the bundle must stand alone). */
export const nonBuiltinImports = (src: string): string[] =>
  bundleImports(src).filter((sp) => !sp.startsWith('node:') && !builtins.has(sp));
