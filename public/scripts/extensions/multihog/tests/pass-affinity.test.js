import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const narrativeSource = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
const runtimeSource = readFileSync(new URL('../src/app/runtime-state.js', import.meta.url), 'utf8');

describe('server-owned State Tracker navigation affinity', () => {
    it('has no browser pass owner, cancellation controller or swipe memo authority', () => {
        const sources = [indexSource, narrativeSource, panelSource, runtimeSource].join('\n');
        for (const symbol of ['runStateModelPass', 'stateController', 'canCommitPassForChat',
            'rpgMemoRollback', 'rpgMemoResult', 'applyStateTrackerRelationshipCommands']) {
            expect(sources).not.toContain(symbol);
        }
    });

    it('all manual update controls submit intent directly instead of using the runtime bridge', () => {
        expect(indexSource).toContain("runManualTracker({ mode: 'update' })");
        expect(narrativeSource).toContain("runManualTracker({ mode: isFullAudit ? 'audit' : 'update'");
        expect(panelSource).toContain("runManualTracker({ mode: isFullAudit ? 'audit' : 'update'");
        expect(panelSource).toContain('await stopTrackerTask()');
    });

    it('direct instructions have no client prompt composition, response merge or campaign commit', () => {
        const direct = readFileSync(new URL('../../../multihog/tracker-actions.js', import.meta.url), 'utf8');
        expect(direct).toContain("runManualTracker({ mode: 'direct'");
        expect(indexSource).not.toContain('sendDirectPrompt');
        for (const symbol of ['sendStateRequest', 'buildLorebookContext', 'mergeMemo', 'commitUiFields',
            'SillyTavern.getContext', 'currentMemo =']) expect(direct).not.toContain(symbol);
    });
});
