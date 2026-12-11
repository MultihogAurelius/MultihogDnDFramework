import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'vite';
import { expect, it } from 'vitest';

const publicRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const helper = resolve(publicRoot, 'scripts/multihog/uuid.js');
const installedExtensions = resolve(publicRoot, 'scripts/extensions/third-party');

function* sourceFiles(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory() && path !== installedExtensions && !['tests', '__tests__', 'node_modules'].includes(entry.name)) {
            yield* sourceFiles(path);
        } else if (entry.isFile() && /\.[cm]?js$/.test(entry.name) && !/\.(test|spec)\.[cm]?js$/.test(entry.name) && path !== helper) {
            yield path;
        }
    }
}

function* rawUuidCalls(node) {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
        const { computed, property } = node.callee;
        if ((computed ? property.value : property.name) === 'randomUUID') yield property.start;
    }
    for (const child of Object.values(node).flat()) {
        if (child?.type) yield* rawUuidCalls(child);
    }
}

it('detects native UUID calls through direct, optional, and computed access', () => {
    const source = [
        'window.crypto.randomUUID();',
        'globalThis.crypto?.randomUUID?.();',
        "crypto['randomUUID']();",
        '// crypto.randomUUID();',
        'generateUuid();',
    ].join('\n');
    expect([...rawUuidCalls(parseAst(source))]).toEqual([
        source.indexOf('randomUUID'),
        source.indexOf('randomUUID', source.indexOf('\n')),
        source.indexOf("'randomUUID'"),
    ]);
});

it('keeps direct randomUUID calls in the shared helper', () => {
    const files = [...sourceFiles(publicRoot)];
    expect(files).toContain(resolve(publicRoot, 'script.js'));
    const violations = files.flatMap(path => {
        const source = readFileSync(path, 'utf8');
        if (!source.includes('randomUUID')) return [];
        return [...rawUuidCalls(parseAst(source))].map(offset =>
            `${relative(publicRoot, path)}:${source.slice(0, offset).split('\n').length}`);
    });
    expect(violations, 'Use generateUuid() for browser UUIDs').toEqual([]);
});
