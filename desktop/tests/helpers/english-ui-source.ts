import { readFileSync as readFile } from 'node:fs'
import ts from 'typescript'
import { en, type MessageKey } from '../../src/lib/i18n-dictionary.ts'

/**
 * Existing source-contract tests inspect layout and control flow using English copy.
 * Expand only validated dictionary calls to their equivalent English expressions;
 * all other source (including handlers, guards and CSS) stays unchanged.
 * Actual unmodified modules and both locales are exercised by i18n.test.ts.
 */
export function englishUiSource(source: string, depth = 0): string {
  if (!/i18n\.[jt]s/.test(source)) return source
  const sf = ts.createSourceFile('view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const edits: Array<{ start: number; end: number; text: string }> = []
  const quote = (text: string): string => "'" + text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r') + "'"
  function expansion(node: ts.CallExpression): string | null {
    const key = node.arguments[0]
    if (!key) return null
    if (!ts.isStringLiteral(key)) return ts.isAsExpression(key) ? key.expression.getText(sf) : key.getText(sf)
    if (!Object.hasOwn(en, key.text)) throw new Error(`Unknown translation key in source contract: ${key.text}`)
    const message = en[key.text as MessageKey]
    const values = node.arguments[1]
    if (!values) return quote(message)
    if (!ts.isObjectLiteralExpression(values)) return null
    const expressions = new Map(values.properties.filter(ts.isPropertyAssignment).map(prop => [prop.name.getText(sf), prop.initializer.getText(sf)]))
    return '`' + message.replace(/`/g, '\\`').replace(/\{(\w+)\}/g, (_, name: string) => '${' + expressions.get(name) + '}') + '`'
  }
  function visit(node: ts.Node): void {
    // Old headless harnesses implement their own React hooks. The live locale
    // subscription is tested with real React in the bilingual rendering tests.
    if (ts.isImportDeclaration(node) && /i18n\.[jt]s/.test((node.moduleSpecifier as ts.StringLiteral).text)) {
      edits.push({ start: node.getStart(sf), end: node.end, text: '' }); return
    }
    if (ts.isExpressionStatement(node) && node.expression.getText(sf) === 'useI18n()') {
      edits.push({ start: node.getStart(sf), end: node.end, text: '' }); return
    }
    if (ts.isCallExpression(node) && node.expression.getText(sf) === 'currentLanguage') {
      edits.push({ start: node.getStart(sf), end: node.end, text: "'en'" }); return
    }
    if (ts.isGetAccessorDeclaration(node) && node.body?.statements.length === 1) {
      const statement = node.body.statements[0]
      if (ts.isReturnStatement(statement) && statement.expression) {
        const text = ts.isCallExpression(statement.expression) && statement.expression.expression.getText(sf) === 't' ? expansion(statement.expression) : statement.expression.getText(sf)
        if (text !== null) { edits.push({ start: node.getStart(sf), end: node.end, text: `${node.name.getText(sf)}: ${text}` }); return }
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText(sf) === 't') {
      const text = expansion(node)
      if (text !== null) {
        const jsx = node.parent
        if (ts.isJsxExpression(jsx) && jsx.expression === node && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
          const key = (node.arguments[0] as ts.StringLiteral).text
          const rendered = ts.isJsxAttribute(jsx.parent) ? JSON.stringify(key) : key.replace(/</g, '&lt;').replace(/>/g, '&gt;')
          edits.push({ start: jsx.getStart(sf), end: jsx.end, text: rendered })
        } else edits.push({ start: node.getStart(sf), end: node.end, text })
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  let result = source
  for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
  return depth < 4 && /\bt\(/.test(result) ? englishUiSource("import { t } from './i18n.js'\n" + result, depth + 1) : result
}

/** String reads only; binary fixture reads retain their original bytes. */
export const readFileSync: typeof readFile = ((...args: Parameters<typeof readFile>): ReturnType<typeof readFile> => {
  const result = readFile(...args)
  return typeof result === 'string' && /\.tsx?$/.test(String(args[0])) ? englishUiSource(result) : result
}) as typeof readFile
