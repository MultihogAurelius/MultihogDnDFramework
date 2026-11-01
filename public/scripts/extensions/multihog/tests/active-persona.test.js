import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ avatar: 'sera.png', power: {} }));
vi.mock('../../../personas.js', () => ({ get user_avatar() { return fixture.avatar; } }));
vi.mock('../../../power-user.js', () => ({ get power_user() { return fixture.power; } }));
import { resolveActivePersonaDescription } from '../../../multihog/active-persona.js';

beforeEach(() => {
    fixture.avatar = 'sera.png';
    fixture.power = { personas: { 'sera.png': ' Sera ' }, persona_description: 'Stale cache',
        persona_descriptions: { 'sera.png': { description: 'Current avatar description' } } };
});
it('reads the selected avatar and refreshes its native description cache', async () => {
    expect(await resolveActivePersonaDescription()).toEqual({ name: 'Sera', description: 'Current avatar description' });
    expect(fixture.power.persona_description).toBe('Current avatar description');
});
it('uses the native description fallback when the avatar has no descriptor', async () => {
    fixture.power.persona_descriptions = {};
    expect(await resolveActivePersonaDescription()).toEqual({ name: 'Sera', description: 'Stale cache' });
});
it('does not invent an active persona without an avatar or identity', async () => {
    fixture.avatar = '';
    expect(await resolveActivePersonaDescription()).toBeNull();
    fixture.avatar = 'unknown.png'; fixture.power = {};
    expect(await resolveActivePersonaDescription()).toBeNull();
});
