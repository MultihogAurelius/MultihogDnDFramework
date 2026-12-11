export function scenarioContext(scenario) {
    return [...new Set([scenario?.openingScene, scenario?.context]
        .filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean))].join('\n\n');
}
