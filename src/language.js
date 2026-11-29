const keywords = ['class', 'fn', 'this', 'if', 'else', 'while', 'for', 'in', 'step', 'break', 'continue', 'next', 'return', 'new', 'true', 'false', 'int', 'long', 'float', 'double', 'bool', 'string']
const builtins = {
    print: 'print(values...) — print scalar values and a newline',
    input: 'input(): string — read a line',
    toInt: 'toInt(text: string): int — unchecked integer conversion',
    toBool: 'toBool(value: any): bool — convert a scalar value',
    randomNum: 'randomNum(min: int, max: int): int — inclusive random integer'
}

// Preserve UTF-16 offsets while hiding comments and string contents
const mask = text => text.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/g,
    value => value.replace(/[^\r\n]/g, ' '))

const analyze = text => {
    const source = mask(text)
    const scopes = [{ start: 0, end: text.length, parent: null }]
    const stack = [scopes[0]]
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '{') {
            const scope = { start: i, end: text.length, parent: stack.at(-1) }
            scopes.push(scope)
            stack.push(scope)
        } else if (source[i] === '}' && stack.length > 1) stack.pop().end = i
    }
    const scopeAt = offset => scopes.findLast(scope => scope.start <= offset && offset <= scope.end)
    const symbols = []
    const add = (match, name, kind, type, scope, body, nameIndex = 1) => {
        const offset = match.indices ? match.indices[nameIndex][0] : match.index
        symbols.push({ name, kind, type, offset, scope, body, detail: text.slice(match.index, match.index + match[0].length).trim() })
    }
    for (const match of source.matchAll(/\bclass\s+([A-Za-z_]\w*)\s*\{/gd)) {
        const body = scopes.find(scope => scope.start === match.index + match[0].lastIndexOf('{'))
        add(match, match[1], 'class', match[1], scopeAt(match.index), body)
    }
    for (const match of source.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*([A-Za-z_]\w*(?:\[\])?))?\s*\{/gd)) {
        const body = scopes.find(scope => scope.start === match.index + match[0].lastIndexOf('{'))
        add(match, match[1], 'function', match[3] || 'void', scopeAt(match.index), body)
        const paramsStart = match.index + match[0].indexOf('(') + 1
        for (const param of match[2].matchAll(/([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*(?:\[\])?)/gd))
            add({ 0: param[0], index: paramsStart + param.index }, param[1], 'parameter', param[2], body)
    }
    for (const match of source.matchAll(/\b([A-Za-z_]\w*(?:\[\])?)\s+([A-Za-z_]\w*)\s*=/gd))
        if ((!keywords.includes(match[1]) || ['int', 'long', 'float', 'double', 'bool', 'string'].includes(match[1])) &&
            !symbols.some(symbol => symbol.kind === 'class' && symbol.body === scopeAt(match.index)))
            add(match, match[2], 'variable', match[1], scopeAt(match.index), undefined, 2)
    for (const cls of symbols.filter(symbol => symbol.kind === 'class')) {
        for (const match of source.matchAll(/\b([A-Za-z_]\w*(?:\[\])?)\s+([A-Za-z_]\w*)/gd))
            if ((!keywords.includes(match[1]) || ['int', 'long', 'float', 'double', 'bool', 'string'].includes(match[1])) &&
                scopeAt(match.index) === cls.body && !symbols.some(symbol => symbol.kind === 'function' &&
                    symbol.offset < match.index && match.index < symbol.body.start))
                add(match, match[2], 'field', match[1], cls.body, undefined, 2)
    }
    const visible = offset => {
        const scopesHere = new Set()
        for (let scope = scopeAt(offset); scope; scope = scope.parent) scopesHere.add(scope)
        return symbols.filter(symbol => scopesHere.has(symbol.scope) &&
            (['class', 'function', 'field', 'parameter'].includes(symbol.kind) || symbol.offset < offset))
            .sort((a, b) => b.scope.start - a.scope.start || b.offset - a.offset)
            .filter((symbol, index, all) => all.findIndex(item => item.name === symbol.name) === index)
    }
    const members = (receiver, offset) => {
        const parts = receiver.split('.')
        let type = parts[0] === 'this'
            ? symbols.find(symbol => symbol.kind === 'class' && symbol.body.start < offset && offset < symbol.body.end)?.name
            : visible(offset).find(symbol => symbol.name === parts[0])?.type
        for (const part of parts.slice(1)) {
            const cls = symbols.find(symbol => symbol.kind === 'class' && symbol.name === type)
            type = symbols.find(symbol => symbol.scope === cls?.body && symbol.name === part)?.type
        }
        if (type?.endsWith('[]')) return [{ name: 'length', kind: 'field', type: 'int', detail: 'length: int (read-only)' }]
        const cls = symbols.find(symbol => symbol.kind === 'class' && symbol.name === type)
        return cls ? symbols.filter(symbol => symbol.scope === cls.body && ['field', 'function'].includes(symbol.kind)) : []
    }
    return { source, symbols, visible, members }
}

const semanticTokens = text => {
    const model = analyze(text)
    const declarations = new Map(model.symbols.map(symbol => [symbol.offset, symbol]))
    const classes = model.symbols.filter(symbol => symbol.kind === 'class')
    const kinds = { field: 'property', variable: 'variable', parameter: 'parameter', class: 'class', function: 'function' }
    const tokens = []
    for (const match of model.source.matchAll(/\b[A-Za-z_]\w*\b/g)) {
        const name = match[0]
        if (keywords.includes(name)) continue
        const before = model.source.slice(0, match.index)
        const after = model.source.slice(match.index + name.length)
        const declaration = declarations.get(match.index)
        let symbol = declaration
        let type
        const modifiers = declaration ? ['declaration'] : []
        if (/\.\s*$/.test(before)) type = /^\s*\(/.test(after) ? 'method' : 'property'
        else if (!declaration && /^\s*:/.test(after)) type = 'property'
        else {
            symbol ||= model.visible(match.index).find(item => item.name === name)
            if (symbol) {
                type = kinds[symbol.kind]
                if (type === 'function' && classes.some(cls => cls.body === symbol.scope)) type = 'method'
            } else if (builtins[name] && /^\s*\(/.test(after)) {
                type = 'function'
                modifiers.push('defaultLibrary')
            }
        }
        if (type) tokens.push({ offset: match.index, length: name.length, type, modifiers })
    }
    return tokens
}

const parseDiagnostic = (stderr, text, failed = false) => {
    const clean = stderr.replace(/\x1b\[[0-9;]*m/g, '')
    const message = /^error:\s*(.+)$/im.exec(clean)?.[1] || (failed && clean.trim().split('\n')[0])
    if (!message) return null
    const location = /^\s*--> .+:(\d+):(\d+)\s*$/m.exec(clean)
    if (!location) return { message }
    const lines = text.split('\n')
    const line = Math.min(Math.max(0, Number(location[1]) - 1), lines.length - 1)
    const bytes = Buffer.from(lines[line])
    const column = Math.min(bytes.length, Math.max(0, Number(location[2]) - 1))
    const width = /^\s*\|\s*(\^+)/m.exec(clean)?.[1].length || 1
    const start = bytes.subarray(0, column).toString().length
    const end = Math.max(start + 1, bytes.subarray(0, column + width).toString().length)
    return { message, line, start, end }
}

module.exports = { keywords, builtins, mask, analyze, semanticTokens, parseDiagnostic }
