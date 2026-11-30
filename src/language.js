const primitives = ['int', 'long', 'float', 'double', 'bool', 'string']
const keywords = ['import', 'export', 'from', 'as', 'class', 'fn', 'this', 'if', 'else', 'while', 'for', 'in', 'step',
    'break', 'continue', 'next', 'return', 'new', 'true', 'false', ...primitives]
const builtins = {
    print: 'print(values...) — print scalar values and a newline',
    input: 'input(): string — read a line',
    toInt: 'toInt(text: string): int — unchecked integer conversion',
    toBool: 'toBool(value: any): bool — convert a scalar value',
    randomNum: 'randomNum(min: int, max: int): int — inclusive random integer'
}

const word = token => token?.kind === 'word' && !keywords.includes(token.value)
const typeWord = token => word(token) || primitives.includes(token?.value)
const lastBefore = (items, offset) => {
    let low = 0
    let high = items.length
    while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (items[mid].start <= offset) low = mid + 1
        else high = mid
    }
    return low - 1
}

const readString = raw => {
    const quote = raw[0]
    return raw.slice(1).replace(/\\(\\|n|t|'|")|(['"])$/g, (match, escape, end) => {
        if (end) return end === quote ? '' : end
        return escape === 'n' ? '\n' : escape === 't' ? '\t' : escape === quote || escape === '\\' ? escape : match
    })
}

