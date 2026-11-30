const test = require('node:test')
const assert = require('node:assert/strict')
const {analyze, semanticTokens} = require('../src/language')
const {readDiagnostic, rangeOffsets} = require('../src/diagnostics')

test('ignores declarations in strings and comments without shifting offsets', () => {
    const source = '// class Fake {}\nstring text = "fn fake() {}"\nclass Real {}'
    assert.equal(analyze(source).symbols.find(s => s.kind === 'class').offset, source.indexOf('Real'))
    assert.deepEqual(analyze(source).symbols.filter(item => item.kind === 'class').map(item => item.name), ['Real'])
})

test('completes fields and methods for variables, this and nested receivers', () => {
    const source = `class User {
    string name
    fn greet(): string {
        return this.name
    }
}
class Group {
    User user
}
Group group = { user: { name: "Alex" } }
group.user.`
    const model = analyze(source)
    assert.deepEqual(model.memberItems(source.length).map(item => item.name).sort(), ['greet', 'name'])
    assert.deepEqual(model.memberItems(source.indexOf('this.') + 5).map(item => item.name).sort(), ['greet', 'name'])
})

test('respects block scopes and nearest declarations', () => {
    const source = `int value = 1
fn f(value: string) {
    int local = 2
    print(value)
}
print(value)`
    const model = analyze(source)
    const inside = model.visible(source.indexOf('print(value)'))
    assert.equal(inside.find(item => item.name === 'value').type, 'string')
    assert.ok(inside.some(item => item.name === 'local'))
    assert.equal(model.visible(source.length).find(item => item.name === 'value').type, 'int')
    assert.ok(!model.visible(source.length).some(item => item.name === 'local'))
})

test('array members include read-only length', () => {
    const source = 'int[] values = [1]\nvalues.'
    assert.equal(analyze(source).memberItems(source.length)[0].name, 'length')
})

test('diagnostic paths may contain colons and positions use UTF-16', () => {
    const text = 'print("é😀", missing)'
    const column = Buffer.byteLength(text.slice(0, text.indexOf('missing'))) + 1
    const result = readDiagnostic(`error: unknown name\n --> C:\\work\\file.lt:1:${column}\n  |     ^^^^^^^\n`)
    assert.equal(result.file, 'C:\\work\\file.lt')
    const {start, end} = rangeOffsets(result, text)
    assert.equal(start, text.indexOf('missing'))
    assert.equal(end - start, 7)
    assert.equal(result.message, 'unknown name')
})

test('positionless compiler failures do not invent a source location', () => {
    assert.deepEqual(readDiagnostic('error: Expected token'), { message: 'Expected token' })
    assert.deepEqual(readDiagnostic('Unknown symbol: .', true), { message: 'Unknown symbol: .' })
    assert.deepEqual(readDiagnostic('Error: Unknown symbol: .', true), { message: 'Unknown symbol: .' })
    assert.equal(readDiagnostic(''), undefined)
})

test('definition offsets point to names rather than matching declaration prefixes', () => {
    const source = `fn f() {
}
User User = User {}`
    const symbols = analyze(source).symbols
    assert.equal(symbols.find(item => item.name === 'f').offset, 3)
    assert.equal(symbols.find(item => item.name === 'User').offset, source.indexOf('User User') + 5)
    assert.equal(readDiagnostic('Expected token', true).message, 'Expected token')
})


test('semantic highlighting distinguishes class references, parameters, variables and members', () => {
    const source = `// Value should remain a comment
class Value {
    int number
    fn add(amount: int): int {
        return this.number + amount
    }
}
fn make(value: Value): Value {
    return value
}
Value value = Value { number: 3 }
print(make(value).number)
string text = "Value"
`
    const tokens = semanticTokens(source)
    const at = (fragment, shift = 0) => tokens.find(token => token.offset === source.indexOf(fragment) + shift)
    assert.equal(at('class Value', 6).type, 'class')
    assert.equal(at('value: Value', 7).type, 'class')
    assert.equal(at('): Value', 3).type, 'class')
    assert.equal(at('Value value').type, 'class')
    assert.equal(at('Value { number').type, 'class')
    assert.equal(at('amount: int').type, 'parameter')
    assert.equal(at('+ amount', 2).type, 'parameter')
    assert.equal(at('return value', 7).type, 'parameter')
    assert.equal(at('Value value', 6).type, 'variable')
    assert.equal(at('this.number', 5).type, 'property')
    assert.equal(at('make(value).number', 12).type, 'property')
    assert.equal(at('fn add', 3).type, 'method')
    assert.equal(at('print').type, 'function')
    assert.deepEqual(at('print').modifiers, ['defaultLibrary'])
    assert.equal(at('// Value', 3), undefined)
    assert.equal(at('"Value"', 1), undefined)
    assert.deepEqual(analyze(source).memberItems(source.indexOf('this.number') + 5).map(item => item.name).sort(), ['add', 'number'])
})

test('semantic tokens follow local shadowing', () => {
    const source = `int value = 1
fn read(value: string) {
    print(value)
}
print(value)
`
    const tokens = semanticTokens(source)
    assert.equal(tokens.find(token => token.offset === source.indexOf('print(value)') + 6).type, 'parameter')
    assert.equal(tokens.find(token => token.offset === source.lastIndexOf('print(value)') + 6).type, 'variable')
})


test('completes variable-style class fields once and preserves their types and offsets', () => {
    const source = `class Console {
    int num = 2
    string title
    int[] values = [1]

    fn log(message: string) {
        int local = 3
        print(message)
        this.
    }
}
Console console = {}
console.`
    const model = analyze(source)
    const members = model.memberItems(source.length)
    assert.deepEqual(members.map(item => item.name).sort(), ['log', 'num', 'title', 'values'])
    assert.deepEqual(model.memberItems(source.indexOf('this.') + 5).map(item => item.name).sort(),
        ['log', 'num', 'title', 'values'])
    for (const [name, type] of [['num', 'int'], ['title', 'string'], ['values', 'int[]']]) {
        const field = members.find(item => item.name === name)
        assert.equal(field.kind, 'field')
        assert.equal(field.type, type)
        assert.equal(field.offset, source.indexOf(`${type} ${name}`) + type.length + 1)
        assert.equal(model.symbols.filter(item => item.offset === field.offset).length, 1)
        assert.equal(semanticTokens(source).find(token => token.offset === field.offset).type, 'property')
    }
    assert.equal(analyze(source + 'values.').memberItems(source.length + 7)[0].name, 'length')
})
