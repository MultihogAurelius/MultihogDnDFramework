import { expect, it, vi } from 'vitest';
import { loadConnectionCatalog } from '../../../multihog/connection-catalog-client.js';
it('uses the first-party authenticated catalog and exposes only names and identities', async () => {
    const post = vi.fn(async () => new Response(JSON.stringify({ profiles: [{ id: 'saved', name: 'Small model', revision: 2, secretRefs: { key: 'not-for-this-view' }, config: { model: 'private' } }], completionPresets: ['Careful'] })));
    expect(await loadConnectionCatalog({ post })).toEqual({ profiles: [{ id: 'saved', name: 'Small model', revision: 2 }], completionPresets: ['Careful'] });
    expect(post).toHaveBeenCalledWith('/api/multihog/connections/catalog', {});
});
it('a failed or malformed catalog never becomes an empty successful selection list', async () => {
    await expect(loadConnectionCatalog({ post: async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }) })).rejects.toThrow('unavailable');
    for (const body of [{}, { profiles: [], completionPresets: ['P', 'P'] }, { profiles: [{ id: 'bad', name: 'Bad', revision: -1 }], completionPresets: [] }]) {
        await expect(loadConnectionCatalog({ post: async () => new Response(JSON.stringify(body)) })).rejects.toThrow('invalid');
    }
});
