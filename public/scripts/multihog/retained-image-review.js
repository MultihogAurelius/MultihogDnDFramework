/** Explicit owner review. Never fetch image URLs or infer ownership from labels. */
export async function reviewRetainedImage(editor, context, refresh) {
    editor.assertCurrent();
    const retained = editor.retainedImages;
    if (!retained.length) return false;
    const content = document.createElement('div');
    const explanation = document.createElement('p');
    explanation.textContent = 'These retained images have no proven owner. Choose one only if you know it belongs to this character or location.';
    const selection = document.createElement('select');
    selection.className = 'text_pole';
    for (const record of retained) {
        const option = document.createElement('option');
        option.value = record.id;
        option.textContent = record.label;
        selection.append(option);
    }
    content.append(explanation, selection);
    const confirmed = await context.callGenericPopup(content, context.POPUP_TYPE?.CONFIRM ?? 1, '', {
        okButton: 'Attach selected image', cancelButton: 'Cancel',
    });
    if (!confirmed) return false;
    editor.assertCurrent();
    await editor.attachRetained(selection.value);
    await refresh?.();
    return true;
}
