import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REQUIRED_FIELDS = [
    'id',
    'feature',
    'sourceFile',
    'enclosingName',
    'callee',
    'sourceMatch',
    'promptType',
    'streaming',
    'structuredOutput',
    'cancellation',
    'connectionSettings',
    'scope',
];

const ALLOWED_CALLEES = new Set(['sendStateRequest', 'sendAgentTurn']);
const ALLOWED_STREAMING = new Set(['required', 'off', 'n/a']);
const ALLOWED_STRUCTURED = new Set(['none', 'prompt-json', 'json-schema', 'n/a']);
const ALLOWED_SCOPES = new Set(['campaign', 'global']);

const SCAN_ROOTS = [
    fileURLToPath(new URL('..', import.meta.url)),
    fileURLToPath(new URL('../../../multihog', import.meta.url)),
    fileURLToPath(new URL('../../../../../src/multihog', import.meta.url)),
];

const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
const SKIP_DIRS = new Set(['node_modules', 'tests']);

const CALL_SPECS = [
    { callee: 'sendStateRequest', re: /\bsendStateRequest\s*\(/g },
    { callee: 'sendAgentTurn', re: /\bsendAgentTurn\s*\(/g },
];

function productionFiles(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) return [];
            return productionFiles(join(directory, entry.name));
        }
        return entry.name.endsWith('.js') ? [join(directory, entry.name)] : [];
    });
}

