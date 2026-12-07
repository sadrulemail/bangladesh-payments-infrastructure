// @ts-check
/**
 * Lint rules for the whole workspace. TypeScript is linted with type information from the tsconfig of
 * each package, the console also follows the rules of React hooks, and the plain JavaScript tooling
 * scripts get the rules that need no types.
 */
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    "**/node_modules/",
    "**/dist/",
    "contracts/artifacts/",
    "contracts/cache/",
    "contracts/deployments/",
    "packages/sdk/src/generated/",
  ]),

  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      eqeqeq: ["error", "smart"],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Every status, tier and rule the domain defines must be handled where a switch decides on it.
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: false },
      ],
    },
  },

  {
    files: ["**/*.{js,mjs,cjs}"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["contracts/**/*.ts", "packages/**/*.ts", "services/**/*.ts", "apps/console/vite.config.ts"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["**/spec/**/*.ts"],
    languageOptions: { globals: { ...globals.node, ...globals.mocha } },
  },
  {
    files: ["apps/console/src/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
);
