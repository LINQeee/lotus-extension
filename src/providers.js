const vscode = require('vscode')
const {keywords, builtins, semanticTokens, callAt} = require('./language')
const {relativePath, escapePath, pathCompletions, autoImport} = require('./modules')
const {sourceRange, uriFor} = require('./workspace')

const kinds = vscode.CompletionItemKind
const kindOf = symbol => symbol.kind === 'function' && symbol.scope?.owner?.kind === 'class' ? 'Method' :
    ({function: 'Function', class: 'Class', field: 'Field', parameter: 'Variable', variable: 'Variable'})[symbol.kind]
const itemFor = symbol => {
    const item = new vscode.CompletionItem(symbol.name, kinds[kindOf(symbol)])
    item.detail = symbol.detail
    return item
}
const wordAt = (model, offset) => {
    const index = model.indexAt(offset)
    let token = model.tokens[index]
    if (token?.kind === 'word' && offset <= token.end) return {token, index}
    token = model.tokens[index - 1]
    if (token?.kind === 'word' && offset === token.end) return {token, index: index - 1}
}
const importLocation = (specifier, name, statement, document) => {
    const quoted = `"${escapePath(specifier, '"')}"`
    if (statement.path) {
        const {start, end} = statement.path
        return {edit: vscode.TextEdit.replace(new vscode.Range(document.positionAt(start), document.positionAt(end)), quoted)}
    }
    if (statement.from) return {edit: vscode.TextEdit.insert(document.positionAt(statement.from.end), ' ' + quoted)}
    if (statement.close) return {edit: vscode.TextEdit.insert(document.positionAt(statement.close.end), ' from ' + quoted)}
    return {insert: `${name} } from ${quoted}`}
}

