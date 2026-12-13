import ts from 'typescript'

function allTypeSpecifiers(bindings) {
  return bindings?.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly)
}

export function moduleReferences(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const references = []

  function add(specifier, typeOnly = false) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return
    const { line, character } = tree.getLineAndCharacterOfPosition(specifier.getStart(tree))
    references.push({ specifier: specifier.text, typeOnly, line: line + 1, column: character + 1 })
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      add(node.moduleSpecifier, Boolean(clause?.isTypeOnly ||
        (!clause?.name && bindings && ts.isNamedImports(bindings) && allTypeSpecifiers(bindings))))
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause
      add(node.moduleSpecifier, node.isTypeOnly ||
        Boolean(clause && ts.isNamedExports(clause) && allTypeSpecifiers(clause)))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0])
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    }
    ts.forEachChild(node, visit)
  }

  visit(tree)
  return references
}
