const assert = require('node:assert/strict')
const vscode = require('vscode')

const run = async folder => {
    const uri = name => vscode.Uri.joinPath(folder, ...name.split('/'))
    await vscode.workspace.fs.createDirectory(uri('lib'))
    const library = `export class Point {
    int x = 3

    fn shift(amount: int): Point {
        return { x: this.x + amount }
    }
}

export fn origin(): Point {
    return {}
}
fn secret() {}
`
    const source = `import { Point as Vertex, origin } from "./lib/math.lt"

Vertex point = origin()
print(point.shift(2).x)
`
    const write = (name, text) => vscode.workspace.fs.writeFile(uri(name), Buffer.from(text))
    await write('lib/math.lt', library)
    await write('lib/extra.lt', 'export fn twice(n: int): int {\n    return n + n\n}\n')
    await write('lib/notes.txt', 'not a Lotus file')
    await write('lib/broken.lt', 'export fn broken(): int {\n    return "bad"\n}\n')
    await write('entry.lt', source)
    const entry = await vscode.workspace.openTextDocument(uri('entry.lt'))
    await vscode.window.showTextDocument(entry)
    const pos = (text, shift = 0) => {
        const offset = entry.getText().indexOf(text)
        assert.notEqual(offset, -1, text)
        return entry.positionAt(offset + shift)
    }
    const itemsAt = async (text, shift) => (await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',
        entry.uri, pos(text, shift))).items
    const label = item => typeof item.label === 'string' ? item.label : item.label.label
    const targetAt = async (text, shift) => (await vscode.commands.executeCommand('vscode.executeDefinitionProvider',
        entry.uri, pos(text, shift)))[0]
    const replace = async (doc, text) => {
        const edit = new vscode.WorkspaceEdit()
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text)
        assert.ok(await vscode.workspace.applyEdit(edit))
    }
    const accept = async item => {
        const edit = new vscode.WorkspaceEdit()
        edit.replace(entry.uri, item.range.replacing || item.range, item.insertText || label(item))
        for (const extra of item.additionalTextEdits || []) edit.replace(entry.uri, extra.range, extra.newText)
        assert.ok(await vscode.workspace.applyEdit(edit))
    }

    const names = (await itemsAt('origin }', 0)).map(label)
    assert.ok(names.includes('origin'))
    assert.ok(!names.includes('secret'))
    const paths = await itemsAt('./lib/math', 6)
    assert.ok(paths.some(i => label(i) === 'math.lt' && i.insertText === './lib/math.lt'))
    assert.ok(!paths.some(i => label(i) === 'notes.txt'))
    assert.ok((await itemsAt(').x', 2)).some(i => label(i) === 'x'))
    for (const [fragment, shift, line] of [['Vertex point', 1, 0], ['.shift', 2, 3], [').x', 2, 1], ['math.lt', 2, 0]]) {
        const location = await targetAt(fragment, shift)
        assert.equal(location.uri.fsPath, uri('lib/math.lt').fsPath)
        assert.equal(location.range.start.line, line)
    }
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', entry.uri, pos('origin()', 2))
    assert.ok(hovers.some(h => h.contents.some(content => content.value.includes('fn origin(): Point'))))
    const signature = await vscode.commands.executeCommand('vscode.executeSignatureHelpProvider', entry.uri, pos('shift(', 6))
    assert.equal(signature.signatures[0].parameters[0].label, 'amount: int')
    const workspaceSymbols = query => vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', query)
    assert.ok((await workspaceSymbols('Point')).some(s => s.location.uri.fsPath === uri('lib/math.lt').fsPath))
    assert.ok(!(await workspaceSymbols('secret')).some(s => s.location.uri.fsPath === uri('lib/math.lt').fsPath))

    await replace(entry, 'import { tw }\n')
    const named = (await itemsAt('tw }', 2)).find(i => label(i) === 'twice')
    assert.ok(named)
    await accept(named)
    assert.equal(entry.getText(), 'import { twice } from "./lib/extra.lt"\n')

    await replace(entry, source + 'twi(4)\n')
    const auto = (await itemsAt('twi(', 3)).find(i => label(i) === 'twice' && i.additionalTextEdits?.length)
    assert.ok(auto, 'expected a completion with an import edit')
    await accept(auto)
    assert.match(entry.getText(), /import \{ twice \} from "\.\/lib\/extra\.lt"/)
    assert.match(entry.getText(), /twice\(4\)/)

    const problems = file => vscode.languages.getDiagnostics(uri(file))
    const waitForProblem = async (file, pattern) => {
        const deadline = Date.now() + 10000
        let problem
        while (!(problem = problems(file).find(d => pattern.test(d.message))) && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 30))
        assert.ok(problem, `Expected ${pattern} in ${file}, got ${JSON.stringify(problems(file))}`)
        return problem
    }
    await replace(entry, source + 'twice(4)\n')
    await vscode.commands.executeCommand('lotus.check')
    const unknown = await waitForProblem('entry.lt', /function 'twice' is not declared/)
    const fixes = await vscode.commands.executeCommand('vscode.executeCodeActionProvider',
        entry.uri, unknown.range, 'quickfix')
    const fix = fixes.find(f => f.title === 'Import twice from ./lib/extra.lt')
    assert.ok(fix?.edit, 'expected a quick fix for the missing import')
    assert.ok(await vscode.workspace.applyEdit(fix.edit))
    await vscode.commands.executeCommand('lotus.check')
    assert.equal(problems('entry.lt').length, 0)

    // The dependency has never been opened in an editor
    await replace(entry, source + 'import { broken } from "./lib/broken.lt"\n')
    await vscode.commands.executeCommand('lotus.check')
    const error = await waitForProblem('lib/broken.lt', /return/)
    assert.equal(problems('entry.lt').length, 0)
    assert.equal(error.range.start.line, 1)
    assert.match(error.message, /return/)

    const math = await vscode.workspace.openTextDocument(uri('lib/math.lt'))
    const updatedLibrary = library + 'export fn fresh(): int {\n    return 7\n}\n'
    await replace(math, updatedLibrary)
    await replace(entry, 'import { fresh } from "./lib/math.lt"\nprint(fresh())\nprint(mainOnlyError)\n')
    assert.equal((await targetAt('fresh()', 2)).range.start.line, library.split('\n').length - 1)
    await vscode.commands.executeCommand('lotus.check')
    const entryError = await waitForProblem('entry.lt', /mainOnlyError/)
    assert.equal(problems('lib/broken.lt').length, 0)
    assert.equal(entryError.range.start.line, 2)

    await replace(math, library)
    assert.equal((await waitForProblem('entry.lt', /fresh/)).range.start.line, 0)
    await replace(math, updatedLibrary)
    assert.equal((await waitForProblem('entry.lt', /mainOnlyError/)).range.start.line, 2)
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(math.uri)).toString(), library)
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(entry.uri)).toString(), source)
}

module.exports = {run}
