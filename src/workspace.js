const vscode = require('vscode')
const path = require('node:path')
const os = require('node:os')
const {ModuleFiles, canonical, key, loadProject} = require('./modules')

const isLotus = document => document.languageId === 'lotus' && ['file', 'untitled'].includes(document.uri.scheme)
const folderFor = document => vscode.workspace.getWorkspaceFolder(document.uri) ||
    (document.isUntitled ? vscode.workspace.workspaceFolders?.[0] : undefined)
const rootFor = document => folderFor(document)?.uri.fsPath ||
    (document.isUntitled ? os.tmpdir() : path.dirname(document.uri.fsPath))

const fileFor = document => document.isUntitled
    ? path.resolve(rootFor(document), document.uri.fsPath) : canonical(document.uri.fsPath)

const lineStarts = new WeakMap()
const position = (model, offset) => {
    let lines = lineStarts.get(model)
    if (!lines) {
        lines = [0]
        for (let i = model.text.indexOf('\n'); i >= 0; i = model.text.indexOf('\n', i + 1)) lines.push(i + 1)
        lineStarts.set(model, lines)
    }
    let low = 0
    let high = lines.length
    while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2)
        if (lines[mid] <= offset) low = mid
        else high = mid
    }
    return new vscode.Position(low, offset - lines[low])
}
const sourceRange = (model, start, end) => new vscode.Range(position(model, start), position(model, end))
const uriFor = (model, open) => open.get(key(model.file))?.uri || vscode.Uri.file(model.file)

class WorkspaceModules {
    constructor() {
        this.files = new ModuleFiles()
        this.catalogs = new Map()
    }

    async openFiles() {
        const documents = vscode.workspace.textDocuments.filter(isLotus)
        return new Map(await Promise.all(documents.map(async doc => [key(await fileFor(doc)), doc])))
    }

    async project(document, token) {
        const open = await this.openFiles()
        const model = this.files.fromDocument(document, await fileFor(document))
        const graph = await loadProject(model, file => this.files.read(file, open), () => token?.isCancellationRequested)
        if (graph && !token?.isCancellationRequested) return {...graph, open}
    }

    invalidate(uri) {
        this.files.disk.delete(key(uri.fsPath))
        const folder = vscode.workspace.getWorkspaceFolder(uri)
        if (folder) this.catalogs.delete(folder.uri.toString())
    }

    async diskExports(folder) {
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.lt'),
            '**/{.git,node_modules,.results,.tools,cmake-build-*,deprecated_or_experiment_files}/**')
        const exports = new Map()
        const disk = new Map()
        for (let i = 0; i < uris.length; i += 16) {
            const models = await Promise.all(uris.slice(i, i + 16).map(uri => this.files.read(uri.fsPath, disk, true)))
            for (const model of models) if (model?.exports.size) exports.set(key(model.file), model)
        }
        return exports
    }

    async folderExports(folder, open, token) {
        if (!folder || folder.uri.scheme !== 'file') return new Map()
        const id = folder.uri.toString()
        if (!this.catalogs.has(id)) this.catalogs.set(id, this.diskExports(folder).catch(error => {
            this.catalogs.delete(id)
            throw error
        }))
        const modules = new Map(await this.catalogs.get(id))
        if (token?.isCancellationRequested) return new Map()
        for (const [file, doc] of open) {
            if (doc.isUntitled || folderFor(doc)?.uri.toString() !== id) continue
            modules.set(file, this.files.fromDocument(doc, await fileFor(doc)))
        }
        return modules
    }

    async exportedModules(document, project, token) {
        const modules = await this.folderExports(folderFor(document), project.open, token)
        if (token?.isCancellationRequested) return []
        for (const [file, model] of project.files) modules.set(file, model)
        modules.delete(key(project.entry.file))
        return [...modules.values()].filter(model => model.exports.size)
    }
}

module.exports = {WorkspaceModules, isLotus, rootFor, fileFor, uriFor, sourceRange}
