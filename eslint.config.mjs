import js from '@eslint/js';
import globals from 'globals';

export default [
  js.configs.recommended,
  {
    ignores: ['node_modules/**', 'dist/**', 'dist-public/**', 'build/stub-preload.js', 'vendor/**'],
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
        require: 'readonly',
        module: 'readonly',
        __dirname: 'readonly',
        exports: 'writable',
      },
    },
    rules: {
      // style handled by Prettier; these catch real issues
      'no-console': 'off', // the app logs to console deliberately
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'smart'],
      curly: 'error',
      'no-lone-blocks': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-with': 'error',
      'no-constant-condition': 'error',
      'no-duplicate-case': 'error',
      'constructor-super': 'error',
      'no-this-before-super': 'error',
      'getter-return': 'error',
      'no-await-in-loop': 'off', // intentional sequential awaits
      'no-restricted-globals': ['error', 'event'],
      'prefer-const': 'error',
      'no-var': 'error',
      'prefer-arrow-callback': 'error',
    },
  },
  {
    files: ['test/**/*.js'],
    rules: { 'no-console': 'off' },
  },
  {
    // Renderer is loaded via <script type="module"> in a Chromium BrowserWindow.
    files: ['renderer/app.js'],
    languageOptions: {
      sourceType: 'module',
      globals: globals.browser,
    },
  },
];
