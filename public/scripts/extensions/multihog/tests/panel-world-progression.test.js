import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ Popup: vi.fn() }));
import { readFileSync } from 'node:fs';
vi.mock('../../../multihog/native-schedule-controls.js', () => ({ refreshNativeScheduleControls: vi.fn() }));
vi.mock('../../../multihog/world-panel-state.js', () => ({
    readWorldPanelState: () => ({ available: true, worldProgressionEnabled: true, worldProgressionIntervalHours: 24,
        worldProgressionLastFiredPeriodLabel: '', currentMemo: '' }),
    createWorldPanelEditor: vi.fn(),
}));
import { wireAgentWorldProgression } from '../src/ui/panel/panel-world-progression.js';

describe('World Progression panel controls', () => {
    it('queues captured durable tasks instead of loading a browser-owned report loop', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-world-progression.js', import.meta.url), 'utf8');

        expect(source.match(/const task = captureWorldTask\(\)/g)).toHaveLength(2);
        expect(source).not.toContain('runWorldProgressionPass');
        expect(source).not.toContain('savedLast');
        expect(source).not.toContain('getSettings');
        expect(source).not.toContain('saveSettingsFields');
        expect(source).toContain('if (!result.success) return;');
        expect(source).toContain('if (!choice || !task.isCurrent()) return;');
    });

    it('exposes a status updater that reflects its committed authority view', () => {
        const last = { textContent: '' };
        const next = { textContent: '' };
        const badge = { textContent: '', style: {}, addEventListener: vi.fn() };
        const elements = new Map([
            ['#rt-agent-world-last-fired', last],
            ['#rt-agent-world-next-fire', next],
            ['#rt-agent-world-enabled-badge', badge],
        ]);
        const controls = wireAgentWorldProgression({
            agentPanel: { querySelector: (selector) => elements.get(selector) || null },
            confirmAndPurgeWorldHistory: vi.fn(),
            extractCurrentTimeStr: () => '',
            formatInWorldTime: () => '',
            parseInWorldTime: () => null,
        });

        controls.updateStatus();

        expect(last.textContent).toBe('Never');
        expect(next.textContent).toBe('—');
        expect(badge.textContent).toBe('ON');
        expect(badge.style.cssText).toContain('#34a853');
    });
});
