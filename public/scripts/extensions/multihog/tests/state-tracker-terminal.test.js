import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('State Tracker Agent Console wiring', () => {
    it('renders server-owned State Tracker job progress without browser model orchestration', () => {
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(index).toContain("import { broadcastStateTrackerStep } from './src/ui/panel/agent-terminal.js'");
        expect(index).toContain('onTrackerProgress: broadcastStateTrackerStep');
        expect(index).not.toContain('async function runStateModelPass');
        const sync = readFileSync(new URL('../src/features/generation/server-run-sync.js', import.meta.url), 'utf8');
        expect(sync).toContain('onTrackerProgress(type, content');
        expect(sync).toContain('generationId: run.id, jobId: job.id');
    });

    it('keeps State Tracker terminal side effects separate from Lorebook Agent Stop button', () => {
        const panelBuilder = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
        expect(panelBuilder).toContain('AGENT_PANEL_RUNNING_SOURCES.has(source)');
        expect(panelBuilder).toContain('MANIFEST_REFRESH_SOURCES.has(source)');
    });
});
