import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';

function listJsFiles(directory) {
    const files = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...listJsFiles(fullPath));
        else if (entry.name.endsWith('.js')) files.push(fullPath);
    }
    return files;
}

const SRC_ROOT = path.resolve('../src');

describe('relational lorebook architecture source guards', () => {
    const srcFiles = listJsFiles(SRC_ROOT).map(filePath => ({
        rel: path.relative(SRC_ROOT, filePath).replace(/\\/g, '/'),
        source: fs.readFileSync(filePath, 'utf8'),
    }));

    test('no server runtime module outside migration boundaries writes or regex-patches [MAP] blocks', () => {
        const allowed = new Set([
            'lorebooks/map-store.js',
            'lorebooks/repository.js',
            'multihog/lorebook-mutation-policy.js',
            'multihog/lorebook-agent-context.js',
        ]);
        const offenders = srcFiles
            .filter(({ rel, source }) => !allowed.has(rel) && /\[\/?MAP\]/.test(source))
            .map(({ rel }) => rel);
        expect(offenders).toEqual([]);
    });

    test('no server runtime module outside import/upgrade boundaries embeds or regex-patches [CORE] blocks', () => {
        const allowed = new Set([
            'lorebooks/entity-fields.js',
            'lorebooks/repository.js',
            'multihog/lorebook-mutation-policy.js',
            'multihog/npc-generation.js',
        ]);
        const offenders = srcFiles
            .filter(({ rel, source }) => !allowed.has(rel) && /\[\/?CORE\]/.test(source))
            .map(({ rel }) => rel);
        expect(offenders).toEqual([]);
    });

    test('server core updates only regex-patch the PC plain-text card, never lorebook entries', () => {
        const coreUpdates = srcFiles.find(({ rel }) => rel === 'multihog/lorebook-core-updates.js')?.source || '';
        const matches = coreUpdates.match(/patchLabeledSection\s*\(/g) || [];
        expect(matches).toHaveLength(1);
        expect(coreUpdates).toContain("op: 'setFields'");
    });

    test('deleted breadcrumb rewriting and CORE mirroring helpers are absent from extension runtime', () => {
        const hosting = fs.readFileSync(path.resolve('../public/scripts/extensions/multihog/map-hosting.js'), 'utf8');
        expect(hosting).not.toContain('reparentHostedLocationEntries');
        expect(hosting).not.toContain('rebaseHostedMapDocuments');
        expect(hosting).not.toContain('ensureHostCoreMirror');
    });

    test('LorebookRepository isolates scoped campaign books from worlds/*.json projections', () => {
        const repo = srcFiles.find(({ rel }) => rel === 'lorebooks/repository.js')?.source || '';
        expect(repo).toContain('NOT EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id)');
        expect(repo).toContain('#isBookScoped');
    });
});
