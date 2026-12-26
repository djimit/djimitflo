// Narrow static witness. No package resolution, execution, or inferred quality.
import ts from 'typescript';
import { posix } from 'node:path';

export function hasTestCall(text, file, source, test, body) {
  if (!file.endsWith('.ts') || !test.endsWith('.test.ts')) return false;
  const src = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (src.parseDiagnostics.length) return false;
  const terms = new Set(text.match(/[A-Za-z_$][\w$]*/g));
  const names = new Set();
  for (const decl of src.statements) {
    if (!decl.modifiers?.some(m => m.kind===ts.SyntaxKind.ExportKeyword) ||
        decl.modifiers.some(m => m.kind===ts.SyntaxKind.DefaultKeyword)) continue;
    if (ts.isFunctionDeclaration(decl) && decl.body && decl.name) names.add(decl.name.text);
    if (ts.isVariableStatement(decl)) for (const v of decl.declarationList.declarations) {
      if (ts.isIdentifier(v.name) && v.initializer &&
          (ts.isArrowFunction(v.initializer) || ts.isFunctionExpression(v.initializer))) names.add(v.name.text);
    }
  }
  if (![...names].some(name=>terms.has(name))) return false;
  const unit = ts.createSourceFile(test, body, ts.ScriptTarget.Latest, true);
  if (unit.parseDiagnostics.length) return false;
  const program = ts.createProgram([test],{noResolve:true,noLib:true,types:[]},{
    getSourceFile: name => name===test ? unit : undefined,
    getDefaultLibFileName: () => '', writeFile: () => {}, getCurrentDirectory: () => '',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', fileExists: name => name===test, readFile: () => undefined,
  });
  const checker = program.getTypeChecker();
  const functions = new Set(), runners = new Set();
  for (const stmt of unit.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.importClause?.isTypeOnly) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const spec = stmt.moduleSpecifier.text;
    const target = posix.join(posix.dirname(test),spec).replace(/\.[jt]s$/,'');
    for (const part of bindings.elements) {
      const symbol = checker.getSymbolAtLocation(part.name);
      if (!symbol || part.isTypeOnly) continue;
      const name = (part.propertyName ?? part.name).text;
      if (spec==='vitest' && ['it','test'].includes(name)) runners.add(symbol);
      if (spec.startsWith('.') && target===file.slice(0,-3) && terms.has(name) && names.has(name)) functions.add(symbol);
    }
  }
  const calls = (node,set) => ts.isCallExpression(node) && ts.isIdentifier(node.expression)
    && set.has(checker.getSymbolAtLocation(node.expression));
  function inside(node) {
    if (ts.isFunctionLike(node)) return undefined;
    return calls(node,functions) || ts.forEachChild(node,inside);
  }
  function visit(node) {
    if (calls(node,runners)) {
      const fn = node.arguments[1];
      if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && inside(fn.body)) return true;
    }
    return ts.forEachChild(node,visit);
  }
  return Boolean(visit(unit));
}
