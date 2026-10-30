/** Shared credential boundary for settings, cartridges and server profile configuration. */
export const STRUCTURAL_CATALOG_FIELDS = Object.freeze(['customFields', 'customSyspromptLibrary', 'gameSystems',
    'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'gameCartridges']);

export function assertGenericConfigurationFields(keys) {
    const field = keys.find(key => [...STRUCTURAL_CATALOG_FIELDS, 'routerModules', 'routerCustomTags'].includes(String(key || '').trim().split('.')[0]));
    if (field) throw new TypeError(`${field} requires its owning catalog intent.`);
}

const RETIRED_CONNECTION_FIELD = /^(?:(?:adventureCompanion|characterCreation|gameSystemWizard|mapArchitect|mapRuntime|mapEvolution|world|portrait|router)?(?:openai(?:Key|Url|Model)|ollama(?:Url|Model))|pollinationsApiKey)$/i;
const CREDENTIAL_FIELD = /^(?:secret(?:[._-]?(?:value|token|key))?|password|(?:x[._-])?api[._-]?key|access[._-]?token|private[._-]?key|authorization|cookie)$/i;

export function isRetiredConnectionField(key) { return RETIRED_CONNECTION_FIELD.test(key); }

export function credentialConfigPaths(value, prefix = '') {
    if (!value || typeof value !== 'object') return [];
    const paths = [];
    for (const [key, child] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (CREDENTIAL_FIELD.test(key) || /openaiKey$/i.test(key)) paths.push(path);
        else if (/^(?:endpoint|chatUrl|url)$/i.test(key) && typeof child === 'string') {
            try {
                const url = new URL(child);
                if (url.username || url.password || [...url.searchParams.keys()].some(name => CREDENTIAL_FIELD.test(name)
                    || /^(?:key|token|auth)$/i.test(name))) paths.push(path);
            } catch { /* Endpoint syntax is checked by the provider. */ }
        } else paths.push(...credentialConfigPaths(child, path));
    }
    return paths;
}

/** Old unsupported fields are dropped, not migrated into another authority. */
export function stripRetiredConnections(value) {
    if (Array.isArray(value)) return value.map(stripRetiredConnections);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !isRetiredConnectionField(key))
        .map(([key, child]) => [key, stripRetiredConnections(child)]));
}
