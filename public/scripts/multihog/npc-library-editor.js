import { generateUuid } from './uuid.js';
import { readStateComponent, commitNpcLibraryOperations } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { fetchSrcAsDataUrl } from '../extensions/multihog/npc-library.js';

const conflict = () => Object.assign(new Error('The inspected NPC library changed. Reopen its editor.'), { code: 'REVISION_CONFLICT' });

/** One dialog owns one immutable record at the revision it actually displayed. */
export function createNpcLibraryEditor(id, { expectedRevision } = {}) {
    const view = readStateComponent('global-config', { fields: ['npcLibrary'] });
    if (expectedRevision !== undefined && expectedRevision !== view.revision) throw conflict();
    let revision = view.revision;
    let record = structuredClone(view.value.npcLibrary?.find(item => item.id === id));
    if (!record) throw conflict();
    let busy = false;
    let pending = null;
    const assertCurrent = () => {
        if (!record || readStateComponent('global-config', { fields: [] }).revision !== revision) throw conflict();
    };
    const commit = async (operation, input) => {
        assertCurrent();
        if (busy) throw new Error('A library change is already being saved.');
        busy = true;
        try {
            const signature = JSON.stringify(input);
            if (pending && pending.signature !== signature) throw new Error('Retry the pending library change before approving a different one.');
            if (!pending) {
                if (operation.portraitSrc && !/^(?:data:image\/|\/api\/multihog\/images\/media\/)/.test(operation.portraitSrc)) {
                    operation.portraitSrc = await fetchSrcAsDataUrl(operation.portraitSrc);
                }
                assertCurrent();
                pending = { signature, operation, expectedRevision: revision, mutationId: generateUuid() };
            }
            const result = await commitNpcLibraryOperations([pending.operation], pending);
            revision = result.revision;
            record = structuredClone(result.records[0]);
            pending = null;
            return structuredClone(record);
        } finally { busy = false; }
    };
    return {
        read: () => structuredClone(record),
        save(values) {
            if (!values || typeof values !== 'object' || Array.isArray(values)
                || Object.keys(values).some(key => !['name', 'content', 'keys', 'notes', 'portraitSrc'].includes(key))) {
                throw new TypeError('Explicit library record fields are required.');
            }
            const captured = structuredClone(values);
            return commit({ op: 'update', id, name: record?.name, content: record?.content, keys: record?.keys || [], ...captured }, { action: 'save', values: captured });
        },
        remove: () => commit({ op: 'delete', id }, { action: 'delete', id }),
    };
}
