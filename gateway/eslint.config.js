import js from '@eslint/js'
import globals from 'globals'
import { defineConfig } from 'eslint/config'

export default defineConfig([
  {
    files: ['**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['public/admin.js', 'public/member-picker.js', 'public/member-directory.js'],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.browser },
  },
])
