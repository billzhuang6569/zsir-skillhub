import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

/** Guard every component/custom hook using the repository's TypeScript parser.
 * ESLint rules-of-hooks is also run for the delivery audit. Callback returns
 * belong to another function and cannot end the component's render.
 */
function violations(text: string, file = 'fixture.tsx'): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const errors: string[] = []
  const isFunction = (node: ts.Node): node is ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
  const hook = (node: ts.Node): boolean => ts.isCallExpression(node) && /^(?:React\.)?use[A-Z\d]\w*$/.test(node.expression.getText(source))
  const mayReturn = (node: ts.Node): boolean => {
    if (isFunction(node)) return false
    if (ts.isReturnStatement(node)) return true
    return ts.forEachChild(node, child => mayReturn(child) || undefined) === true
  }
  const inspect = (node: ts.Node, conditional = false): void => {
    if (isFunction(node)) return
    if (hook(node) && conditional) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      errors.push(`${file}:${line}: ${node.getText(source)}`)
    }
    if (ts.isBlock(node)) {
      let ended = conditional
      for (const statement of node.statements) { inspect(statement, ended); ended ||= mayReturn(statement) }
      return
    }
    if (ts.isIfStatement(node)) {
      inspect(node.expression, conditional); inspect(node.thenStatement, true)
      if (node.elseStatement) inspect(node.elseStatement, true)
      return
    }
    if (ts.isConditionalExpression(node)) {
      inspect(node.condition, conditional); inspect(node.whenTrue, true); inspect(node.whenFalse, true); return
    }
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      inspect(node.left, conditional); inspect(node.right, true); return
    }
    const nested = conditional || ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) || ts.isTryStatement(node)
    ts.forEachChild(node, child => inspect(child, nested))
  }
  const visit = (node: ts.Node): void => {
    if (isFunction(node)) {
      const name = node.name?.getText(source) ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : '')
      if (/^[A-Z]|^use[A-Z]/.test(name) && node.body) inspect(node.body)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return errors
}

test('hook guard catches the #300 early-return regression and conditional/loop hooks', () => {
  assert.equal(violations('function Sheet({skill}) { useState(0); if (!skill) return null; useLayoutEffect(() => {}); const p = useStore(s => s.p); return <div/> }').length, 2)
  assert.equal(violations('function Sheet() { if (ready) useState(0); for (const row of rows) { useMemo(() => row, []); } }').length, 2)
  assert.deepEqual(violations('function Sheet() { useEffect(() => { if (ready) return; }); useState(0); return <div/> }'), [])
})

test('all Desktop components and custom hooks keep hooks unconditional and before early returns', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? walk(resolve(dir, item.name)) : [resolve(dir, item.name)])
  const files = walk(fileURLToPath(new URL('../src/', import.meta.url))).filter(path => /\.tsx?$/.test(path))
  assert.ok(files.length > 200)
  assert.deepEqual(files.flatMap(file => violations(readFileSync(file, 'utf8'), file)), [])
})
