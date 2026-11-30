const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {validPath, key} = require('./modules')

const readDiagnostic = (stderr, failed = false) => {
    const clean = stderr.replace(/\x1b\[[0-9;]*m/g, '').trimEnd()
    const location = /^ *--> (.+):(\d+):(\d+)[ \t]*\r?$/m.exec(clean)
    const header = (location ? clean.slice(0, location.index) : clean).trim()
    const message = /^error:[ \t]*([\s\S]+)$/im.exec(header)?.[1] || (failed && header.split(/\r?\n/)[0])
    if (!message) return
    if (!location) return {message}
    return {message, file: location[1], line: Number(location[2]) - 1, column: Number(location[3]) - 1,
        width: /^[ \t]*\|[ \t]*(\^+)/m.exec(clean.slice(location.index))?.[1].length || 1}
}

const rangeOffsets = (diagnostic, text) => {
    let lineStart = 0
    for (let i = 0; i < diagnostic.line; i++) {
        const next = text.indexOf('\n', lineStart)
        if (next === -1) break
        lineStart = next + 1
    }
    const newline = text.indexOf('\n', lineStart)
    const bytes = Buffer.from(text.slice(lineStart, newline < 0 ? text.length : newline).replace(/\r$/, ''))
    const column = Math.max(0, Math.min(bytes.length, diagnostic.column))
    const offset = byte => lineStart + bytes.subarray(0, byte).toString().length
    return {start: offset(column), end: offset(column + diagnostic.width)}
}

const compilerLocation = (file, text, offset) => {
    const before = text.slice(0, offset)
    const column = Buffer.byteLength(before.slice(before.lastIndexOf('\n') + 1)) + 1
    return `${file}:${before.split('\n').length}:${column}`
}

// Keep the edits to import literals to map compiler positions back to editor text
const checkInput = async (project, dirty) => {
    const {entry, files, links} = project
    if (![...files.values()].some(dirty)) return {
        file: entry.file,
        locate(info) {
            const model = files.get(key(info.file))
            if (model) return {model, ...rangeOffsets(info, model.text), message: info.message}
        }
    }

    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lotus-check-')))
    const names = new Map([...files.values()].map((model, i) => [model, `m${i}.lt`]))
    const snapshots = new Map()
    const dispose = () => fs.rm(directory, {recursive: true, force: true})
    try {
        let missing = 0
        for (const model of files.values()) {
            const edits = []
            let text = ''
            let end = 0
            for (const statement of model.imports) {
                if (!statement.path?.closed || !validPath(statement.specifier)) continue
                const target = links.get(statement)
                const relative = './' + (target ? names.get(target) : `missing${missing++}.lt`)
                const original = statement.path
                text += model.text.slice(end, original.start)
                const start = text.length
                text += `"${relative}"`
                edits.push({start, end: text.length, original, statement, relative})
                end = original.end
            }
            text += model.text.slice(end)
            const file = path.join(directory, names.get(model))
            await fs.writeFile(file, text)
            snapshots.set(key(file), {file, model, text, edits})
        }
    } catch (error) {
        await dispose()
        throw error
    }
    return {
        file: path.join(directory, names.get(entry)), dispose,
        locate(info) {
            const shadow = snapshots.get(key(info.file))
            if (!shadow) return
            const range = rangeOffsets(info, shadow.text)
            const originalOffset = (offset, end) => {
                let delta = 0
                for (const edit of shadow.edits) {
                    if (offset <= edit.start) break
                    if (offset < edit.end) return end ? edit.original.end : edit.original.start
                    delta = edit.original.end - edit.end
                }
                return offset + delta
            }
            let message = info.message
            // Restore a quoted module path, including the compiler's full path on a read error
            const start = originalOffset(range.start, false)
            const statement = shadow.edits.find(edit => edit.statement.start <= start && start < edit.original.end)
            if (statement) {
                const {relative, statement: {specifier}} = statement
                message = message.replaceAll(directory + path.sep + relative, path.dirname(shadow.model.file) + path.sep + specifier)
                    .replaceAll(`'${relative}'`, `'${specifier}'`)
            }
            for (const snapshot of snapshots.values()) {
                if (info.message.startsWith('Import cycle:')) {
                    for (const edit of snapshot.edits) {
                        const frame = compilerLocation(snapshot.file, snapshot.text, edit.start)
                        const original = compilerLocation(snapshot.model.file, snapshot.model.text, edit.original.start)
                        message = message.replaceAll(frame + ' ->', original + ' ->')
                    }
                }
                message = message.replaceAll(snapshot.file, snapshot.model.file)
            }
            return {model: shadow.model, start, end: originalOffset(range.end, true), message}
        }
    }
}

module.exports = {readDiagnostic, rangeOffsets, checkInput}
