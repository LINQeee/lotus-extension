const vscode = require('vscode')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const { execFile } = require('node:child_process')
const { analyze, keywords, builtins, semanticTokens, parseDiagnostic } = require('./language')

const activate = context => {
    const diagnostics = vscode.languages.createDiagnosticCollection('lotus')
    const output = vscode.window.createOutputChannel('Lotus')
    const running = new Map()
    const timers = new Map()
    let disposed = false
    const failures = new Map()
    const status = vscode.languages.createLanguageStatusItem('lotus.compiler', { language: 'lotus' })
    status.name = 'Lotus compiler'
    const refreshStatus = () => {
        const failure = failures.get(vscode.window.activeTextEditor?.document.uri.toString())
        status.text = failure ? 'Lotus: check failed' : 'Lotus'
        status.detail = failure || 'Compiler checks run while typing'
        status.severity = failure ? vscode.LanguageStatusSeverity.Error : vscode.LanguageStatusSeverity.Information
        status.command = { command: 'lotus.showOutput', title: 'Show Compiler Output' }
    }
    const reportFailure = (document, message, manual) => {
        failures.set(document.uri.toString(), message)
        refreshStatus()
        output.appendLine(message)
        if (manual) {
            output.show(true)
            vscode.window.showErrorMessage('Lotus check failed. See the Lotus output channel.')
        }
    }
    const selector = { language: 'lotus' }
    const config = document => vscode.workspace.getConfiguration('lotus', document.uri)
    const root = document => vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ||
        (document.isUntitled ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.tmpdir() : path.dirname(document.uri.fsPath))
    const resolve = (value, document) => path.isAbsolute(value) || !/[\\/]/.test(value) ? value : path.resolve(root(document), value)
    const stop = document => {
        const key = document.uri.toString()
        clearTimeout(timers.get(key))
        timers.delete(key)
        running.get(key)?.child?.kill()
        running.delete(key)
        diagnostics.delete(document.uri)
        failures.delete(key)
        refreshStatus()
    }
    const check = async (document, manual = false) => {
        stop(document)
        if (!vscode.workspace.isTrusted || document.languageId !== 'lotus' ||
            !['file', 'untitled'].includes(document.uri.scheme)) return
        const settings = config(document)
        if (!manual && !settings.get('diagnostics.enabled')) return
        const key = document.uri.toString()
        const version = document.version
        const text = document.getText()
        const run = { child: null }
        running.set(key, run)
        const isCurrent = () => running.get(key) === run && !document.isClosed && document.version === version
        const compiler = resolve(settings.get('compilerPath'), document)
        let directory
        try {
            directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lotus-check-'))
            const snapshot = path.join(directory, 'source.lt')
            await fs.writeFile(snapshot, text)
            if (!isCurrent()) return
            const args = ['check', snapshot]
            const libraries = settings.get('librariesPath')
            if (libraries) args.push('--libs', path.resolve(root(document), libraries))
            output.appendLine(`Check ${document.uri.toString()}: ${JSON.stringify([compiler, ...args])} (cwd: ${root(document)})`)
            const { error, stderr } = await new Promise(resolve => {
                run.child = execFile(compiler, args,
                    { cwd: root(document), timeout: settings.get('diagnostics.timeout'), maxBuffer: 1024 * 1024, windowsHide: true },
                    (error, stdout, stderr) => resolve({ error, stderr }))
            })
            if (!isCurrent()) return
            if (error?.killed || error?.code === 'ENOENT' || error?.code === 'EACCES') {
                reportFailure(document, `Cannot check with ${compiler}: ${error.message}`, manual)
                return
            }
            const parsed = parseDiagnostic(stderr, text, error?.code === 1)
            if (parsed?.line !== undefined) {
                const range = document.validateRange(new vscode.Range(parsed.line, parsed.start, parsed.line, parsed.end))
                const diagnostic = new vscode.Diagnostic(range, parsed.message, vscode.DiagnosticSeverity.Error)
                diagnostic.source = 'lotus'
                diagnostics.set(document.uri, [diagnostic])
            } else if (parsed || error) {
                const message = parsed
                    ? `${compiler}: ${parsed.message} (compiler did not provide a source location; check lotus.compilerPath and rebuild the compiler)`
                    : `${compiler}: ${stderr || error.message}`
                reportFailure(document, message, manual)
            } else if (manual) vscode.window.showInformationMessage('Lotus: no errors found')
        } catch (error) {
            if (isCurrent()) reportFailure(document, `Cannot check with ${compiler}: ${error.message}`, manual)
        } finally {
            if (running.get(key) === run) running.delete(key)
            if (directory) {
                try {
                    await fs.rm(directory, { recursive: true, force: true })
                } catch (error) {
                    if (!disposed) output.appendLine(`Cannot remove check snapshot: ${error.message}`)
                }
            }
        }
    }
    const scheduleCheck = document => {
        stop(document)
        if (document.languageId !== 'lotus' || !vscode.workspace.isTrusted || !config(document).get('diagnostics.enabled')) return
        timers.set(document.uri.toString(), setTimeout(() => check(document), config(document).get('diagnostics.delay')))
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
    const legend = new vscode.SemanticTokensLegend(['class', 'function', 'method', 'parameter', 'variable', 'property'], ['declaration', 'defaultLibrary'])
    context.subscriptions.push(diagnostics, output, status,
        vscode.commands.registerCommand('lotus.showOutput', () => output.show(true)),
        vscode.window.onDidChangeActiveTextEditor(refreshStatus),
        vscode.languages.registerDocumentSemanticTokensProvider({ language: 'lotus' }, {
            provideDocumentSemanticTokens(document) {
                const builder = new vscode.SemanticTokensBuilder(legend)
                for (const token of semanticTokens(document.getText())) {
                    const start = document.positionAt(token.offset)
                    builder.push(new vscode.Range(start, document.positionAt(token.offset + token.length)), token.type, token.modifiers)
                }
                return builder.build()
            }
        }, legend),
        { dispose: () => {
            disposed = true
            for (const timer of timers.values()) clearTimeout(timer)
            for (const run of running.values()) run.child?.kill()
            running.clear()
        } },
        vscode.workspace.onDidOpenTextDocument(document => check(document)),
        vscode.workspace.onDidSaveTextDocument(document => check(document)),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (event.contentChanges.length) scheduleCheck(event.document)
        }),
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
        if (action === 'check') return check(document, true)
        if (!await document.save() || document.uri.scheme !== 'file') return
        const settings = config(document)
        const args = [action, document.uri.fsPath]
        if (settings.get('librariesPath')) args.push('--libs', path.resolve(root(document), settings.get('librariesPath')))
        const task = new vscode.Task({ type: 'lotus', action }, vscode.workspace.getWorkspaceFolder(document.uri) || vscode.TaskScope.Global,
            `Lotus ${action}`, 'lotus', new vscode.ProcessExecution(resolve(settings.get('compilerPath'), document), args, { cwd: root(document) }))
        await vscode.tasks.executeTask(task)
    }))
    refreshStatus()
    vscode.workspace.textDocuments.forEach(document => check(document))
}

module.exports = { activate }
