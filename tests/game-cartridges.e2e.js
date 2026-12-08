import { expect, test } from '@playwright/test';

test('Game Cartridges renders its controls and opens the import form', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#preloader')).toHaveCount(0, { timeout: 30_000 });
    await page.locator('#rpg_tracker_btn_manage_cartridges').dispatchEvent('click');

    const manager = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /Manage Game Cartridges/ }) });
    await expect(manager.getByText('Stock (Factory Default)')).toBeVisible();
    await expect(manager.getByRole('button', { name: 'Save Current as New Cartridge' })).toBeVisible();
    await manager.getByRole('button', { name: /\bImport$/ }).click();

    const importer = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /Import Game Cartridge/ }) });
    await expect(importer.getByRole('textbox')).toBeEditable();
    await expect(importer.getByRole('button', { name: 'Load from File' })).toBeVisible();
    await importer.getByText('Cancel', { exact: true }).click();
    await expect(importer).toBeHidden();
    await manager.getByText('Close', { exact: true }).click();
    await expect(manager).toBeHidden();
});
