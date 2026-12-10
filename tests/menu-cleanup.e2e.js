import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#preloader')).toHaveCount(0, { timeout: 30_000 });
});

test('the wand has one prompt inspector and matching action rows', async ({ page }) => {
    await page.locator('#extensionsMenu').evaluate(menu => {
        const installedInspector = document.createElement('div');
        installedInspector.id = 'inspectNextPromptButton';
        installedInspector.textContent = 'Inspect Prompts';
        menu.append(installedInspector);
    });

    await page.locator('#extensionsMenuButton').click();
    const actions = page.locator('#extensionsMenu .wand-menu-action:visible');
    await expect(actions).toHaveText(['Inspect Prompts', 'Token Counter']);
    await expect(page.locator('#inspectNextPromptButton')).toBeHidden();
    for (const action of await actions.all()) {
        await expect(action).toHaveCSS('border-top-width', '0px');
    }

    await actions.getByText('Token Counter').click();
    await expect(page.getByRole('heading', { name: 'Token Counter' })).toBeVisible();
});

test('chat options keep the core controls and Author’s Note', async ({ page }) => {
    await page.locator('#options_button').click();
    const menu = page.locator('#options');
    await expect(menu.locator('a:visible')).toHaveText([
        'Author\'s Note', 'Start new chat', 'Close chat', 'Manage chat files', 'Delete messages', 'Regenerate', 'Continue',
    ]);
    await expect(menu.locator('hr')).toHaveCount(1);
});

test('the composer paperclip opens the media picker and stages the selected image', async ({ page }) => {
    const button = page.getByRole('button', { name: 'Attach media' });
    await expect(button).toHaveCSS('border-top-width', '0px');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
    await chooser.setFiles({
        name: 'example.png',
        mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN3sAAAAASUVORK5CYII=', 'base64'),
    });
    await expect(page.locator('#file_form .file_name')).toHaveText('example.png');
    expect(await page.locator('#file_form_input').evaluate(input => Array.from(input.files, file => file.name)))
        .toEqual(['example.png']);
    await page.locator('#file_form_reset').click();
    await expect(page.locator('#file_form')).toBeHidden();
});
