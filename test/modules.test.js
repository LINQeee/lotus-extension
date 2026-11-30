const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {analyze, semanticTokens, callAt} = require('../src/language')
const {ModuleFiles, loadProject, autoImport, pathCompletions, key} = require('../src/modules')
const {checkInput, readDiagnostic} = require('../src/diagnostics')

const fixture = async (t, sources) => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lotus-modules-')))
    t.after(() => fs.rm(dir, {recursive: true, force: true}))
    for (const [file, text] of Object.entries(sources)) {
        const name = path.join(dir, file)
        await fs.mkdir(path.dirname(name), {recursive: true})
        await fs.writeFile(name, text)
    }
    const files = new ModuleFiles()
    const open = new Map()
    const read = file => files.read(file, open)
    const project = async () => loadProject(await read(path.join(dir, 'main.lt')), read)
    return {dir, read, open, project}
}

test('aliases, private return types and call chains resolve in their declaring modules', async t => {
    const src = `import {
    Point as First,
    make,
} from './one.lt'
import { Point as Second } from "./two.lt"

First a = make()
Second b = {}
a.chain(b.value).item.text
b.value
`
    const {project} = await fixture(t, {
        'main.lt': src,
        'one.lt': `class Private {
    string text
}
export class Point {
    Private item
    fn chain(x: int): Point { return this }
}
export fn make(): Point { return {} }
fn hidden() {}
`,
        'two.lt': 'export class Point { int value }'
    })
    const {entry, files, links} = await project()
    const names = entry.visible(src.length, links).map(s => s.name)
    for (const name of ['First', 'Second', 'make']) assert.ok(names.includes(name))
    for (const name of ['Point', 'Private', 'hidden']) assert.ok(!names.includes(name))
    assert.equal(files.size, 3)
    const fields = at => entry.memberItems(at, links).map(s => s.name)
    assert.deepEqual(fields(src.indexOf('.item.') + 6), ['text'])
    assert.deepEqual(fields(src.lastIndexOf('b.') + 2), ['value'])
    const first = entry.symbolAt(entry.indexAt(src.indexOf('First a')), links)
    assert.equal(path.basename(first.model.file), 'one.lt')
    assert.equal(first.model.text.slice(first.offset, first.offset + 5), 'Point')
    const call = callAt(entry, src.indexOf('chain(') + 6, links)
    assert.deepEqual(call.fn.params, ['x: int'])
    const tokens = semanticTokens(entry, links)
    for (const name of ['First a', 'Second b'])
        assert.equal(tokens.find(tok => tok.offset === src.indexOf(name)).type, 'class')
})

test('imports are hoisted and never re-export dependencies or parse comments as code', async t => {
    const source = `print(alias())
// import { fake } from "./missing.lt"
string text = 'export class Ghost {}'
import /* gap */ { fn1 as alias } from "./api.lt"
`
    const {project} = await fixture(t, {
        'main.lt': source,
        'api.lt': `import { hidden } from "./impl.lt"
export fn fn1(): int { return hidden() }
fn privateName() {}
`,
        'impl.lt': `import { fn1 } from "./api.lt"
export fn hidden(): int { return 1 }`
    })
    const {entry, files, links} = await project()
    assert.equal(files.size, 3)
    assert.equal(entry.imports.length, 1)
    assert.equal(entry.exports.size, 0)
    assert.equal(entry.lookup('alias', 0, links).original, 'fn1')
    assert.deepEqual([...links.get(entry.imports[0]).exports.keys()], ['fn1'])
})

test('module path suggestions and auto imports use the importing file directory', async t => {
    const source = `// keep header
import { Alpha as A } from "../shared dir/модуль.lt"

Be
`
    const {dir, read} = await fixture(t, {
        'app/use.lt': source,
        'shared dir/модуль.lt': 'export class Alpha {}\nexport class Beta {}',
        'shared dir/other.txt': 'ignore'
    })
    const model = await read(path.join(dir, 'app/use.lt'))
    const graph = await loadProject(model, read)
    const statement = model.imports[0]
    const target = graph.links.get(statement)
    const offset = source.indexOf('модуль.lt')
    const items = await pathCompletions(model, statement, offset)
    const item = items.find(item => item.name === 'модуль.lt')
    assert.equal(item.insertion, '../shared dir/модуль.lt')
    assert.equal(source.slice(item.start, item.end), statement.specifier)
    assert.ok(!items.some(item => item.name === 'other.txt'))
    assert.equal(autoImport(model, target.exports.get('Alpha'), graph.links, source.length), undefined)
    const edit = autoImport(model, target.exports.get('Beta'), graph.links, source.length)
    assert.equal(source.slice(0, edit.offset) + edit.text + source.slice(edit.offset),
        source.replace('{ Alpha', '{ Beta, Alpha'))
    const noImports = analyze('// header\r\nBe', model.file)
    assert.deepEqual(autoImport(noImports, target.exports.get('Beta'), new Map(), 11), {
        offset: 11, text: 'import { Beta } from "../shared dir/модуль.lt"\r\n\r\n', specifier: '../shared dir/модуль.lt'
    })
})

