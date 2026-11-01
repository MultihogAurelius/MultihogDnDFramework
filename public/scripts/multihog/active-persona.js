import { normalizeActivePersonaIdentity } from '../extensions/multihog/src/state/player-identity.js';

/**
 * Resolve the active SillyTavern persona from user_avatar, not the global
 * power_user.persona_description cache (which can stay stale when the avatar
 * is already selected but selectCurrentPersona was never re-run).
 * @returns {Promise<{ name: string, description: string }|null>}
 */
export async function resolveActivePersonaDescription() {
    try {
        const [{ user_avatar }, { power_user }] = await Promise.all([
            import('../personas.js'),
            import('../power-user.js'),
        ]);
        if (!user_avatar) return null;

        const descriptor = power_user.persona_descriptions?.[user_avatar];
        const description = (descriptor?.description ?? power_user.persona_description ?? '').trim();
        const name = (power_user.personas?.[user_avatar] ?? '').trim();
        const identity = normalizeActivePersonaIdentity(name, description);
        if (!identity) return null;

        if (descriptor && power_user.persona_description !== descriptor.description) {
            power_user.persona_description = descriptor.description ?? '';
        }

        return identity;
    } catch (e) {
        console.warn('[RPG Tracker] Could not resolve active persona:', e);
        return null;
    }
}
