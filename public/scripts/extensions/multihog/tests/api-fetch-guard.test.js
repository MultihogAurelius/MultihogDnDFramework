import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'vite';
import { expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../../../', import.meta.url));
const transport = resolve(scripts, 'multihog/api-fetch.js');

function* sourceFiles(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory() && !['tests', '__tests__', 'node_modules'].includes(entry.name)) {
            yield* sourceFiles(path);
        } else if (entry.isFile() && /\.m?js$/.test(entry.name) && !/\.(test|spec)\.m?js$/.test(entry.name) && path !== transport) {
            yield path;
        }
    }
}

function* walk(node, parent) {
    yield { node, parent };
    for (const child of Object.values(node).flat()) {
        if (child?.type) yield* walk(child, node);
    }
}

function externalUrl(node) {
    const url = node?.type === 'Literal' ? node.value : node?.quasis?.[0]?.value.cooked;
    return typeof url === 'string' && /^https?:\/\/[^/]+\//i.test(url);
}

function rawFetchReferences(source) {
    const violations = [];
    for (const { node, parent } of walk(parseAst(source))) {
        const fetchIdentifier = node.type === 'Identifier' && node.name === 'fetch'
            && parent?.property !== node && parent?.key !== node;
        const globalFetch = node.type === 'MemberExpression'
            && ['globalThis', 'window', 'self'].includes(node.object.name)
            && (node.computed ? node.property.value : node.property.name) === 'fetch';
        if (!fetchIdentifier && !globalFetch) continue;
        if (parent?.type === 'CallExpression' && parent.callee === node && externalUrl(parent.arguments[0])) continue;
        violations.push(source.slice(0, node.start).split('\n').length);
    }
    return violations;
}

it('guards local fetch calls, including template URLs and aliases', () => {
    expect(rawFetchReferences([
        'fetch(\'/api/example\');',
        'window.fetch(`/api/items/${id}`);',
        'globalThis[\'fetch\'](endpoint);',
        'const request = fetch; request(\'../api/example\');',
        'fetch(\'https://example.com/api/public\');',
        '// fetch(\'/api/example\');',
        'multihogFetch(\'/api/example\');',
    ].join('\n'))).toEqual([1, 2, 3, 4]);
});

it('routes Multihog local requests through api-fetch.js', () => {
    const files = [...sourceFiles(resolve(scripts, 'multihog')), ...sourceFiles(resolve(scripts, 'extensions/multihog'))];
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap(path => rawFetchReferences(readFileSync(path, 'utf8'))
        .map(line => `${relative(scripts, path)}:${line}`));
    expect(violations, 'Use multihogFetch for local and dynamically sourced URLs').toEqual([]);
});
