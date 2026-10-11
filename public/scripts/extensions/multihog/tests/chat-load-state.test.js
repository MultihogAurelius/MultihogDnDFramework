import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';
const services = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read }));
import { CHAT_LOAD_FIELDS, readAcknowledgedChatLoadState } from '../../../multihog/chat-load-state.js';

describe('acknowledged navigation UI reads', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.read.mockImplementation((component, { chatId, fields }) => ({ scopeId: component === 'global-config' ? 'current' : chatId,
            revision: 4, value: Object.freeze(Object.fromEntries(fields.map(field => [field, `committed:${field}`]))) }));
    });
    it('reads only declared owning fields and never all campaign documents or settings', () => {
        const view = readAcknowledgedChatLoadState('chat-a');
        expect(view.currentMemo).toBe('committed:currentMemo');
        expect(view.use24hTime).toBe('committed:use24hTime');
        expect(Object.isFrozen(view)).toBe(true);
        const selected = [];
        for (const [component, options] of services.read.mock.calls) {
            expect(options.chatId).toBe('chat-a');
            expect(options.fields.length).toBeGreaterThan(0);
            for (const field of options.fields) expect(stateAuthorityForKey(field)).toBe(component);
            selected.push(...options.fields);
        }
        expect(selected.sort()).toEqual([...CHAT_LOAD_FIELDS].sort());
        expect(view).not.toHaveProperty('setup');
        expect(view).not.toHaveProperty('customFields');
    });
    it('keeps the declared read contract exhaustive for all navigation consumers', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        const fields = [...source.matchAll(/\bs\.([A-Za-z]\w*)/g)].map(match => match[1]);
        for (const field of fields) expect(CHAT_LOAD_FIELDS).toContain(field);
        expect(new Set(CHAT_LOAD_FIELDS).size).toBe(CHAT_LOAD_FIELDS.length);
        expect(source).not.toMatch(/getSettings|applyChatSetup|applyChatTimeFormatSettings|applyChatNpcRelMaxSettings/);
    });
    it('selects the requested immutable chat every time without reusing a previous campaign', () => {
        readAcknowledgedChatLoadState('chat-a');
        services.read.mockClear();
        readAcknowledgedChatLoadState('chat-b');
        for (const [, options] of services.read.mock.calls) expect(options.chatId).toBe('chat-b');
    });
    it('fails closed on unloaded, wrong-scope and unreadable component state', () => {
        expect(() => readAcknowledgedChatLoadState('')).toThrow();
        services.read.mockReturnValue({ scopeId: 'wrong', value: {} });
        expect(() => readAcknowledgedChatLoadState('chat-a')).toThrow(expect.objectContaining({ code: 'CAMPAIGN_NOT_LOADED' }));
        services.read.mockImplementation(() => { throw new Error('Bootstrap failed'); });
        expect(() => readAcknowledgedChatLoadState('chat-a')).toThrow('Bootstrap failed');
    });
});
