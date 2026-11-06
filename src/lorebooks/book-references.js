/** Retarget only structural book references, leaving story text and labels untouched. */
export function renameBookList(values, oldName, newName) {
    if (!Array.isArray(values) || !values.includes(oldName)) return values;
    return [...new Set(values.map(value => value === oldName ? newName : value))];
}

export function renameBookMetadata(serialized, oldName, newName) {
    const metadata = JSON.parse(serialized || '{}');
    if (metadata.name !== oldName) return serialized;
    metadata.name = newName;
    return JSON.stringify(metadata);
}

export function renameEntryBookReferences(entries, oldName, newName) {
    let changed = false;
    for (const entry of Object.values(entries || {})) {
        if (entry?.book !== oldName) continue;
        entry.book = newName;
        changed = true;
    }
    return changed;
}
