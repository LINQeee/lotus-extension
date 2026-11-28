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
        ['class User {', 'User', 'entity.name.type.class.lotus'],
        ['fn greet(): string {', 'greet', 'entity.name.function.lotus'],
        ['print("class Fake")', 'class', 'string.quoted.double.lotus'],
        ['// class Fake {}', 'class', 'comment.line.double-slash.lotus'],
        ['for i in 1..3 {', '..', 'keyword.operator.lotus']
    ]) {
        const position = source.indexOf(fragment)
        const token = grammar.tokenizeLine(source).tokens.find(item => item.startIndex <= position && item.endIndex > position)
        assert.ok(token.scopes.includes(expected), `${source}: ${token.scopes}`)
    }
    registry.dispose()
})
