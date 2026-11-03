import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', 'tests']);

export const SCAN_ROOTS = [
    fileURLToPath(new URL('..', import.meta.url)),
    fileURLToPath(new URL('../../../multihog', import.meta.url)),
    fileURLToPath(new URL('../../../../../src/multihog', import.meta.url)),
];

export const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
export const RUNTIME_BRIDGE_FILE = 'public/scripts/extensions/multihog/src/app/runtime-bridge.js';
export const RUNTIME_STATE_FILE = 'public/scripts/extensions/multihog/src/app/runtime-state.js';

export function productionFiles(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) return [];
            return productionFiles(join(directory, entry.name));
        }
        return entry.name.endsWith('.js') ? [join(directory, entry.name)] : [];
    });
}

export function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function functionBodyStart(source, fnStart) {
    const paren = source.indexOf('(', fnStart);
    if (paren === -1 || paren > fnStart + 240) return source.indexOf('{', fnStart);
    let depth = 0;
    for (let i = paren; i < source.length; i += 1) {
        if (source[i] === '(') depth += 1;
        else if (source[i] === ')') {
            depth -= 1;
            if (depth === 0) return source.indexOf('{', i);
        }
    }
    return source.indexOf('{', fnStart);
}

function isStillOpen(source, fnStart, index) {
    const openBrace = functionBodyStart(source, fnStart);
    if (openBrace === -1 || openBrace > index) return true;
    let depth = 0;
    for (let i = openBrace; i < index; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return false;
        }
    }
    return depth > 0;
}

