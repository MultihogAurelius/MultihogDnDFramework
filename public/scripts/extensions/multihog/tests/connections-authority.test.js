import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { credentialConfigPaths, stripRetiredConnections } from '../../../multihog/configuration-policy.js';
import { productionFiles, SCAN_ROOTS } from './runtime-coupling-scan.js';

describe('saved server connections and credential boundary', () => {
    it('has no first-party browser provider requests or Connection Manager authority', () => {
        const paths = [
            ...SCAN_ROOTS.slice(0, 2).flatMap(productionFiles),
            new URL('../../../generation-client.js', import.meta.url),
        ];
        for (const path of paths) {
            const source = readFileSync(path, 'utf8');
            expect(source, String(path)).not.toMatch(/fetchOllamaModels|fetchOpenAIModels|testOpenAIConnection|sendViaOpenAI|connectionManager\.profiles|CONNECT_API_MAP/);
        }
    });

    it('retired direct-provider settings cannot appear in defaults, setup bundles or connection forms', () => {
        for (const path of ['../src/state/defaults.js', '../src/state/connection-setups.js', '../settings.html']) {
            const source = readFileSync(new URL(path, import.meta.url), 'utf8');
            expect(source).not.toMatch(/OpenaiKey|openaiKey|ollamaUrl|OllamaUrl|value="ollama"|value="openai"/);
        }
    });

    it('drops obsolete key copies recursively without changing prompts and custom module values', () => {
        expect(stripRetiredConnections({ openaiKey: 'discard', currentMemo: 'Literal openaiKey words',
            gameCartridges: [{ payload: { mapArchitectOpenaiKey: 'discard', customModules: { 'Secret Bob': 'Keep' } } }] }))
            .toEqual({ currentMemo: 'Literal openaiKey words', gameCartridges: [{ payload: { customModules: { 'Secret Bob': 'Keep' } } }] });
    });

    it('detects credential fields and authenticated URLs without treating arbitrary entity names as credentials', () => {
        expect(credentialConfigPaths({ routing: { headers: { 'x-api-key': 'secret' } },
            endpoint: 'https://user:password@example.invalid', customModules: { 'Secret Bob': 'Keep' } }))
            .toEqual(['routing.headers.x-api-key', 'endpoint']);
        expect(credentialConfigPaths({ endpoint: 'https://example.invalid?token=secret' })).toEqual(['endpoint']);
        expect(credentialConfigPaths({ model: 'test', customModules: { 'Secret Bob': { label: 'Secret Key Society' } } })).toEqual([]);
    });
});
