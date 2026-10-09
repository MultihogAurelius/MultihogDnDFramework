import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { wireAgentWorldProgression } from '../src/ui/panel/panel-world-progression.js';

describe('World Progression panel controls', () => {
    it('queues captured durable tasks instead of loading a browser-owned report loop', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-world-progression.js', import.meta.url), 'utf8');

        expect(source.match(/const task = captureWorldTask\(\)/g)).toHaveLength(2);
        expect(source).not.toContain('runWorldProgressionPass');
        expect(source).not.toContain('savedLast');
        expect(source).toContain('if (!result.success) return;');
        expect(source).toContain('if (!choice || !task.isCurrent()) return;');
    });

    it('exposes a status updater that reflects the current tracker setting', () => {
        const last = { textContent: '' };
        const next = { textContent: '' };
        const badge = { textContent: '', style: {}, addEventListener: vi.fn() };
        const elements = new Map([
            ['#rt-agent-world-last-fired', last],
            ['#rt-agent-world-next-fire', next],
            ['#rt-agent-world-enabled-badge', badge],
        ]);
        const settings = {
            worldProgressionEnabled: true,
            worldProgressionIntervalHours: 24,
            worldProgressionLastFiredPeriodLabel: '',
            currentMemo: '',
        };

        const controls = wireAgentWorldProgression({
            agentPanel: { querySelector: (selector) => elements.get(selector) || null },
            confirmAndPurgeWorldHistory: vi.fn(),
            extractCurrentTimeStr: () => '',
            formatInWorldTime: () => '',
            getSettings: () => settings,
            parseInWorldTime: () => null,
            saveChatState: vi.fn(),
            saveSettings: vi.fn(),
            syncCampaignPrefixAndWorldsForChat: vi.fn(),
        });

        controls.updateStatus();

        expect(last.textContent).toBe('Never');
        expect(next.textContent).toBe('—');
        expect(badge.textContent).toBe('ON');
        expect(badge.style.cssText).toContain('#34a853');
    });
});