test('completing an unfinished import path preserves the next line of code', async t => {
    const source = 'import { Run } from "./fu\nprint("next")\n'
    const {dir} = await fixture(t, {'main.lt': source, 'functions.lt': 'export class Run {}'})
    const model = analyze(source, path.join(dir, 'main.lt'))
    const offset = source.indexOf('\n')
    const items = await pathCompletions(model, model.imports[0], offset)
    const file = items.find(item => item.name === 'functions.lt')
    assert.equal(source.slice(0, file.start) + file.insertion + source.slice(file.end),
        'import { Run } from "./functions.lt"\nprint("next")\n')
})

test('dirty dependency snapshots preserve editor ranges, aliases and disk contents', async t => {
    const importer = 'import { value } from "./a very long дир.lt" print("é😀", unknown)\r\n'
    const {dir, open, project} = await fixture(t, {
        'main.lt': importer,
        'a very long дир.lt': 'export fn value(): int { return 1 }'
    })
    const dep = path.join(dir, 'a very long дир.lt')
    const dirty = 'export fn value(): int { return wrong }'
    open.set(key(dep), {version: 2, getText: () => dirty})
    const graph = await project()
    const input = await checkInput(graph, model => open.has(key(model.file)))
    t.after(() => input.dispose())
    const shadow = await fs.readFile(input.file, 'utf8')
    const copied = analyze(shadow).imports[0].specifier
    const target = path.resolve(path.dirname(input.file), copied)
    assert.equal(await fs.readFile(target, 'utf8'), dirty)
    assert.match(await fs.readFile(dep, 'utf8'), /return 1/)
    const locate = (file, source, name) => {
        const column = Buffer.byteLength(source.slice(0, source.indexOf(name))) + 1
        const info = readDiagnostic(`error: unknown name\r\n --> ${file}:1:${column}\r\n | ${'^'.repeat(name.length)}`)
        const result = input.locate(info)
        assert.equal(result.model.text.slice(result.start, result.end), name)
        return result.model.file
    }
    assert.equal(locate(input.file, shadow, 'unknown'), path.join(dir, 'main.lt'))
    assert.equal(locate(target, dirty, 'wrong'), dep)
})

test('cycle diagnostics restore paths and byte columns for each edge', async t => {
    const first = 'import { A } from "./длинное имя.lt" import { B } from "./b.lt"\nexport class Main {}'
    const back = 'import { Main } from "./main.lt"\nexport class B {}'
    const {dir, project} = await fixture(t, {
        'main.lt': first, 'длинное имя.lt': 'export class A {}', 'b.lt': back
    })
    const graph = await project()
    const input = await checkInput(graph, () => true)
    t.after(() => input.dispose())
    const main = await fs.readFile(input.file, 'utf8')
    const second = analyze(main).imports[1]
    const b = path.resolve(path.dirname(input.file), second.specifier)
    const backPath = analyze(await fs.readFile(b, 'utf8')).imports[0].path.start
    const frame = Buffer.byteLength(main.slice(0, second.path.start)) + 1
    const error = input.locate({file: b, line: 0, column: backPath, width: 1,
        message: `Import cycle:\n  ${input.file}:1:${frame} -> ${b}\n  ${b}:1:${backPath + 1} -> ${input.file}`})
    const mainFile = path.join(dir, 'main.lt')
    const bFile = path.join(dir, 'b.lt')
    const original = Buffer.byteLength(first.slice(0, first.indexOf('"./b.lt"'))) + 1
    assert.equal(error.message, `Import cycle:\n  ${mainFile}:1:${original} -> ${bFile}\n  ${bFile}:1:${backPath + 1} -> ${mainFile}`)
    assert.equal(error.model.file, bFile)
})

test('symbolic link imports share a module and resolve nested paths at the target', {skip: process.platform === 'win32'}, async t => {
    const {dir, project} = await fixture(t, {
        'main.lt': 'import { X } from "./alias.lt"\nimport { X as Y } from "./lib/api.lt"',
        'lib/api.lt': 'import { Y } from "./other.lt"\nexport class X {}',
        'lib/other.lt': 'export class Y {}'
    })
    await fs.symlink(path.join(dir, 'lib/api.lt'), path.join(dir, 'alias.lt'))
    const {entry, files, links} = await project()
    assert.equal(files.size, 3)
    assert.equal(links.get(entry.imports[0]), links.get(entry.imports[1]))
})
