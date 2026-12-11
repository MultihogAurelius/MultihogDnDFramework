import { generateUuid } from './uuid.js';
import { BLOCK_ORDER, PAGE_SIZE } from '../extensions/multihog/constants.js';
import { readStateComponent, commitCustomModuleValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';

/** Freeze conflict targets before confirmation. Never imports exported identities or activation snapshots. */
export function inspectCustomModuleImport(json, { read = readStateComponent, capture = captureUtilityEditorContext,
    assert = assertUtilityEditorContext, write = commitCustomModuleValues, signal = getChatViewSignal(),
    newMutationId = generateUuid } = {}) {
    if (typeof json !== 'string' || new TextEncoder().encode(json).length > 2 * 1024 * 1024) throw new Error('Module imports are limited to 2 MB.');
    const parsed = JSON.parse(json);
    if (!['multihog-custom-module', 'fatbody-custom-module'].includes(parsed?.format)
        || !Array.isArray(parsed.modules) || !parsed.modules.length || parsed.modules.length > 100) throw new Error('A module export with 1–100 definitions is required.');
    const tags = new Set();
    const incoming = parsed.modules.map(row => {
        if (!row || typeof row.tag !== 'string') throw new Error('Every imported module must have a tag.');
        const tag = row.tag.trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(tag) || BLOCK_ORDER.includes(tag) || tags.has(tag)) throw new Error('Imported module tags must be unique and must not replace stock modules.');
        tags.add(tag);
        for (const key of ['icon', 'label', 'prompt', 'template']) if (row[key] !== undefined && typeof row[key] !== 'string') throw new Error('Module definition values must be text.');
        return { tag, icon: row.icon || '📄', label: row.label || tag, prompt: row.prompt || '',
            ...(row.template !== undefined ? { template: row.template } : {}) };
    });
    const context = capture({ read, globalFields: ['trackerModuleDatabase'] }); context.viewSignal = signal;
    const catalog = structuredClone(context.globalView.value.trackerModuleDatabase || []);
    const pageView = context.chat ? read('campaign-config', { fields: ['modulePageSizes'] }) : null;
    if (pageView && (pageView.scopeId !== context.chat.chatId || pageView.revision !== context.campaignView.revision)) throw new Error('The inspected campaign changed. Reopen the import review.');
    const pages = pageView?.value.modulePageSizes || {};
    const conflicts = incoming.filter(row => catalog.some(existing => existing.tag === row.tag)).map(row => row.tag);
    let inFlight = false, completed = false, pending = null;
    return {
        conflicts,
        async submit(overwrite = false) {
            if (typeof overwrite !== 'boolean') throw new Error('An explicit import conflict choice is required.');
            if (inFlight || completed || signal?.aborted) throw new Error('The module import review is no longer writable.');
            assert(context, { read });
            if (pending && pending.overwrite !== overwrite) throw new Error('Retry the original pending import or reload before changing its conflict choice.');
            const operations = incoming.flatMap(row => {
                const existing = catalog.find(entry => entry.tag === row.tag);
                if (existing && !overwrite) return [];
                const field = { ...row, template: row.template ?? existing?.template ?? '' };
                return existing ? [{ type: 'edit', moduleId: existing.id, field, pageSize: pages[row.tag] || PAGE_SIZE }]
                    : [{ type: 'create', field, scope: context.chat ? 'chat' : 'global', enabled: true }];
            });
            if (!operations.length) return { count: 0 };
            pending ||= { overwrite, operations, mutationId: newMutationId() };
            inFlight = true;
            try {
                const result = await write(pending.operations, { context, mutationId: pending.mutationId });
                completed = true;
                return { ...result, count: pending.operations.length, detached: result.detached || !!signal?.aborted };
            } finally { inFlight = false; }
        },
    };
}