export function enclosingName(source, index) {
    const before = source.slice(0, index);
    const patterns = [
        /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
        /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*)?\(/g,
        /\$\(\s*['"`]#([A-Za-z0-9_-]+)['"`]\s*\)\.on\(\s*['"`]click['"`]/g,
    ];
    let best = { name: null, pos: -1 };
    for (const re of patterns) {
        for (const match of before.matchAll(re)) {
            if (match.index >= best.pos && isStillOpen(source, match.index, index)) {
                best = { name: match[1], pos: match.index };
            }
        }
    }
    return best.name || '(module)';
}

function collapse(text) {
    return String(text).replace(/\s+/g, ' ').trim();
}

function extractCall(source, start) {
    let depth = 0;
    for (let i = start; i < source.length; i += 1) {
        if (source[i] === '(') depth += 1;
        else if (source[i] === ')') {
            depth -= 1;
            if (depth === 0) return collapse(source.slice(start, i + 1));
        }
    }
    return collapse(source.slice(start, start + 160));
}

function skipWs(source, index) {
    while (index < source.length && /\s/.test(source[index])) index += 1;
    return index;
}

function skipIndexExpr(source, index) {
    index = skipWs(source, index);
    if (source[index] !== '[') return index;
    let depth = 0;
    for (; index < source.length; index += 1) {
        if (source[index] === '[') depth += 1;
        else if (source[index] === ']') {
            depth -= 1;
            if (depth === 0) return index + 1;
        }
    }
    return index;
}

function skipMember(source, index) {
    index = skipWs(source, index);
    while (source[index] === '?' && source[index + 1] === '.') {
        index = skipWs(source, index + 2);
        while (/[A-Za-z0-9_$]/.test(source[index])) index += 1;
        index = skipIndexExpr(source, index);
        index = skipWs(source, index);
    }
    while (source[index] === '.') {
        index = skipWs(source, index + 1);
        while (/[A-Za-z0-9_$]/.test(source[index])) index += 1;
        index = skipIndexExpr(source, index);
        index = skipWs(source, index);
    }
    if (source[index] === '?' && source[index + 1] === '(') return index;
    return skipIndexExpr(source, index);
}

export function accessRole(source, nameEnd) {
    if (/\s*\.(?:push|pop|splice|shift|unshift|sort|reverse|fill|copyWithin)\s*\(/.test(source.slice(nameEnd, nameEnd + 80))) {
        return 'writer';
    }
    let index = skipMember(source, nameEnd);
    index = skipWs(source, index);
    if (source.startsWith('?.', index)) {
        index = skipWs(source, index + 2);
        if (source[index] === '(') return 'reader';
    }
    if (source[index] === '(' || (source[index] === '?' && source[index + 1] === '(')) return 'reader';
    if (source[index] === '=' && source[index + 1] !== '=') return 'writer';
    if (/^[+\-*/%|&^]=/.test(source.slice(index, index + 2))) return 'writer';
    return 'reader';
}

function snippetForAccess(source, start, nameEnd) {
    const after = skipWs(source, nameEnd);
    if (source[after] === '(') return extractCall(source, start);
    let end = Math.min(source.length, start + 180);
    const semi = source.indexOf(';', nameEnd);
    const newline = source.indexOf('\n', nameEnd);
    if (semi !== -1) end = Math.min(end, semi + 1);
    if (newline !== -1) end = Math.min(end, newline);
    return collapse(source.slice(start, end));
}

function inRanges(index, ranges) {
    return ranges.some(([start, end]) => index >= start && index < end);
}

function parseSpecifiers(inner) {
    return inner.split(',').map(part => part.trim()).filter(Boolean).map(part => {
        const aliased = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        if (aliased) return { symbol: aliased[1], alias: aliased[2], specifier: collapse(part) };
        const name = part.match(/^([A-Za-z_$][\w$]*)$/);
        if (!name) return null;
        return { symbol: name[1], alias: name[1], specifier: name[1] };
    }).filter(Boolean);
}

function parseObjectKeys(source, openBrace) {
    const keys = [];
    let depth = 0;
    let token = '';
    let expectingKey = true;
    for (let i = openBrace; i < source.length; i += 1) {
        const ch = source[i];
        if (ch === '{') {
            depth += 1;
            if (depth > 1) expectingKey = false;
            continue;
        }
        if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
                const name = token.trim();
                if (expectingKey && /^[A-Za-z_$][\w$]*$/.test(name)) keys.push(name);
                return keys;
            }
            token = '';
            continue;
        }
        if (depth !== 1) continue;
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            i += 1;
            while (i < source.length && source[i] !== quote) {
                if (source[i] === '\\') i += 1;
                i += 1;
            }
            token = '';
            expectingKey = false;
            continue;
        }
        if (ch === '(' || ch === '[') {
            let inner = 1;
            const open = ch;
            const close = ch === '(' ? ')' : ']';
            i += 1;
            while (i < source.length && inner > 0) {
                if (source[i] === open) inner += 1;
                else if (source[i] === close) inner -= 1;
                i += 1;
            }
            i -= 1;
            token = '';
            expectingKey = false;
            continue;
        }
        if (ch === ':' || ch === '(') {
            const name = token.trim();
            if (expectingKey && /^[A-Za-z_$][\w$]*$/.test(name)) keys.push(name);
            token = '';
            expectingKey = false;
            continue;
        }
        if (ch === ',') {
            const name = token.trim();
            if (expectingKey && /^[A-Za-z_$][\w$]*$/.test(name)) keys.push(name);
            token = '';
            expectingKey = true;
            continue;
        }
        token += ch;
    }
    return keys;
}

function relativeSourceFile(file) {
    return relative(REPO_ROOT, file).replaceAll('\\', '/');
}

function allProductionSources() {
    const files = [];
    for (const root of SCAN_ROOTS) files.push(...productionFiles(root));
    return files
        .map(file => ({ file, sourceFile: relativeSourceFile(file), raw: readFileSync(file, 'utf8') }))
        .map(entry => ({ ...entry, source: stripComments(entry.raw) }));
}

function findIdentifierUses(source, name, skip) {
    const uses = [];
    const re = new RegExp(`\\b${name}\\b`, 'g');
    for (const match of source.matchAll(re)) {
        const index = match.index;
        if (skip(index)) continue;
        if (source[index - 1] === '.') continue;
        uses.push({ index, end: index + name.length });
    }
    return uses;
}

function skipFactory(ranges) {
    return index => inRanges(index, ranges);
}

