const assert = require('node:assert/strict')
const vscode = require('vscode')

const run = async () => {
    const folder = vscode.workspace.workspaceFolders[0].uri
    const uri = vscode.Uri.joinPath(folder, 'example.lt')
    const source = `class User {
    name: string = "Alex"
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
    await vscode.extensions.getExtension('LINQeee.lotus-extension').activate()
    assert.equal(document.languageId, 'lotus')
    const position = document.positionAt(source.lastIndexOf('user.name') + 'user.'.length)
    const completions = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', uri, position)
    assert.ok(completions.items.some(item => item.label === 'name'))
    assert.ok(completions.items.some(item => item.label === 'greet'))
    const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, position)
    assert.equal(definitions[0].range.start.line, 1)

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
    await document.save()
    const diagnostics = await errors
    assert.equal(diagnostics[0].source, 'lotus')
    assert.equal(diagnostics[0].range.start.line, 8)
    assert.match(diagnostics[0].message, /missing/)
    console.log('Lotus Extension Host: completion, definition and configured compiler diagnostics passed')
}

module.exports = { run }
