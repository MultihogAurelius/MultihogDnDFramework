/** Shared pure color calculation for committed rendering and detached previews. */
export function resolveBarBackground(config, defaultBackground, pct = null, barId = '') {
    if (!config) {
        const isHP = barId.endsWith(':HP') || barId.includes(':HPBAR');
        if (isHP && pct !== null && (defaultBackground === '#00ffaa' || defaultBackground == null)) {
            return pct > 60 ? '#00ffaa' : pct > 30 ? '#ffaa00' : '#ff5555';
        }
        return defaultBackground;
    }
    if (typeof config === 'string') return config;
    if (config.mode === 'gradient') return `linear-gradient(90deg, ${config.color}, ${config.color2 || config.color})`;
    if (config.mode === 'dynamic') {
        const value = pct === null ? 100 : pct;
        return value > 60 ? '#00ffaa' : value > 30 ? '#ffaa00' : '#ff5555';
    }
    return config.color;
}
