# Third-Party Notices

This repository incorporates the following third-party software component in addition to SillyTavern and the Multihog D&D Framework.

## Summaryception (`Lodactio/Extension-Summaryception`)

- **Author:** Lodactio
- **Upstream Repository:** <https://github.com/Lodactio/Extension-Summaryception>
- **Vendored Version:** `6.5.2` (upstream commit `23a5d1611c34aa9b47f786b1521f69c57897f49c`)
- **License:** GNU Affero General Public License v3.0 (`AGPL-3.0`)
- **Bundled Location:** [`public/scripts/extensions/summaryception/`](public/scripts/extensions/summaryception/)
- **License Text:** [`public/scripts/extensions/summaryception/LICENSE`](public/scripts/extensions/summaryception/LICENSE)

### Modifications Notice (AGPL-3.0 Section 5(a))

Modified by Multihog, December 2026:

- Integrated `Extension-Summaryception` natively as a built-in extension under `public/scripts/extensions/summaryception/`.
- Updated relative paths in [`public/scripts/extensions/summaryception/index.js`](public/scripts/extensions/summaryception/index.js) (`../regex/engine.js` and `summaryception` template path), exported `init()` for built-in `hooks.activate` loading, and added a duplicate-initialization guard.
- Updated [`public/scripts/extensions/summaryception/manifest.json`](public/scripts/extensions/summaryception/manifest.json) to register `"hooks": { "activate": "init" }` and omit `"auto_update"` for built-in lifecycle management.
