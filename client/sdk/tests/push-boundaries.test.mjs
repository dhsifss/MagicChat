import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

test('共享推送 interface 只有类型与 WASM 调用包装，不承担平台、解析、状态或重试', () => {
  const source = readFileSync(
    new URL('../typescript/push.ts', import.meta.url),
    'utf8',
  )
  const ast = ts.createSourceFile(
    'push.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  const violations = []
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      if (
        !node.importClause?.isTypeOnly ||
        node.moduleSpecifier.text !== './common/types.js'
      )
        violations.push('runtime_import')
    }
    if (ts.isCallExpression(node) && node.expression.getText(ast) !== 'call')
      violations.push(node.expression.getText(ast))
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isVariableStatement(node)
    )
      violations.push('business_state_or_branch')
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.deepEqual(violations, [])
})