// Comments keep their ranges for editor contexts but never participate in a declaration
const tokenize = text => {
    const tokens = []
    const hidden = []
    const pattern = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[A-Za-z_]\w*|\d+(?:\.(?!\.)\d*)?[lLfFdD]?|\.\.|[^\s]/g
    for (const match of text.matchAll(pattern)) {
        const value = match[0]
        const start = match.index
        const kind = value.startsWith('//') || value.startsWith('/*') ? 'comment'
            : /^["']/.test(value) ? 'string' : /^[A-Za-z_]/.test(value) ? 'word' : 'other'
        const token = {kind, value, start, end: start + value.length}
        if (kind === 'string') {
            token.closed = value.length > 1 && value.endsWith(value[0]) &&
                (value.slice(0, -1).match(/\\*$/)[0].length % 2 === 0)
        }
        if (kind === 'comment' || kind === 'string') hidden.push(token)
        if (kind !== 'comment') tokens.push(token)
    }
    return {tokens, hidden}
}

const analyze = (text, file = '') => {
    const {tokens, hidden} = tokenize(text)
    const root = {start: 0, end: text.length, names: new Map()}
    const scopes = [root]
    const brackets = []
    const pairs = {'(': ')', '[': ']', '{': '}'}
    let current = root
    for (const [i, token] of tokens.entries()) {
        token.scope = current
        if (Object.hasOwn(pairs, token.value)) {
            brackets.push(i)
            if (token.value === '{') {
                current = {start: token.start, end: text.length, parent: current, names: new Map()}
                scopes.push(current)
                token.body = current
            }
        } else if (brackets.length && pairs[tokens[brackets.at(-1)].value] === token.value) {
            token.pair = brackets.pop()
            tokens[token.pair].pair = i
            if (token.value === '}') {
                current.end = token.start
                current = current.parent
            }
        }
    }
    const scopeAt = offset => {
        let scope = scopes[lastBefore(scopes, offset)]
        while (scope?.end < offset) scope = scope.parent
        return scope || root
    }
    const symbols = []
    const declarations = new Map()
    const typeNames = new Set()
    const imports = []
    const importedNames = new Map()
    const importTokens = new Map()
    const exports = new Map()
    const model = {text, file, tokens, symbols, imports, exports}
    const add = (token, kind, type, scope, detail, body) => {
        const symbol = {name: token.value, offset: token.start, kind, type, detail, scope, body, model}
        symbols.push(symbol)
        scope.names.set(symbol.name, symbol)
        declarations.set(token.start, symbol)
        if (body) body.owner = symbol
        return symbol
    }
    const at = i => tokens[i]?.value
    const typeAt = i => {
        if (!typeWord(tokens[i])) return
        const array = at(i + 1) === '[' && at(i + 2) === ']'
        return {name: at(i) + (array ? '[]' : ''), next: i + (array ? 3 : 1)}
    }
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i]
        if (t.value === 'import' && t.scope === root && at(i + 1) === '{') {
            const open = tokens[++i]
            const statement = {start: t.start, open, close: tokens[open.pair], bindings: []}
            imports.push(statement)
            let j = i + 1
            while (word(tokens[j])) {
                const original = tokens[j++]
                let local = original
                if (at(j) === 'as') {
                    if (!word(tokens[++j])) break
                    local = tokens[j++]
                }
                const binding = {name: original.value, alias: local.value, original, local, statement}
                statement.bindings.push(binding)
                importedNames.set(binding.alias, binding)
                importTokens.set(original.start, binding)
                importTokens.set(local.start, binding)
                if (at(j) !== ',') break
                j++
            }
            if (statement.close) {
                i = open.pair
                if (at(i + 1) === 'from') {
                    statement.from = tokens[++i]
                    if (tokens[i + 1]?.kind === 'string') {
                        statement.path = tokens[++i]
                        statement.specifier = readString(statement.path.value)
                    }
                }
            }
            continue
        }
        const name = tokens[i + 1]
        if (t.value === 'class' && word(name) && at(i + 2) === '{') {
            const cls = add(name, 'class', name.value, t.scope, `class ${name.value}`, tokens[i + 2].body)
            if (t.scope === root && at(i - 1) === 'export') exports.set(cls.name, cls)
        } else if (t.value === 'fn' && word(name) && at(i + 2) === '(') {
            const end = tokens[i + 2].pair
            if (end === undefined) continue
            const result = at(end + 1) === ':' ? typeAt(end + 2) : undefined
            if (result) typeNames.add(tokens[end + 2].start)
            const body = tokens[result?.next ?? end + 1]?.body
            const detail = text.slice(t.start, result ? tokens[result.next - 1].end : tokens[end].end)
            const fn = add(name, 'function', result?.name || 'void', t.scope, detail, body)
            if (t.scope === root && at(i - 1) === 'export') exports.set(fn.name, fn)
            fn.params = []
            for (let j = i + 3; j < end; j++) {
                const param = tokens[j]
                const type = at(j + 1) === ':' && typeAt(j + 2)
                if (!word(param) || !type) continue
                typeNames.add(tokens[j + 2].start)
                const label = `${param.value}: ${type.name}`
                fn.params.push(label)
                if (body) add(param, 'parameter', type.name, body, label)
                j = type.next - 1
            }
            i = result ? result.next - 1 : end
        } else {
            const type = typeAt(i)
            if (!type || !word(tokens[type.next])) continue
            const field = t.scope.owner?.kind === 'class'
            if (!field && at(type.next + 1) !== '=') continue
            typeNames.add(t.start)
            const identifier = tokens[type.next]
            add(identifier, field ? 'field' : 'variable', type.name, t.scope, `${type.name} ${identifier.value}`)
            i = type.next
        }
    }

    const bindingSymbol = (binding, links) => {
        const target = links?.get(binding?.statement)?.exports.get(binding.name)
        return target && {...target, name: binding.alias, original: target.name, binding}
    }
    const inScope = (symbol, scope, offset) => symbol.kind !== 'variable' || symbol.offset <= offset ||
        (symbol.scope === root && scope.functionBody)
    for (const scope of scopes) scope.functionBody = scope.owner?.kind === 'function' || scope.parent?.functionBody
    const lookup = (name, offset, links) => {
        const here = scopeAt(offset)
        for (let scope = here; scope; scope = scope.parent) {
            const symbol = scope.names.get(name)
            if (symbol && inScope(symbol, here, offset)) return symbol
        }
        return bindingSymbol(importedNames.get(name), links)
    }
    const visible = (offset, links) => {
        const names = new Map()
        const here = scopeAt(offset)
        for (let scope = here; scope; scope = scope.parent)
            for (const symbol of scope.names.values())
                if (inScope(symbol, here, offset) && !names.has(symbol.name)) names.set(symbol.name, symbol)
        for (const [name, binding] of importedNames) {
            const symbol = bindingSymbol(binding, links)
            if (symbol && !names.has(name)) names.set(name, symbol)
        }
        return [...names.values()]
    }
    const classNamed = (name, links) => {
        const symbol = root.names.get(name) || bindingSymbol(importedNames.get(name), links)
        if (symbol?.kind === 'class') return symbol
    }
    const arrayLength = {name: 'length', kind: 'field', type: 'int', detail: 'length: int (read-only)'}
    const membersOf = (symbol, links) => {
        if (symbol?.type.endsWith('[]')) return [arrayLength]
        const cls = symbol?.model?.classNamed(symbol.type, links)
        return cls?.body ? [...cls.body.names.values()] : []
    }
    const expressionAt = (i, links) => {
        const t = tokens[i]
        if (!t) return
        if (t.value === 'this') {
            for (let scope = t.scope; scope; scope = scope.parent)
                if (scope.owner?.kind === 'class') return scope.owner
        }
        if (t.pair !== undefined && t.value === ')') {
            if (word(tokens[t.pair - 1])) return expressionAt(t.pair - 1, links)
            if (i > t.pair + 1) return expressionAt(i - 1, links)
        }
        if (t.pair !== undefined && t.value === '}') return classNamed(at(t.pair - 1), links)
        if (t.pair !== undefined && t.value === ']') {
            const array = expressionAt(t.pair - 1, links)
            if (array?.type.endsWith('[]')) return {...array, type: array.type.slice(0, -2)}
        }
        if (!word(t)) return
        if (at(i - 1) === '.') return membersOf(expressionAt(i - 2, links), links).find(s => s.name === t.value)
        return lookup(t.value, t.start, links)
    }
    const symbolAt = (i, links) => {
        const t = tokens[i]
        if (!t) return
        if (importTokens.has(t.start)) return bindingSymbol(importTokens.get(t.start), links)
        if (typeNames.has(t.start)) return classNamed(t.value, links)
        return declarations.get(t.start) || expressionAt(i, links)
    }
    const indexAt = offset => lastBefore(tokens, offset)
    const memberItems = (offset, links) => {
        let i = indexAt(offset - 1)
        if (tokens[i]?.kind === 'word' && tokens[i].end >= offset) i--
        if (at(i) === '.') return membersOf(expressionAt(i - 1, links), links)
    }
    const hiddenAt = offset => {
        const t = hidden[lastBefore(hidden, offset - 1)]
        return t && (offset < t.end || (offset === t.end && (t.kind === 'string' ? !t.closed :
            t.value.startsWith('//') || !t.value.endsWith('*/'))))
    }
    const importAt = offset => imports.find(s => s.open.end <= offset &&
        offset <= (s.close?.start ?? text.length))
    const pathAt = offset => imports.find(s => s.path && s.path.start < offset &&
        offset <= s.path.end - (s.path.closed ? 1 : 0))
    return Object.assign(model, {root, declarations, importedNames, lookup, visible, indexAt, symbolAt, classNamed,
        memberItems, hiddenAt, importAt, pathAt})
}

