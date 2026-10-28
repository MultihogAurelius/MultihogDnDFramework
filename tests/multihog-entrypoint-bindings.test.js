import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, test } from '@jest/globals';

const require = createRequire(import.meta.url);
const { Linter } = require('eslint');

test('the real Multihog entrypoint has no unresolved lexical references during startup or registered actions', () => {
    const source = fs.readFileSync(path.resolve('../public/scripts/extensions/multihog/index.js'), 'utf8');
    const messages = new Linter().verify(source, {
        env: { browser: true, jquery: true, es2022: true },
        parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
        globals: { SillyTavern: 'readonly', toastr: 'readonly' },
        rules: { 'no-undef': 'error' },
    });
    expect(messages.map(({ line, column, message }) => ({ line, column, message }))).toEqual([]);
});
