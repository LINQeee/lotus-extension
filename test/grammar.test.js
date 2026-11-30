const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const textmate = require('vscode-textmate')
const oniguruma = require('vscode-oniguruma')

test('TextMate grammar tokenizes classes, strings, comments and ranges', async () => {
    const wasm = await fs.readFile(require.resolve('vscode-oniguruma/release/onig.wasm'))
    await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength))
    const registry = new textmate.Registry({
        onigLib: Promise.resolve({ createOnigScanner: patterns => new oniguruma.OnigScanner(patterns), createOnigString: text => new oniguruma.OnigString(text) }),
        loadGrammar: async () => JSON.parse(await fs.readFile(require.resolve('../syntaxes/lotus.tmLanguage.json'), 'utf8'))
    })
    const grammar = await registry.loadGrammar('source.lotus')
    for (const [source, fragment, expected] of [
        ['export fn make() {}', 'export', 'keyword.control.module.lotus'],
        ['import { Value as Local } from "./api.lt"', 'import', 'keyword.control.module.lotus'],
        ['import { Value as Local } from "./api.lt"', 'as', 'keyword.control.module.lotus'],
        ['import { Value as Local } from "./api.lt"', 'from', 'keyword.control.module.lotus'],
        ['import { Value as Local } from "./api.lt"', './api.lt', 'string.quoted.double.lotus'],
        ['a && b', '&&', 'keyword.operator.lotus'],
        ['a || b', '||', 'keyword.operator.lotus'],
        ['class User {', 'User', 'entity.name.type.class.lotus'],
        ['fn greet(): string {', 'greet', 'entity.name.function.lotus'],
        ['print("class Fake")', 'class', 'string.quoted.double.lotus'],
        ['// class Fake {}', 'class', 'comment.line.double-slash.lotus'],
        ['for i in 1..3 {', '..', 'keyword.operator.lotus'],
        ['Value value = {}', 'Value', 'entity.name.type.class.lotus'],
        ['Value[] values = []', 'Value', 'entity.name.type.class.lotus'],
        ['fn read(value: Value): Value {', 'Value', 'entity.name.type.class.lotus'],
        ['fn read(value: Value): Value {', 'value', 'variable.parameter.lotus'],
        ['fn make(): Value {', 'Value', 'entity.name.type.class.lotus'],
        ['return Value { number: 4 }', 'Value', 'entity.name.type.class.lotus'],
        ['print(make().number)', 'number', 'variable.other.property.lotus'],
        ['value.grow()', 'grow', 'entity.name.function.lotus'],
        ['return value', 'value', 'variable.other.readwrite.lotus'],
        ['print(value)', 'print', 'support.function.lotus'],
        ['{ number: value }', 'value', 'variable.other.readwrite.lotus']
    ]) {
        const position = source.indexOf(fragment)
        const token = grammar.tokenizeLine(source).tokens.find(item => item.startIndex <= position && item.endIndex > position)
        assert.ok(token.scopes.includes(expected), `${source}: ${token.scopes}`)
    }
    let stack
    for (const [source, fragment, expected] of [
        ['class Group {', 'Group', 'entity.name.type.class.lotus'],
        ['    Value value', 'Value', 'entity.name.type.class.lotus'],
        ['    fn read(', 'read', 'entity.name.function.lotus'],
        ['        input: Value', 'input', 'variable.parameter.lotus'],
        ['    ): Value {', 'Value', 'entity.name.type.class.lotus'],
        ['        return Value { number: input.number }', 'input', 'variable.other.readwrite.lotus'],
        ['    }', '}', 'punctuation.section.block.end.lotus'],
        ['}', '}', 'punctuation.section.block.end.lotus']
    ]) {
        const result = grammar.tokenizeLine(source, stack)
        stack = result.ruleStack
        const position = source.indexOf(fragment)
        const token = result.tokens.find(item => item.startIndex <= position && item.endIndex > position)
        assert.ok(token.scopes.includes(expected), `${source}: ${token.scopes}`)
    }
    registry.dispose()
})
