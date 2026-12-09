import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { commitPersonaChatLock } from '../../../chat-persona-service.js';
function fixture() {
    const session = { chatId: 'original', assertCurrent: vi.fn() }, publish = vi.fn(), isPersona = vi.fn(() => true);
    const commit = vi.fn(async () => ({ chatId: 'original', revision: 5, detached: false })), prepare = vi.fn(() => ({ commit }));
    return { session, publish, isPersona, commit, prepare, input: { avatarId: 'avatar.png', session, headers: { 'Content-Type': 'application/json' } },
        options: { identity: () => ({ state: 'loaded', chatId: 'original', revision: 4, loadToken: 'token' }), prepare, isPersona, publish } };
}
it('publishes the native persona association only after the captured leaf patch acknowledges', async () => {
    const f = fixture(); let finish; f.commit.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = commitPersonaChatLock(f.input, f.options); expect(f.publish).not.toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledWith({ identity: expect.objectContaining({ chatId: 'original', revision: 4 }), patch: { persona: 'avatar.png' }, headers: f.input.headers });
    finish({ chatId: 'original', revision: 5, detached: false }); await pending; expect(f.publish).toHaveBeenCalledWith('avatar.png');
});
it('navigation or a changed persona during acknowledgement never publishes into the new view', async () => {
    const f = fixture(); f.commit.mockImplementation(async () => { f.session.assertCurrent.mockImplementation(() => { throw new Error('navigated'); }); return {}; });
    await expect(commitPersonaChatLock(f.input, f.options)).rejects.toThrow('navigated'); expect(f.publish).not.toHaveBeenCalled();
    const other = fixture(); other.isPersona.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(commitPersonaChatLock(other.input, other.options)).rejects.toThrow('original chat'); expect(other.publish).not.toHaveBeenCalled();
});
it('missing personas, failed writes and foreign campaign identity never claim success', async () => {
    const f = fixture(); f.isPersona.mockReturnValue(false);
    await expect(commitPersonaChatLock(f.input, f.options)).rejects.toThrow('registered persona'); expect(f.prepare).not.toHaveBeenCalled();
    f.isPersona.mockReturnValue(true); f.commit.mockRejectedValue(new Error('conflict'));
    await expect(commitPersonaChatLock(f.input, f.options)).rejects.toThrow('conflict'); expect(f.publish).not.toHaveBeenCalled();
    await expect(commitPersonaChatLock(f.input, { ...f.options, identity: () => ({ state: 'loaded', chatId: 'foreign' }) })).rejects.toThrow('campaign changed');
});
it('character onboarding invokes the native acknowledged service without persona slash parsing', () => {
    const source = readFileSync(new URL('../character-creator.js', import.meta.url), 'utf8');
    expect(source).toContain('await setUserAvatar(avatarId, { autoLock: false })');
    expect(source).toContain('await lockPersonaToChat(avatarId, options.session)'); expect(source).not.toContain('/persona-lock');
    expect(source.indexOf('await setUserAvatar(avatarId, { autoLock: false })'))
        .toBeLessThan(source.indexOf('await lockPersonaToChat(avatarId, options.session)'));
});
it('native setUserAvatar and selectCurrentPersona support autoLock opt-out for explicit persona locks', () => {
    const personasSource = readFileSync(new URL('../../../personas.js', import.meta.url), 'utf8');
    expect(personasSource).toContain('export async function setUserAvatar(imgfile, { toastPersonaNameChange = true, navigateToCurrent = false, autoLock = true } = {})');
    expect(personasSource).toContain('selectCurrentPersona({ toastPersonaNameChange: toastPersonaNameChange, autoLock });');
    expect(personasSource).toContain('async function selectCurrentPersona({ toastPersonaNameChange = true, autoLock = true } = {})');
    expect(personasSource).toContain('const shouldAutoLock = autoLock && power_user.persona_auto_lock && user_avatar !== chat_metadata.persona;');
});
