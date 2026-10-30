import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';

let root, app, state;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-configuration-'));
    app = new AppStateRepository(root); state = new MultihogRepository(root);
});
afterEach(() => { state.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
const read = () => state.getComponent('global', 'current', 'global-config');
const request = values => ({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: read().revision,
    mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });

test('bounded cleanup and lookback values commit atomically and retry idempotently', () => {
    const input = request({ routerCleanupTokenThreshold: 50, routerCleanupEvery: 0, routerCleanupUseThreshold: false, directPromptContext: 0 });
    const result = state.commitComponent(input);
    expect(result.value).toMatchObject({ routerCleanupTokenThreshold: 50, routerCleanupEvery: 0, routerCleanupUseThreshold: false, directPromptContext: 0 });
    expect(state.commitComponent(input)).toMatchObject({ idempotent: true, revision: result.revision });
});
test('invalid direct API values reject the entire operation without changing revision or unrelated fields', () => {
    for (const invalid of [{ routerCleanupTokenThreshold: 49 }, { routerCleanupTokenThreshold: 5001 }, { routerCleanupTokenThreshold: 300.5 },
        { routerCleanupEvery: -1 }, { routerCleanupEvery: 101 }, { routerCleanupUseThreshold: 'false' }, { directPromptContext: -1 },
        { directPromptContext: Number.MAX_SAFE_INTEGER + 1 }, { directPromptContext: '5' }]) {
        const before = read();
        expect(() => state.commitComponent(request({ debugMode: true, ...invalid }))).toThrow(expect.objectContaining({ code: 'INVALID_PANEL_CONFIGURATION' }));
        expect(read()).toEqual(before);
    }
});
