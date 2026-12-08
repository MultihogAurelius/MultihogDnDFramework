import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const viewer = readFileSync(new URL('../debug-viewer.js', import.meta.url), 'utf8');
const style = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
const { identity, read } = vi.hoisted(() => ({ identity: vi.fn(), read: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: identity }));
vi.mock('../../../prompt-inspection-client.js', () => ({ createPromptInspectionReader: () => ({ read }) }));

describe('Context Debugger', () => {
    it('reads a committed reply’s prompt and discards the previous chat’s display', async () => {
        const content = { innerHTML: '', scrollTop: 0, replaceChildren(node) { this.innerHTML = node.textContent; } };
        const panel = { style: {}, addEventListener() {}, querySelector: selector => selector === '.rpg-debug-content' ? content : {} };
        vi.stubGlobal('document', { createElement: tag => tag === 'div' && !panel.id ? panel : {}, body: { appendChild() {} } });
        try {
            const { toggleDebugViewer, refreshDebugViewer } = await import('../debug-viewer.js');
            identity.mockReturnValue({ state: 'loaded', chatId: 'chat-a' });
            read.mockResolvedValue({ available: true, createdAt: 1, variantId: 'variant-a',
                messages: [{ role: 'user', content: '<CYOA_mode>Prompt</CYOA_mode>' }] });
            toggleDebugViewer(true);
            await refreshDebugViewer([{ message_id: 'reply-a', mes: 'Saved reply' }, { message_id: 'draft', extra: { streaming: true } }]);
            expect(read).toHaveBeenCalledWith('reply-a');
            expect(content.innerHTML).toContain('&lt;CYOA_mode&gt;Prompt&lt;/CYOA_mode&gt;');
            expect(content.innerHTML).toContain('Saved reply');

            identity.mockReturnValue({ state: 'loaded', chatId: 'chat-b' });
            read.mockResolvedValue({ available: false, message: 'Prompt expired.' });
            await refreshDebugViewer([{ message_id: 'reply-b' }]);
            expect(content.innerHTML).toBe('Prompt expired.');
        } finally { vi.unstubAllGlobals(); }
    });

    it('collapses prompt and reply sections by default', () => {
        expect(viewer).toContain("class=\"rpg-debug-section-toggle");
        expect(viewer).toContain('rpg-debug-section-open');
        expect(viewer).toContain('expandedSections.has(key)');
        expect(viewer).toContain('rpg-debug-text-preview');
        expect(viewer).toContain('rpg-debug-expand-all');
        expect(viewer).toContain('rpg-debug-collapse-all');
        expect(viewer).toContain('PREVIEW_CHARS');
    });

    it('scrolls the overlay window instead of nested prompt boxes', () => {
        expect(style).toContain('#rpg-debug-viewer .rpg-debug-content');
        expect(style).toContain('overflow-y: scroll !important');
        expect(style).toContain('.rpg-debug-section:not(.rpg-debug-section-open) .rpg-debug-text');
        expect(style).toContain('overflow: visible !important');
        expect(style).toContain('max-height: none !important');
    });
});
