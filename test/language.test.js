const test = require('node:test')
const assert = require('node:assert/strict')
const { analyze, mask, parseDiagnostic } = require('../src/language')

test('ignores declarations in strings and comments without shifting offsets', () => {
    const source = '// class Fake {}\nstring text = "fn fake() {}"\nclass Real {}'
    assert.equal(mask(source).length, source.length)
    assert.deepEqual(analyze(source).symbols.filter(item => item.kind === 'class').map(item => item.name), ['Real'])
})

test('completes fields and methods for variables, this and nested receivers', () => {
    const source = `class User {
    name: string
    fn greet(): string {
        return this.name
    }
}
class Group {
    user: User
}
Group group = { user: { name: "Alex" } }
group.user.`
    const model = analyze(source)
    assert.deepEqual(model.members('group.user', source.length).map(item => item.name).sort(), ['greet', 'name'])
    assert.deepEqual(model.members('this', source.indexOf('return')).map(item => item.name).sort(), ['greet', 'name'])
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
    assert.equal(analyze(source).members('values', source.length)[0].name, 'length')
})

test('diagnostic paths may contain colons and positions use UTF-16', () => {
    const text = 'print("é😀", missing)'
    const column = Buffer.byteLength(text.slice(0, text.indexOf('missing'))) + 1
    const result = parseDiagnostic(`error: unknown name\n --> C:\\work\\file.lt:1:${column}\n  |     ^^^^^^^\n`, text)
    assert.equal(result.start, text.indexOf('missing'))
    assert.equal(result.end - result.start, 7)
    assert.equal(result.message, 'unknown name')
})

test('positionless compiler errors remain visible and successful output is ignored', () => {
    assert.equal(parseDiagnostic('error: Expected token', '').line, 0)
    assert.equal(parseDiagnostic('', 'int value = 1'), null)
})

test('definition offsets point to names rather than matching declaration prefixes', () => {
    const source = `fn f() {
}
User User = User {}`
    const symbols = analyze(source).symbols
    assert.equal(symbols.find(item => item.name === 'f').offset, 3)
    assert.equal(symbols.find(item => item.name === 'User').offset, source.indexOf('User User') + 5)
    assert.equal(parseDiagnostic('Expected token', '', true).message, 'Expected token')
})
