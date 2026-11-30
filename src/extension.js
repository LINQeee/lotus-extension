const vscode = require('vscode')
const path = require('node:path')
const {execFile} = require('node:child_process')
const {WorkspaceModules, isLotus, rootFor, uriFor, sourceRange} = require('./workspace')
const {canonical, key} = require('./modules')
const {checkInput, readDiagnostic} = require('./diagnostics')
const {registerProviders} = require('./providers')

const activate = context => {
    const modules = new WorkspaceModules()
    const diagnostics = vscode.languages.createDiagnosticCollection('lotus')
    const output = vscode.window.createOutputChannel('Lotus')
    const status = vscode.languages.createLanguageStatusItem('lotus.compiler', {language: 'lotus'})
    status.name = 'Lotus compiler'
    const failures = new Map()
    const timers = new Map()
    const running = new Map()
    const dependencies = new Map()
    const reports = new Map()
    const tokensChanged = new vscode.EventEmitter()
    let disposed = false

    const config = doc => vscode.workspace.getConfiguration('lotus', doc.uri)
    const compilerFor = doc => {
        const value = config(doc).get('compilerPath')
        return /[\\/]/.test(value) ? path.resolve(rootFor(doc), value) : value
    }
    const argsFor = (action, file, doc) => {
        const libs = config(doc).get('librariesPath')
        return libs ? [action, file, '--libs', path.resolve(rootFor(doc), libs)] : [action, file]
    }

    const refreshStatus = () => {
        const failure = failures.get(vscode.window.activeTextEditor?.document.uri.toString())
        status.text = failure ? 'Lotus: check failed' : 'Lotus'
        status.detail = failure || 'Compiler checks run while typing'
        status.severity = failure ? vscode.LanguageStatusSeverity.Error : vscode.LanguageStatusSeverity.Information
        status.command = { command: 'lotus.showOutput', title: 'Show Compiler Output' }
    }

    // Several entries can report the same error in a shared module
    const report = (owner, next) => {
        const previous = reports.get(owner)
        if (next) reports.set(owner, next)
        else reports.delete(owner)
        const affected = new Map()
        for (const item of [previous, next]) if (item) affected.set(item.uri.toString(), item.uri)
        for (const [id, uri] of affected) {
            const items = []
            for (const {uri: source, diagnostic} of reports.values())
                if (source.toString() === id && !items.some(d => d.message === diagnostic.message && d.range.isEqual(diagnostic.range)))
                    items.push(diagnostic)
            if (items.length) diagnostics.set(uri, items)
            else diagnostics.delete(uri)
        }
    }

    const cancel = owner => {
        clearTimeout(timers.get(owner))
        timers.delete(owner)
        running.get(owner)?.child?.kill()
        running.delete(owner)
    }
    const clear = owner => {
        failures.delete(owner)
        report(owner)
        refreshStatus()
    }
    const check = async (doc, manual = false) => {
        if (!isLotus(doc) || disposed) return
        const owner = doc.uri.toString()
        cancel(owner)
        if (!vscode.workspace.isTrusted || (!manual && !config(doc).get('diagnostics.enabled'))) return clear(owner)
        const version = doc.version
        const run = {}
        running.set(owner, run)
        const current = () => !disposed && running.get(owner) === run && !doc.isClosed && version === doc.version
        const compiler = compilerFor(doc)
        let input
        try {
            const graph = await modules.project(doc, {get isCancellationRequested() { return !current() }})
            if (!current() || !graph) return
            dependencies.set(owner, graph.paths)
            input = await checkInput(graph, model => {
                const open = graph.open.get(key(model.file))
                return open?.isDirty || open?.isUntitled
            })
            if (!current()) return
            const args = argsFor('check', input.file, doc)
            output.appendLine(`Check ${doc.uri.toString()}: ${JSON.stringify([compiler, ...args])}`)
            const {error, stderr} = await new Promise(resolve => {
                run.child = execFile(compiler, args,
                    {cwd: rootFor(doc), timeout: config(doc).get('diagnostics.timeout'), maxBuffer: 1024 * 1024, windowsHide: true},
                    (error, stdout, stderr) => resolve({error, stderr}))
            })
            if (!current()) return
            if (error?.killed || (error && error.code !== 1)) throw error
            const info = readDiagnostic(stderr, error?.code === 1)
            if (!info && !error) {
                clear(owner)
                if (manual) vscode.window.showInformationMessage('Lotus: no errors found')
                return
            }
            const result = info?.file && input.locate(info)
            if (!result) throw new Error(info?.message || stderr || error?.message)
            const range = sourceRange(result.model, result.start, result.end)
            const diagnostic = new vscode.Diagnostic(range, result.message, vscode.DiagnosticSeverity.Error)
            diagnostic.source = 'lotus'
            const uri = uriFor(result.model, graph.open)
            failures.delete(owner)
            refreshStatus()
            report(owner, {uri, diagnostic})
            output.appendLine(`${uri.toString()}:${range.start.line + 1}:${range.start.character + 1}: ${result.message}`)
        } catch (error) {
            if (!current()) return
            report(owner)
            const message = `Cannot check with ${compiler}: ${error.message}`
            failures.set(owner, message)
            refreshStatus()
            output.appendLine(message)
            if (manual) {
                output.show(true)
                vscode.window.showErrorMessage('Lotus check failed. See the Lotus output channel.')
            }
        } finally {
            if (running.get(owner) === run) running.delete(owner)
            if (input?.dispose) {
                try { await input.dispose() } catch (error) {
                    if (!disposed) output.appendLine(`Cannot remove check snapshot: ${error.message}`)
                }
            }
        }
    }
    const schedule = doc => {
        if (!isLotus(doc) || disposed) return
        const owner = doc.uri.toString()
        cancel(owner)
        if (!vscode.workspace.isTrusted || !config(doc).get('diagnostics.enabled')) return clear(owner)
        timers.set(owner, setTimeout(() => check(doc), config(doc).get('diagnostics.delay')))
    }
    const refreshDependents = async (file, except) => {
        const real = key(await canonical(file))
        if (disposed) return
        for (const doc of vscode.workspace.textDocuments) {
            const paths = dependencies.get(doc.uri.toString())
            if (doc !== except && (paths?.has(real) || paths?.has(key(file)))) schedule(doc)
        }
        tokensChanged.fire()
    }
    const changed = doc => {
        if (!isLotus(doc)) return
        schedule(doc)
        if (doc.uri.scheme === 'file') return refreshDependents(doc.uri.fsPath, doc)
    }
    const diskChanged = uri => {
        modules.invalidate(uri)
        return refreshDependents(uri.fsPath)
    }
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.lt')
    context.subscriptions.push(diagnostics, output, status, tokensChanged, watcher,
        watcher.onDidCreate(diskChanged), watcher.onDidChange(diskChanged), watcher.onDidDelete(diskChanged),
        vscode.workspace.onDidChangeWorkspaceFolders(() => modules.catalogs.clear()),
        vscode.commands.registerCommand('lotus.showOutput', () => output.show(true)),
        vscode.window.onDidChangeActiveTextEditor(refreshStatus),
        vscode.workspace.onDidOpenTextDocument(changed),
        vscode.workspace.onDidSaveTextDocument(doc => {
            if (isLotus(doc)) {
                modules.invalidate(doc.uri)
                return changed(doc)
            }
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (event.contentChanges.length) return changed(event.document)
        }),
        vscode.workspace.onDidCloseTextDocument(doc => {
            if (!isLotus(doc)) return
            const owner = doc.uri.toString()
            cancel(owner)
            clear(owner)
            dependencies.delete(owner)
            if (doc.uri.scheme === 'file') return refreshDependents(doc.uri.fsPath, doc)
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => vscode.workspace.textDocuments.forEach(schedule)),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('lotus')) vscode.workspace.textDocuments.forEach(schedule)
        }),
        {dispose() {
            disposed = true
            for (const timer of timers.values()) clearTimeout(timer)
            for (const run of running.values()) run.child?.kill()
        }})
    registerProviders(context, modules, tokensChanged)
    for (const action of ['check', 'run', 'build']) context.subscriptions.push(vscode.commands.registerCommand(`lotus.${action}`, async () => {
        const document = vscode.window.activeTextEditor?.document
        if (!document || !isLotus(document)) return
        if (!vscode.workspace.isTrusted) {
            vscode.window.showWarningMessage('Trust this workspace before running the Lotus compiler.')
            return
        }
        if (action === 'check') return check(document, true)
        if (!await document.save() || document.uri.scheme !== 'file') return
        const graph = await modules.project(document)
        for (const id of graph.files.keys()) {
            const dep = graph.open.get(id)
            if (dep?.isDirty && !await dep.save()) return
        }
        const task = new vscode.Task({type: 'lotus', action}, vscode.workspace.getWorkspaceFolder(document.uri) || vscode.TaskScope.Global,
            `Lotus ${action}`, 'lotus', new vscode.ProcessExecution(compilerFor(document), argsFor(action, document.uri.fsPath, document),
                {cwd: rootFor(document)}))
        await vscode.tasks.executeTask(task)
    }))
    refreshStatus()
    vscode.workspace.textDocuments.forEach(schedule)
}

module.exports = {activate}