const semanticTokens = (input, links) => {
    const model = typeof input === 'string' ? analyze(input) : input
    const kinds = {field: 'property', variable: 'variable', parameter: 'parameter', class: 'class', function: 'function'}
    const result = []
    for (const [i, t] of model.tokens.entries()) {
        if (!word(t)) continue
        const symbol = model.symbolAt(i, links)
        const modifiers = model.declarations.has(t.start) || symbol?.binding?.local === t ? ['declaration'] : []
        let type = kinds[symbol?.kind]
        if (symbol?.kind === 'function' && symbol.scope.owner?.kind === 'class') type = 'method'
        else if (!type && model.tokens[i - 1]?.value === '.') type = model.tokens[i + 1]?.value === '(' ? 'method' : 'property'
        else if (!type && model.tokens[i + 1]?.value === ':') type = 'property'
        else if (!type && Object.hasOwn(builtins, t.value) && model.tokens[i + 1]?.value === '(') {
            type = 'function'
            modifiers.push('defaultLibrary')
        }
        if (type) result.push({offset: t.start, length: t.value.length, type, modifiers})
    }
    return result
}

const callAt = (model, offset, links) => {
    const {tokens} = model
    let parameter = 0
    for (let i = model.indexAt(offset - 1); i >= 0; i--) {
        const t = tokens[i]
        if ([')', ']', '}'].includes(t.value) && t.pair !== undefined) i = t.pair
        else if (t.value === ',') parameter++
        else if (t.value === '(') {
            const fn = model.symbolAt(i - 1, links)
            if (fn?.kind === 'function' && tokens[i - 2]?.value !== 'fn') return {fn, parameter}
            return
        } else if (t.value === '[' || t.value === '{') return
    }
}

module.exports = {keywords, builtins, analyze, semanticTokens, callAt, readString}
