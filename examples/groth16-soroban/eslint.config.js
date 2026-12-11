import js from '@eslint/js';
import globals from 'globals';

// ESLint's recommended rules: the scripts and tests run in Node, the page in
// the browser, and src/ in both.
export default [
  { ignores: ['build/', 'dist/', 'contract/'] },
  js.configs.recommended,
  {
    files: ['scripts/**', 'test/**', 'src/**', '*.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['web/**', 'src/**'],
    languageOptions: { globals: globals.browser },
  },
];
