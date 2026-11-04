export function validForegroundInstruction(value) {
    return typeof value === 'string' && new TextEncoder().encode(value).length <= 32 * 1024;
}

export function foregroundInstruction(options) {
    const { quiet_prompt: instruction, quietToLoud, signal, ...other } = options;
    if ((instruction != null && !validForegroundInstruction(instruction))
        || (signal != null && !(signal instanceof AbortSignal))
        || (quietToLoud != null && typeof quietToLoud !== 'boolean')
        || Object.values(other).some(value => value != null && value !== false && value !== 0)) {
        throw Object.assign(new Error('These generation options are unsupported or exceed the instruction limit.'),
            { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    }
    return instruction?.trim() || undefined;
}