function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function enclosingName(source, index) {
    const before = source.slice(0, index);
    const patterns = [
        /(?:export\s+)?async\s+function\s+([A-Za-z_$][\w$]*)/g,
        /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*async\s*(?:function)?\s*\(/g,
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
    return best.name || '(anonymous)';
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

function extractCall(source, start) {
    let depth = 0;
    for (let i = start; i < source.length; i += 1) {
        if (source[i] === '(') depth += 1;
        else if (source[i] === ')') {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1).replace(/\s+/g, ' ').trim();
        }
    }
    return source.slice(start, start + 160).replace(/\s+/g, ' ').trim();
}

function isFunctionDefinition(source, index) {
    return /\bfunction\s+$/.test(source.slice(Math.max(0, index - 40), index));
}

function isImportSpecifier(source, index) {
    return /import\s*\{[^}]*$/.test(source.slice(Math.max(0, index - 240), index));
}

export function discoverLlmCallerSites() {
    const sites = [];
    for (const root of SCAN_ROOTS) {
        for (const file of productionFiles(root)) {
            const raw = readFileSync(file, 'utf8');
            const source = stripComments(raw);
            const sourceFile = relative(REPO_ROOT, file).replaceAll('\\', '/');
            const seen = new Set();
            for (const spec of CALL_SPECS) {
                spec.re.lastIndex = 0;
                for (const match of source.matchAll(spec.re)) {
                    const index = match.index;
                    if (isFunctionDefinition(source, index) || isImportSpecifier(source, index)) continue;
                    const key = `${spec.callee}:${index}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const snippet = spec.callee === 'sendStateRequest' || spec.callee === 'sendAgentTurn'
                        ? extractCall(source, index)
                        : match[0].replace(/\s+/g, ' ').trim();
                    sites.push({
                        sourceFile,
                        enclosingName: enclosingName(source, index),
                        callee: spec.callee,
                        sourceMatch: snippet,
                        line: source.slice(0, index).split('\n').length,
                    });
                }
            }
        }
    }
    return sites.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.line - b.line);
}

function siteKey(site) {
    return [site.sourceFile, site.enclosingName, site.callee, site.sourceMatch].join('\0');
}

describe('LLM caller matrix', () => {
    const inventory = JSON.parse(readFileSync(new URL('./llm-caller-matrix.json', import.meta.url), 'utf8'));

    it('classifies every production sendStateRequest and sendAgentTurn use', () => {
        expect(Array.isArray(inventory.callers)).toBe(true);
        expect(new Set(inventory.callers.map(caller => caller.id)).size).toBe(inventory.callers.length);

        for (const caller of inventory.callers) {
            for (const field of REQUIRED_FIELDS) {
                expect(caller[field], `${caller.id || '(missing id)'} missing ${field}`).toBeTruthy();
            }
            expect(ALLOWED_CALLEES.has(caller.callee), `${caller.id} callee`).toBe(true);
            expect(ALLOWED_STREAMING.has(caller.streaming), `${caller.id} streaming`).toBe(true);
            expect(ALLOWED_STRUCTURED.has(caller.structuredOutput), `${caller.id} structuredOutput`).toBe(true);
            expect(ALLOWED_SCOPES.has(caller.scope), `${caller.id} scope`).toBe(true);
            expect(Number.isInteger(caller.occurrenceIndex ?? 0), `${caller.id} occurrenceIndex`).toBe(true);
        }

        const sites = discoverLlmCallerSites();
        const groupedSites = new Map();
        for (const site of sites) {
            const key = siteKey(site);
            if (!groupedSites.has(key)) groupedSites.set(key, []);
            groupedSites.get(key).push(site);
        }
        for (const group of groupedSites.values()) group.sort((a, b) => a.line - b.line);

        const groupedInventory = new Map();
        for (const caller of inventory.callers) {
            const key = siteKey(caller);
            if (!groupedInventory.has(key)) groupedInventory.set(key, []);
            groupedInventory.get(key).push(caller);
        }
        for (const group of groupedInventory.values()) {
            group.sort((a, b) => (a.occurrenceIndex ?? 0) - (b.occurrenceIndex ?? 0));
        }

        const unclassified = [];
        for (const [key, group] of groupedSites) {
            const listed = groupedInventory.get(key) || [];
            if (listed.length !== group.length) {
                unclassified.push(...group.slice(listed.length).map(site => ({
                    reason: listed.length ? 'occurrence-count-mismatch' : 'unclassified',
                    ...site,
                })));
            }
        }

        const stale = [];
        for (const [key, group] of groupedInventory) {
            const found = groupedSites.get(key) || [];
            if (found.length !== group.length) {
                stale.push(...group.slice(found.length).map(caller => ({
                    reason: found.length ? 'occurrence-count-mismatch' : 'stale',
                    ...caller,
                })));
            }
        }

        expect(unclassified, `unclassified callers:\n${JSON.stringify(unclassified, null, 2)}`).toEqual([]);
        expect(stale, `stale inventory entries:\n${JSON.stringify(stale, null, 2)}`).toEqual([]);
        expect(sites.length).toBe(inventory.callers.length);

        for (const caller of inventory.callers) {
            if (caller.callee !== 'sendStateRequest' && caller.callee !== 'sendAgentTurn') continue;
            expect(caller.sourceMatch, `${caller.id} callerId`).toContain(`callerId: '${caller.id}'`);
            expect(caller.sourceMatch, `${caller.id} scope`).toContain(`scope: '${caller.scope}'`);
        }
    });

    it('has no Multihog production path that references generateRaw or generateRawData', () => {
        const forbidden = [];
        for (const root of SCAN_ROOTS) {
            for (const file of productionFiles(root)) {
                const source = stripComments(readFileSync(file, 'utf8'));
                if (/\bgenerateRaw(?:Data)?\b/.test(source)) {
                    forbidden.push(relative(REPO_ROOT, file).replaceAll('\\', '/'));
                }
            }
        }
        expect(forbidden).toEqual([]);
    });

    it('does not mutate live connection profiles or presets through slash commands', () => {
        const forbidden = [];
        for (const root of SCAN_ROOTS) {
            for (const file of productionFiles(root)) {
                const source = stripComments(readFileSync(file, 'utf8'));
                if (/executeSlashCommandsWithOptions\(\s*(['"`])\/(?:profile|preset)(?:\s|["'`])/g.test(source)) {
                    forbidden.push(relative(REPO_ROOT, file).replaceAll('\\', '/'));
                }
            }
        }
        expect(forbidden).toEqual([]);
    });
});