export function declaredRuntimeStateFields(source = existsSync(new URL('../src/app/runtime-state.js', import.meta.url)) ? readFileSync(new URL('../src/app/runtime-state.js', import.meta.url), 'utf8') : '') {
    const stripped = stripComments(source);
    const start = stripped.indexOf('export const runtimeState = {');
    if (start === -1) return [];
    const open = stripped.indexOf('{', start);
    const keys = [];
    let depth = 0;
    for (let i = open; i < stripped.length; i += 1) {
        if (stripped[i] === '{') depth += 1;
        else if (stripped[i] === '}') {
            depth -= 1;
            if (depth === 0) break;
        }
        if (depth !== 1) continue;
        const lineStart = stripped.lastIndexOf('\n', i) + 1;
        if (i !== skipWs(stripped, lineStart)) continue;
        const match = stripped.slice(i).match(/^([A-Za-z_$][\w$]*)\s*:/);
        if (match) keys.push(match[1]);
    }
    return keys;
}

export function discoverRuntimeBridgeSites() {
    const sites = [];
    for (const { file, sourceFile, source } of allProductionSources()) {
        if (sourceFile === RUNTIME_BRIDGE_FILE) continue;
        const importRe = /import\s+\{([^}]+)\}\s+from\s+['"][^'"]*runtime-bridge\.js['"]/g;
        const importRanges = [];
        const aliases = new Map();
        for (const match of source.matchAll(importRe)) {
            importRanges.push([match.index, match.index + match[0].length]);
            for (const spec of parseSpecifiers(match[1])) {
                aliases.set(spec.alias, spec.symbol);
                sites.push({
                    kind: 'bridge-import',
                    sourceFile,
                    enclosingName: '(module)',
                    symbol: spec.symbol,
                    role: 'import',
                    sourceMatch: spec.specifier,
                    line: source.slice(0, match.index).split('\n').length,
                });
            }
        }
        if (!aliases.size && !source.includes('runtime-bridge.js')) continue;

        const bindingRanges = [...importRanges];
        for (const match of source.matchAll(/getRuntimeActions\s*\(/g)) {
            const callStart = match.index;
            if (inRanges(callStart, importRanges)) continue;
            const callText = extractCall(source, callStart);
            let boundSymbols;
            const afterCall = skipWs(source, callStart + callText.length);
            const before = source.slice(Math.max(0, callStart - 400), callStart);
            const assigned = before.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/);
            const closeBrace = before.lastIndexOf('}');
            const openBrace = closeBrace === -1 ? -1 : before.lastIndexOf('{', closeBrace);
            const inlineAssign = openBrace !== -1 && /\}\s*=\s*$/.test(before.slice(closeBrace));
            if (inlineAssign) {
                const inner = before.slice(openBrace + 1, closeBrace);
                boundSymbols = parseSpecifiers(inner).map(spec => spec.symbol);
                bindingRanges.push([callStart - (before.length - openBrace), callStart]);
                for (const spec of parseSpecifiers(inner)) aliases.set(spec.alias, spec.symbol);
            } else if (assigned) {
                const proxyName = assigned[1];
                const rest = source.slice(afterCall);
                const later = rest.match(new RegExp(`(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*${proxyName}\\b`));
                if (later) {
                    boundSymbols = parseSpecifiers(later[1]).map(spec => spec.symbol);
                    const abs = afterCall + later.index;
                    bindingRanges.push([abs, abs + later[0].length]);
                    for (const spec of parseSpecifiers(later[1])) aliases.set(spec.alias, spec.symbol);
                }
            }
            const member = source.slice(afterCall).match(/^\.([A-Za-z_$][\w$]*)/);
            sites.push({
                kind: 'bridge-call',
                sourceFile,
                enclosingName: enclosingName(source, callStart),
                symbol: 'getRuntimeActions',
                role: 'reader',
                sourceMatch: member ? collapse(`${callText}.${member[1]}`) : callText,
                boundSymbols,
                line: source.slice(0, callStart).split('\n').length,
            });
            if (member) {
                const memberStart = afterCall + 1;
                sites.push({
                    kind: 'bridge-call',
                    sourceFile,
                    enclosingName: enclosingName(source, memberStart),
                    symbol: member[1],
                    role: accessRole(source, memberStart + member[1].length),
                    sourceMatch: snippetForAccess(source, callStart, memberStart + member[1].length),
                    line: source.slice(0, memberStart).split('\n').length,
                });
            }
        }

        const skip = skipFactory(bindingRanges);
        for (const [alias, symbol] of aliases) {
            if (symbol === 'getRuntimeActions') continue;
            for (const use of findIdentifierUses(source, alias, skip)) {
                if (symbol === 'configureRuntimeActions' && source[skipWs(source, use.end)] === '(') {
                    const call = extractCall(source, use.index);
                    let boundSymbols;
                    const openBrace = skipWs(source, skipWs(source, use.end) + 1);
                    if (source[openBrace] === '{') boundSymbols = parseObjectKeys(source, openBrace);
                    sites.push({
                        kind: 'bridge-call',
                        sourceFile,
                        enclosingName: enclosingName(source, use.index),
                        symbol,
                        role: 'writer',
                        sourceMatch: call.length > 220 ? `${call.slice(0, 220)}…` : call,
                        boundSymbols,
                        line: source.slice(0, use.index).split('\n').length,
                    });
                    continue;
                }
                sites.push({
                    kind: 'bridge-call',
                    sourceFile,
                    enclosingName: enclosingName(source, use.index),
                    symbol,
                    role: accessRole(source, use.end),
                    sourceMatch: snippetForAccess(source, use.index, use.end),
                    line: source.slice(0, use.index).split('\n').length,
                });
            }
        }
        void file;
    }
    return sortSites(sites);
}

