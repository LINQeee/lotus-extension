const assert = require('node:assert/strict')
const vscode = require('vscode')

const run = async () => {
    const folder = vscode.workspace.workspaceFolders[0].uri
    const uri = vscode.Uri.joinPath(folder, 'example.lt')
    const source = `class User {
    string name = "Alex"
    fn greet(): string {
        return this.name
    }
}
User user = User {}
print(user.name)
`
    await vscode.workspace.fs.writeFile(uri, Buffer.from(source))
    const document = await vscode.workspace.openTextDocument(uri)
    await vscode.window.showTextDocument(document)
    await vscode.extensions.getExtension('LINQe.lotus-extension').activate()
    assert.equal(document.languageId, 'lotus')
    const position = document.positionAt(source.lastIndexOf('user.name') + 'user.'.length)
    const completions = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', uri, position)
    assert.ok(completions.items.some(item => item.label === 'name'))
    assert.ok(completions.items.some(item => item.label === 'greet'))
    const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, position)
    assert.equal(definitions[0].range.start.line, 1)

    const legend = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokensLegend', uri)
    const semantic = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', uri)
    const decoded = []
    let line = 0
    let column = 0
    for (let i = 0; i < semantic.data.length; i += 5) {
        column = semantic.data[i] ? semantic.data[i + 1] : column + semantic.data[i + 1]
        line += semantic.data[i]
        decoded.push({ line, column, type: legend.tokenTypes[semantic.data[i + 3]] })
    }
    assert.ok(decoded.some(token => token.line === 6 && token.column === 0 && token.type === 'class'))
    assert.ok(decoded.some(token => token.line === 6 && token.column === 12 && token.type === 'class'))
    assert.ok(decoded.some(token => token.line === 7 && token.column === 11 && token.type === 'property'))

    const errors = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            subscription.dispose()
            reject(new Error('Compiler diagnostics did not arrive'))
        }, 15000)
        const subscription = vscode.languages.onDidChangeDiagnostics(() => {
            const diagnostics = vscode.languages.getDiagnostics(uri)
            if (!diagnostics.length) return
            clearTimeout(timeout)
            subscription.dispose()
            resolve(diagnostics)
        })
    })
    const edit = new vscode.WorkspaceEdit()
    edit.insert(uri, document.positionAt(source.length), 'print(missing)\n')
    await vscode.workspace.applyEdit(edit)
    const diagnostics = await errors
    assert.equal(diagnostics[0].source, 'lotus')
    assert.equal(diagnostics[0].range.start.line, 8)
    assert.match(diagnostics[0].message, /missing/)
    assert.ok(document.isDirty)
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString(), source)
    const correction = new vscode.WorkspaceEdit()
    correction.replace(uri, new vscode.Range(document.positionAt(source.length), document.positionAt(document.getText().length)), 'print(otherMissing)\n')
    await vscode.workspace.applyEdit(correction)
    const correctedDeadline = Date.now() + 10000
    while (!vscode.languages.getDiagnostics(uri).some(item => /otherMissing/.test(item.message)) && Date.now() < correctedDeadline)
        await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(vscode.languages.getDiagnostics(uri).length, 1)
    assert.match(vscode.languages.getDiagnostics(uri)[0].message, /otherMissing/)
    const fix = new vscode.WorkspaceEdit()
    fix.replace(uri, new vscode.Range(document.positionAt(source.length), document.positionAt(document.getText().length)), 'print(user.name)\n')
    await vscode.workspace.applyEdit(fix)
    await new Promise(resolve => setTimeout(resolve, 700))
    assert.equal(vscode.languages.getDiagnostics(uri).length, 0)
    assert.ok(document.isDirty)
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString(), source)
    const legacyUri = vscode.Uri.joinPath(folder, 'legacy.lt')
    await vscode.workspace.fs.writeFile(legacyUri, Buffer.from(`// legacy declaration

type Value {
    number: int
}
`))
    const legacyDocument = await vscode.workspace.openTextDocument(legacyUri)
    await vscode.window.showTextDocument(legacyDocument)
    const deadline = Date.now() + 10000
    while (!vscode.languages.getDiagnostics(legacyUri).length && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 50))
    const legacyErrors = vscode.languages.getDiagnostics(legacyUri)
    assert.equal(legacyErrors.length, 1)
    assert.match(legacyErrors[0].message, /Unknown type 'type'/)
    assert.equal(legacyErrors[0].range.start.line, 2)
    assert.equal(legacyErrors[0].range.end.character, 4)
    const untitled = await vscode.workspace.openTextDocument({ language: 'lotus', content: 'print(unsavedName)\n' })
    await vscode.window.showTextDocument(untitled)
    await vscode.commands.executeCommand('lotus.check')
    assert.ok(untitled.isUntitled)
    assert.match(vscode.languages.getDiagnostics(untitled.uri)[0].message, /unsavedName/)

    // A compiler without locations must not underline the first character
    const mockCompiler = vscode.Uri.joinPath(folder, 'check')
    await vscode.workspace.fs.writeFile(mockCompiler, Buffer.from(`process.stderr.write('Error: Unknown symbol: .\\n')
process.exitCode = 1
`))
    const settings = vscode.workspace.getConfiguration('lotus', legacyUri)
    const compilerPath = settings.get('compilerPath')
    try {
        await settings.update('compilerPath', 'node', vscode.ConfigurationTarget.Workspace)
        await vscode.window.showTextDocument(legacyDocument)
        await vscode.commands.executeCommand('lotus.check')
        assert.equal(vscode.languages.getDiagnostics(legacyUri).length, 0)
    } finally {
        await settings.update('compilerPath', compilerPath, vscode.ConfigurationTarget.Workspace)
    }
    await require('./host-modules').run(folder)
    console.log('Lotus Extension Host passed: editing, modules, navigation, auto imports and project diagnostics')
}

module.exports = { run }
