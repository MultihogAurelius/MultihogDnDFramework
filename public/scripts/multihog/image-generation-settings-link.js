export async function openImageGenerationSettings({ openDrawer, closeOverlay, root = document }) {
    const drawer = root.getElementById('rm_extensions_block');
    const opener = root.querySelector('#extensions-settings-button > .drawer-toggle');
    const accordion = drawer?.querySelector('#sd_container .sd_settings > .inline-drawer');
    const header = accordion?.querySelector(':scope > .inline-drawer-toggle');
    if (!drawer || !opener || !header) throw new Error('Image Generation settings are unavailable. Enable the Image Generation extension first.');

    closeOverlay();
    if (!drawer.classList.contains('openDrawer')) await openDrawer.call(opener);
    if (header.querySelector('.inline-drawer-icon.down')) {
        header.click();
        await $(accordion).children('.inline-drawer-content').promise();
    }
    header.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
