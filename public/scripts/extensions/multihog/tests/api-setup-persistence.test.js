import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ main_api: '' }));
vi.mock('../../../openai.js', () => ({ oai_settings: {} }));
const state = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: state.read, commitGlobalValues: state.commit }));
import { acknowledgeApiSetupGate, shouldShowApiSetupGate } from '../src/ui/api-setup-gate.js';

describe('first-party checklist acknowledgement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.read.mockReturnValue({ revision: 4, value: Object.freeze({ apiSetupGateSeen: false }) });
        state.commit.mockResolvedValue({ revision: 5, value: { apiSetupGateSeen: true } });
    });
    it('reads the acknowledged field, not the compatibility settings object', () => {
        expect(shouldShowApiSetupGate()).toBe(true);
        expect(state.read).toHaveBeenCalledWith('global-config', { fields: ['apiSetupGateSeen'] });
        state.read.mockReturnValue({ revision: 5, value: { apiSetupGateSeen: true } });
        expect(shouldShowApiSetupGate()).toBe(false);
    });
    it('waits for the inspected revisioned acknowledgement', async () => {
        const result = await acknowledgeApiSetupGate();
        expect(state.commit).toHaveBeenCalledWith({ apiSetupGateSeen: true }, { expectedRevision: 4 });
        expect(result.revision).toBe(5);
    });
    it('exposes failed acknowledgement instead of silently marking the gate seen', async () => {
        state.commit.mockRejectedValue(new Error('Revision conflict'));
        await expect(acknowledgeApiSetupGate()).rejects.toThrow('Revision conflict');
        expect(shouldShowApiSetupGate()).toBe(true);
    });
});
