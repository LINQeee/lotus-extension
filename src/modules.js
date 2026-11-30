const fs = require('node:fs/promises')
const path = require('node:path')
const {analyze, readString} = require('./language')

const key = file => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file)
const missing = error => ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)
const canonical = async file => {
    try {
        return await fs.realpath(file)
    } catch (error) {
        if (!missing(error)) throw error
        return path.resolve(file)
    }
}
const validPath = value => value && (value.startsWith('./') || value.startsWith('../')) &&
    value.endsWith('.lt') && !value.includes('\0')
const relativePath = (file, other) => {
    const relative = path.relative(path.dirname(file), other).split(path.sep).join('/')
    if (!relative || path.isAbsolute(relative)) return
    return relative.startsWith('../') ? relative : `./${relative}`
}
const escapePath = (value, quote) => value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
    .replaceAll('\n', '\\n').replaceAll('\t', '\\t')

class ModuleFiles {
    constructor() {
        this.disk = new Map()
        this.buffers = new WeakMap()
    }

    fromDocument(document, file) {
        const previous = this.buffers.get(document)
        if (previous?.version === document.version && previous.model.file === file) return previous.model
        const model = analyze(document.getText(), file)
        this.buffers.set(document, {version: document.version, model})
        return model
    }

    async read(file, open, exportsOnly = false) {
        try {
            const real = await fs.realpath(file)
            const id = key(real)
            if (open.has(id)) return this.fromDocument(open.get(id), real)
            const stat = await fs.stat(real)
            if (!stat.isFile()) return
            const cached = this.disk.get(id)
            if (cached?.changed === stat.mtimeMs && cached.size === stat.size && (cached.model || exportsOnly))
                return cached.model
            const text = await fs.readFile(real, 'utf8')
            const model = !exportsOnly || /\bexport\b/.test(text) ? analyze(text, real) : undefined
            this.disk.set(id, {changed: stat.mtimeMs, size: stat.size, model})
            return model
        } catch (error) {
            if (!missing(error)) throw error
        }
    }
}

const loadProject = async (entry, read, cancelled = () => false) => {
    const links = new Map()
    const files = new Map([[key(entry.file), entry]])
    const paths = new Set(files.keys())
    const reads = new Map()
    for (const model of files.values()) {
        for (const statement of model.imports) {
            if (cancelled()) return
            if (!statement.path?.closed || !validPath(statement.specifier)) continue
            // Let the filesystem resolve symbolic links before interpreting a following ".."
            const requested = path.dirname(model.file) + path.sep + statement.specifier
            paths.add(key(requested))
            if (!reads.has(requested)) reads.set(requested, await read(requested))
            const target = reads.get(requested)
            if (!target) continue
            const id = key(target.file)
            if (!files.has(id)) files.set(id, target)
            paths.add(id)
            links.set(statement, files.get(id))
        }
    }
    return {entry, files, paths, links}
}

const pathCompletions = async (model, statement, offset) => {
    const literal = statement.path
    const quote = literal?.value[0] || '"'
    const prefix = literal ? readString(model.text.slice(literal.start, offset)) : ''
    const slash = prefix.lastIndexOf('/')
    const folder = prefix.slice(0, slash + 1)
    if (folder.includes('\0') || (folder && !folder.startsWith('./') && !folder.startsWith('../'))) return []
    const directory = path.dirname(model.file) + path.sep + (folder || '.')
    const start = literal ? literal.start + 1 : offset
    let end = literal ? literal.end - (literal.closed ? 1 : 0) : offset
    const lineBreak = model.text.slice(start, end).search(/[\r\n]/)
    if (lineBreak >= 0) {
        end = start + lineBreak
        if (offset > end) return []
    }
    const item = (name, isFolder, value) => {
        let insertion = escapePath(value, quote)
        if (!literal) insertion = quote + insertion
        if (!isFolder && (!literal?.closed || lineBreak >= 0)) insertion += quote
        return {name, isFolder, value, insertion, start, end}
    }
    let entries
    try {
        entries = await fs.readdir(directory, {withFileTypes: true})
    } catch (error) {
        if (missing(error)) return []
        throw error
    }
    const items = [item('../', true, folder + '../')]
    for (const entry of entries) {
        if (entry.name.startsWith('.') && !prefix.slice(slash + 1).startsWith('.')) continue
        let info = entry
        const raw = directory + path.sep + entry.name
        if (entry.isSymbolicLink()) {
            try { info = await fs.stat(raw) } catch (error) {
                if (missing(error)) continue
                throw error
            }
        }
        const isFolder = info.isDirectory()
        if (!isFolder && (!info.isFile() || !entry.name.endsWith('.lt') || key(raw) === key(model.file))) continue
        const name = entry.name + (isFolder ? '/' : '')
        items.push(item(name, isFolder, (folder || './') + name))
    }
    return items
}

const autoImport = (model, symbol, links, wordStart) => {
    if (key(symbol.model.file) === key(model.file) || model.root.names.has(symbol.name) || model.importedNames.has(symbol.name)) return
    const specifier = relativePath(model.file, symbol.model.file)
    if (!specifier) return
    const existing = model.imports.filter(s => links.get(s)?.file === symbol.model.file && s.bindings.length)
    if (existing.some(s => s.bindings.some(binding => binding.name === symbol.name))) return
    const statement = existing[0]
    if (statement) return {offset: statement.bindings[0].original.start, text: symbol.name + ', ', specifier}
    const eol = model.text.includes('\r\n') ? '\r\n' : '\n'
    const offset = model.tokens[0]?.start ?? wordStart
    const blankLine = model.tokens[0]?.value === 'import' ? '' : eol
    const text = `import { ${symbol.name} } from "${escapePath(specifier, '"')}"${eol}${blankLine}`
    return {offset, text, specifier}
}

module.exports = {ModuleFiles, canonical, key, validPath, relativePath, escapePath, loadProject, pathCompletions, autoImport}
