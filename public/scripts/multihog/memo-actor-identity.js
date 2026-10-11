/** Shared exact label matching. Qualifiers are part of the label, not aliases. */
export const actorName = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Resolve only an unambiguous committed binding; never allocate identity on a read. */
export function findMemoActorId(bindings, label) {
    const name = actorName(label);
    if (!name) return null;
    const matches = Object.entries(bindings || {}).filter(([id, record]) =>
        uuid.test(id) && typeof record?.label === 'string' && actorName(record.label) === name);
    return matches.length === 1 ? matches[0][0] : null;
}