const registerProviders = (context, modules, tokensChanged) => {
    const selector = {language: 'lotus'}
    const legend = new vscode.SemanticTokensLegend(['class', 'function', 'method', 'parameter', 'variable', 'property'],
        ['declaration', 'defaultLibrary'])

    const completions = async (document, position, token) => {
        const project = await modules.project(document, token)
        if (!project) return
        const {entry: model, links} = project
        const offset = document.offsetAt(position)
        const pathContext = model.pathAt(offset) || model.imports.find(s => s.from && !s.path && s.from.end <= offset &&
            /^\s*$/.test(model.text.slice(s.from.end, offset)))
        if (pathContext) {
            const paths = await pathCompletions(model, pathContext, offset)
            return paths.map(path => {
                const item = new vscode.CompletionItem(path.name, path.isFolder ? kinds.Folder : kinds.File)
                item.insertText = path.insertion
                item.range = sourceRange(model, path.start, path.end)
                item.filterText = path.value
                item.detail = path.value
                if (path.isFolder) item.command = {command: 'editor.action.triggerSuggest', title: 'Choose a module'}
                return item
            })
        }
        if (model.hiddenAt(offset)) return []

        const word = wordAt(model, offset)?.token
        const start = word?.start ?? offset
        const prefix = model.text.slice(start, offset).toLowerCase()
        const statement = model.importAt(offset)
        if (statement) {
            if (model.tokens[model.indexAt(start - 1)]?.value === 'as') return []
            const target = links.get(statement)
            const sources = target ? [target] : statement.specifier ? [] : await modules.exportedModules(document, project, token)
            const existing = statement.bindings.filter(binding => binding.original !== word)
            const items = []
            for (const source of sources) {
                if (!target && existing.some(binding => !source.exports.has(binding.name))) continue
                const specifier = relativePath(model.file, source.file)
                if (!specifier) continue
                for (const symbol of source.exports.values()) {
                    if (existing.some(binding => binding.name === symbol.name)) continue
                    const item = itemFor(symbol)
                    item.label = {label: symbol.name, description: specifier}
                    item.range = sourceRange(model, start, word?.end ?? offset)
                    if (!target) {
                        const {edit, insert} = importLocation(specifier, symbol.name, statement, document)
                        if (edit) item.additionalTextEdits = [edit]
                        else item.insertText = insert
                    }
                    items.push(item)
                }
            }
            return items
        }
        const members = model.memberItems(offset, links)
        if (members) return members.map(itemFor)

        const visible = model.visible(offset, links)
        const result = visible.map(itemFor)
        const names = new Set(visible.map(s => s.name))
        for (const word of keywords) result.push(new vscode.CompletionItem(word, kinds.Keyword))
        for (const [name, detail] of Object.entries(builtins)) {
            const item = new vscode.CompletionItem(name, kinds.Function)
            item.detail = detail
            result.push(item)
            names.add(name)
        }
        if (!prefix) return result
        for (const source of await modules.exportedModules(document, project, token)) {
            for (const symbol of source.exports.values()) {
                if (names.has(symbol.name) || !symbol.name.toLowerCase().includes(prefix)) continue
                const edit = autoImport(model, symbol, links, start)
                if (!edit) continue
                const item = itemFor(symbol)
                item.label = {label: symbol.name, description: edit.specifier}
                item.detail = `Auto import from ${edit.specifier}\n${symbol.detail}`
                item.sortText = 'zz' + symbol.name
                item.range = sourceRange(model, start, word.end)
                if (edit.offset === start) item.insertText = edit.text + symbol.name
                else item.additionalTextEdits = [vscode.TextEdit.insert(document.positionAt(edit.offset), edit.text)]
                result.push(item)
            }
        }
        return result
    }

    const occurrence = async (document, position, token) => {
        const project = await modules.project(document, token)
        if (!project) return
        const {entry: model, links} = project
        const offset = document.offsetAt(position)
        const path = model.pathAt(offset)
        if (path) return {target: links.get(path), project, detail: path.specifier, range: sourceRange(model, path.path.start, path.path.end)}
        const word = wordAt(model, offset)
        if (!word) return
        const symbol = model.symbolAt(word.index, links)
        const origin = symbol?.model && symbol.model !== model ? relativePath(model.file, symbol.model.file) : undefined
        const detail = symbol?.detail || (Object.hasOwn(builtins, word.token.value) ? builtins[word.token.value] : undefined)
        return {project, symbol, origin, detail, range: sourceRange(model, word.token.start, word.token.end)}
    }
    const documentSymbol = symbol => {
        const {model, offset, name} = symbol
        const selection = sourceRange(model, offset, offset + name.length)
        const result = new vscode.DocumentSymbol(name, symbol.type, vscode.SymbolKind[kindOf(symbol)],
            sourceRange(model, offset, symbol.body?.end ?? offset + name.length), selection)
        if (symbol.kind === 'class')
            result.children = [...symbol.body.names.values()].map(documentSymbol)
        return result
    }
    const importFixes = async (document, range, context, token) => {
        const missing = context.diagnostics.flatMap(diagnostic => {
            if (diagnostic.source !== 'lotus') return []
            const match = /^(?:Unknown type '(\w+)'|function '(\w+)' is not declared)$/.exec(diagnostic.message)
            return match ? [{diagnostic, name: match[1] || match[2], kind: match[1] ? 'class' : 'function'}] : []
        })
        if (!missing.length) return
        const project = await modules.project(document, token)
        if (!project) return
        const sources = await modules.exportedModules(document, project, token)
        const fixes = []
        for (const {diagnostic, name, kind} of missing) {
            for (const source of sources) {
                const symbol = source.exports.get(name)
                if (symbol?.kind !== kind) continue
                const edit = autoImport(project.entry, symbol, project.links, document.offsetAt(diagnostic.range.start))
                if (!edit) continue
                const fix = new vscode.CodeAction(`Import ${name} from ${edit.specifier}`, vscode.CodeActionKind.QuickFix)
                fix.edit = new vscode.WorkspaceEdit()
                fix.edit.insert(document.uri, document.positionAt(edit.offset), edit.text)
                fix.diagnostics = [diagnostic]
                fixes.push(fix)
            }
        }
        return fixes
    }
    const workspaceSymbols = async (query, token) => {
        const open = await modules.openFiles()
        const folders = vscode.workspace.workspaceFolders || []
        const catalogs = await Promise.all(folders.map(folder => modules.folderExports(folder, open, token)))
        const found = []
        const search = query.toLowerCase()
        for (const model of new Map(catalogs.flatMap(catalog => [...catalog])).values()) {
            if (token.isCancellationRequested) return
            for (const symbol of model.exports.values()) {
                if (!symbol.name.toLowerCase().includes(search)) continue
                const uri = uriFor(model, open)
                const location = new vscode.Location(uri, sourceRange(model, symbol.offset, symbol.offset + symbol.name.length))
                found.push(new vscode.SymbolInformation(symbol.name, vscode.SymbolKind[kindOf(symbol)],
                    vscode.workspace.asRelativePath(uri), location))
            }
        }
        return found
    }
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(selector, {provideCodeActions: importFixes},
            {providedCodeActionKinds: [vscode.CodeActionKind.QuickFix]}),
        vscode.languages.registerWorkspaceSymbolProvider({provideWorkspaceSymbols: workspaceSymbols}),
        vscode.languages.registerCompletionItemProvider(selector, {provideCompletionItems: completions}, '.', '/', '"', "'", '{', ','),
        vscode.languages.registerDefinitionProvider(selector, {async provideDefinition(doc, pos, token) {
            const hit = await occurrence(doc, pos, token)
            if (hit?.target) return new vscode.Location(uriFor(hit.target, hit.project.open), new vscode.Position(0, 0))
            const s = hit?.symbol
            if (s?.model) return new vscode.Location(uriFor(s.model, hit.project.open),
                sourceRange(s.model, s.offset, s.offset + (s.original || s.name).length))
        }}),
        vscode.languages.registerHoverProvider(selector, {async provideHover(doc, pos, token) {
            const hit = await occurrence(doc, pos, token)
            if (!hit?.detail) return
            const markdown = new vscode.MarkdownString().appendCodeblock(hit.detail, 'lotus')
            if (hit.origin) markdown.appendText('\n' + hit.origin)
            return new vscode.Hover(markdown, hit.range)
        }}),
        vscode.languages.registerSignatureHelpProvider(selector, {async provideSignatureHelp(doc, pos, token) {
            const project = await modules.project(doc, token)
            if (!project) return
            const offset = doc.offsetAt(pos)
            if (project.entry.hiddenAt(offset)) return
            const call = callAt(project.entry, offset, project.links)
            if (!call) return
            const signature = new vscode.SignatureInformation(call.fn.detail)
            signature.parameters = call.fn.params.map(label => new vscode.ParameterInformation(label))
            const help = new vscode.SignatureHelp()
            help.signatures = [signature]
            help.activeSignature = 0
            help.activeParameter = call.parameter
            return help
        }}, '(', ','),
        vscode.languages.registerDocumentSymbolProvider(selector, {async provideDocumentSymbols(doc, token) {
            const graph = await modules.project(doc, token)
            return graph && graph.entry.symbols.filter(s => s.scope === graph.entry.root && ['class', 'function'].includes(s.kind)).map(documentSymbol)
        }}),
        vscode.languages.registerDocumentSemanticTokensProvider(selector, {
            onDidChangeSemanticTokens: tokensChanged.event,
            async provideDocumentSemanticTokens(document, token) {
                const project = await modules.project(document, token)
                if (!project) return
                const builder = new vscode.SemanticTokensBuilder(legend)
                for (const s of semanticTokens(project.entry, project.links))
                    builder.push(sourceRange(project.entry, s.offset, s.offset + s.length), s.type, s.modifiers)
                return builder.build()
            }
        }, legend))
}

module.exports = {registerProviders}
