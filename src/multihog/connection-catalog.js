import fs from 'node:fs';
import { selectableGenerationProfiles } from '../../public/scripts/multihog/connection-preferences-contract.js';

/** List names and identities only; no credentials, routing configuration or preset bodies. */
export function readConnectionCatalog(repository, directories) {
    let completionPresets = [];
    if (directories.openAI_Settings) {
        try {
            completionPresets = fs.readdirSync(directories.openAI_Settings, { withFileTypes: true })
                .filter(entry => entry.isFile() && /\.json$/i.test(entry.name)).map(entry => entry.name.slice(0, -5)).filter(Boolean);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { profiles: selectableGenerationProfiles(repository.listGenerationProfiles()).map(({ id, name, revision }) => ({ id, name, revision })),
        completionPresets: [...new Set(completionPresets)].sort((a, b) => a.localeCompare(b)) };
}
