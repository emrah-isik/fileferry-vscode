import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * Every module a source file names: imports, re-exports, dynamic imports,
 * require calls and `import('x').Y` types. Type-only imports count too.
 */
export function importsOf(sourceText: string, fileName = 'file.ts'): string[] {
  const specifiers: string[] = [];
  const add = (node: ts.Node | undefined): void => {
    if (node && ts.isStringLiteralLike(node)) {
      specifiers.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true));
  return specifiers;
}

/**
 * The ways from `entryFiles` to `packageName`, each as the chain of files that
 * leads there. Throws on a relative import that cannot be resolved, so that a
 * file is never left out silently.
 */
export function pathsToPackage(entryFiles: string[], packageName: string, rootDirectory: string): string[] {
  const relative = (file: string): string => path.relative(rootDirectory, file).replace(/\\/g, '/');
  const seen = new Set<string>();
  const found: string[] = [];
  const queue = entryFiles.map(file => ({ file, chain: relative(file) }));
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { file, chain } = next;
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    for (const specifier of importsOf(fs.readFileSync(file, 'utf-8'), file)) {
      if (specifier === packageName) {
        found.push(chain);
      } else if (specifier.startsWith('.')) {
        const base = path.resolve(path.dirname(file), specifier);
        const target = [`${base}.ts`, path.join(base, 'index.ts')].find(candidate => fs.existsSync(candidate));
        if (!target) {
          throw new Error(`${relative(file)} imports ${specifier}, which was not found`);
        }
        queue.push({ file: target, chain: `${chain} > ${relative(target)}` });
      }
    }
  }
  return found;
}
