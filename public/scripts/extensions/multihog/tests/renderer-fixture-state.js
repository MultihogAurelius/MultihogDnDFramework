import { hydrateRuntimeView } from '../src/state/state-hydration.js';

// Pure HTML/prompt tests inject these values into their component reader.
// This fixture never reads, writes or substitutes for the production store.
export const rendererSettings = hydrateRuntimeView({});
