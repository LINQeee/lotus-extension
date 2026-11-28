const vscode = require('vscode')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { analyze, keywords, builtins, parseDiagnostic } = require('./language')

const activate = context => {
    const diagnostics = vscode.languages.createDiagnosticCollection('lotus')
    const output = vscode.window.createOutputChannel('Lotus')
    const running = new Map()
    const selector = { language: 'lotus', scheme: 'file' }
    const config = document => vscode.workspace.getConfiguration('lotus', document.uri)
    const root = document => vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath || path.dirname(document.uri.fsPath)
    const resolve = (value, document) => path.isAbsolute(value) || !/[\\/]/.test(value) ? value : path.resolve(root(document), value)
    const stop = document => {
        const key = document.uri.toString()
        running.get(key)?.kill()
        running.delete(key)
        diagnostics.delete(document.uri)
    }
    const check = (document, manual = false) => {
        stop(document)
        if (!vscode.workspace.isTrusted || document.isDirty || document.isUntitled || document.languageId !== 'lotus') return
        const settings = config(document)
        if (!manual && !settings.get('diagnostics.enabled')) return
        const version = document.version
        const text = document.getText()
        const args = ['check', document.uri.fsPath]
        const libraries = settings.get('librariesPath')
        if (libraries) args.push('--libs', path.resolve(root(document), libraries))
        const child = execFile(resolve(settings.get('compilerPath'), document), args,
            { cwd: root(document), timeout: settings.get('diagnostics.timeout'), maxBuffer: 1024 * 1024, windowsHide: true },
            (error, stdout, stderr) => {
                if (running.get(document.uri.toString()) !== child) return
                running.delete(document.uri.toString())
                if (document.isClosed || document.isDirty || document.version !== version) return
                if (error?.killed || error?.code === 'ENOENT' || error?.code === 'EACCES') {
                    output.appendLine(`Check failed: ${error.message}`)
                    if (manual) vscode.window.showErrorMessage('Lotus check failed. See the Lotus output channel.')
                    return
                }
                const parsed = parseDiagnostic(stderr, text, error?.code === 1)
                if (parsed) {
                    const range = document.validateRange(new vscode.Range(parsed.line, parsed.start, parsed.line, parsed.end))
                    const diagnostic = new vscode.Diagnostic(range, parsed.message, vscode.DiagnosticSeverity.Error)
                    diagnostic.source = 'lotus'
                    diagnostics.set(document.uri, [diagnostic])
                } else if (error) {
                    output.appendLine(stderr || error.message)
                    if (manual) vscode.window.showErrorMessage('Lotus check failed. See the Lotus output channel.')
                } else if (manual) vscode.window.showInformationMessage('Lotus: no errors found')
            })
        running.set(document.uri.toString(), child)
    }
    const modelFor = document => analyze(document.getText())
    const candidates = (document, position) => {
        const model = modelFor(document)
        const offset = document.offsetAt(position)
        const receiver = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.\w*$/.exec(model.source.slice(0, offset))?.[1]
        return { model, items: receiver ? model.members(receiver, offset) : model.visible(offset), receiver }
    }
    const kinds = { class: vscode.CompletionItemKind.Class, function: vscode.CompletionItemKind.Method,
        field: vscode.CompletionItemKind.Field, parameter: vscode.CompletionItemKind.Variable, variable: vscode.CompletionItemKind.Variable }
    context.subscriptions.push(diagnostics, output,
        { dispose: () => { for (const child of running.values()) child.kill() } },
        vscode.workspace.onDidOpenTextDocument(document => check(document)),
        vscode.workspace.onDidSaveTextDocument(document => check(document)),
        vscode.workspace.onDidChangeTextDocument(event => stop(event.document)),
        vscode.workspace.onDidCloseTextDocument(stop),
        vscode.workspace.onDidGrantWorkspaceTrust(() => vscode.workspace.textDocuments.forEach(document => check(document))),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('lotus')) vscode.workspace.textDocuments.forEach(document => check(document))
        }),
        vscode.languages.registerCompletionItemProvider(selector, {
            provideCompletionItems(document, position) {
                const { model, items, receiver } = candidates(document, position)
                const offset = document.offsetAt(position)
                if (model.source[offset - 1] === ' ' && document.getText()[offset - 1] !== ' ') return []
                const result = items.map(symbol => {
                    const item = new vscode.CompletionItem(symbol.name, kinds[symbol.kind])
                    item.detail = symbol.detail
                    return item
                })
                if (!receiver) {
                    result.push(...keywords.map(word => new vscode.CompletionItem(word, vscode.CompletionItemKind.Keyword)))
                    result.push(...Object.entries(builtins).map(([name, detail]) => {
                        const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function)
                        item.detail = detail
                        return item
                    }))
                }
                return result
            }
        }, '.'),
        vscode.languages.registerDefinitionProvider(selector, {
            provideDefinition(document, position) {
                const range = document.getWordRangeAtPosition(position)
                if (!range) return
                const word = document.getText(range)
                const { items } = candidates(document, range.end)
                const symbol = items.find(item => item.name === word)
                if (symbol?.offset !== undefined) return new vscode.Location(document.uri, document.positionAt(symbol.offset))
            }
        }),
        vscode.languages.registerHoverProvider(selector, {
            provideHover(document, position) {
                const range = document.getWordRangeAtPosition(position)
                if (!range) return
                const word = document.getText(range)
                const { items, receiver } = candidates(document, range.end)
                const detail = items.find(item => item.name === word)?.detail || (!receiver && builtins[word])
                if (detail) return new vscode.Hover(new vscode.MarkdownString().appendCodeblock(detail, 'lotus'), range)
            }
        }),
        vscode.languages.registerDocumentSymbolProvider(selector, {
            provideDocumentSymbols(document) {
                return modelFor(document).symbols.filter(symbol => ['class', 'function'].includes(symbol.kind)).map(symbol => {
                    const start = document.positionAt(symbol.offset)
                    const end = document.positionAt(symbol.body?.end ?? symbol.offset + symbol.name.length)
                    return new vscode.DocumentSymbol(symbol.name, symbol.type,
                        symbol.kind === 'class' ? vscode.SymbolKind.Class : vscode.SymbolKind.Method,
                        new vscode.Range(start, end), new vscode.Range(start, document.positionAt(symbol.offset + symbol.name.length)))
                })
            }
        }))
    for (const action of ['check', 'run', 'build']) context.subscriptions.push(vscode.commands.registerCommand(`lotus.${action}`, async () => {
        const document = vscode.window.activeTextEditor?.document
        if (!document || document.languageId !== 'lotus') return
        if (!vscode.workspace.isTrusted) {
            vscode.window.showWarningMessage('Trust this workspace before running the Lotus compiler.')
            return
        }
        if (!await document.save() || document.uri.scheme !== 'file') return
        if (action === 'check') return check(document, true)
        const settings = config(document)
        const args = [action, document.uri.fsPath]
        if (settings.get('librariesPath')) args.push('--libs', path.resolve(root(document), settings.get('librariesPath')))
        const task = new vscode.Task({ type: 'lotus', action }, vscode.workspace.getWorkspaceFolder(document.uri) || vscode.TaskScope.Global,
            `Lotus ${action}`, 'lotus', new vscode.ProcessExecution(resolve(settings.get('compilerPath'), document), args, { cwd: root(document) }))
        await vscode.tasks.executeTask(task)
    }))
    vscode.workspace.textDocuments.forEach(document => check(document))
}

module.exports = { activate }