export function discoverRuntimeStateSites() {
    const sites = [];
    const declared = declaredRuntimeStateFields();
    const declarationSource = declared.length ? stripComments(readFileSync(new URL('../src/app/runtime-state.js', import.meta.url), 'utf8')) : '';
    for (const field of declared) {
        const match = declarationSource.match(new RegExp(`\\b${field}\\s*:`));
        const index = match ? declarationSource.search(new RegExp(`\\n\\s*${field}\\s*:`)) : -1;
        sites.push({
            kind: 'runtime-state',
            sourceFile: RUNTIME_STATE_FILE,
            enclosingName: '(declaration)',
            symbol: field,
            role: 'writer',
            sourceMatch: `${field}:`,
            line: index === -1 ? 7 : declarationSource.slice(0, index + 1).split('\n').length,
        });
    }

    for (const { sourceFile, source } of allProductionSources()) {
        if (sourceFile === RUNTIME_STATE_FILE) continue;
        const re = /runtimeState\.([A-Za-z_$][\w$]*)/g;
        for (const match of source.matchAll(re)) {
            const field = match[1];
            const index = match.index + 'runtimeState.'.length;
            const end = index + field.length;
            sites.push({
                kind: 'runtime-state',
                sourceFile,
                enclosingName: enclosingName(source, match.index),
                symbol: field,
                role: accessRole(source, end),
                sourceMatch: snippetForAccess(source, match.index, end),
                line: source.slice(0, match.index).split('\n').length,
            });
        }
    }
    return sortSites(sites);
}

function sortSites(sites) {
    return sites.sort((a, b) =>
        a.sourceFile.localeCompare(b.sourceFile)
        || a.line - b.line
        || a.symbol.localeCompare(b.symbol)
        || a.role.localeCompare(b.role)
        || a.sourceMatch.localeCompare(b.sourceMatch));
}

export function withOccurrenceIndex(sites) {
    const counts = new Map();
    return sites.map(site => {
        const key = [
            site.kind,
            site.sourceFile,
            site.enclosingName,
            site.symbol,
            site.role,
        ].join('\0');
        const occurrenceIndex = counts.get(key) || 0;
        counts.set(key, occurrenceIndex + 1);
        return { ...site, occurrenceIndex };
    });
}

export function siteKey(site) {
    return [
        site.kind,
        site.sourceFile,
        site.enclosingName,
        site.symbol,
        site.role,
        site.sourceMatch,
        Array.isArray(site.boundSymbols) ? site.boundSymbols.join(',') : '',
        String(site.occurrenceIndex ?? 0),
    ].join('\0');
}
