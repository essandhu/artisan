import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

/** The only files Vitest runs. Keep this the same as `include` in vitest.config.ts. */
const testFiles = ["test/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"];

export default defineConfig(
  globalIgnores(["**/dist/", "**/.next/", "**/coverage/", "**/next-env.d.ts"]),
  js.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            ":matches(ImportDeclaration, ImportExpression, ExportNamedDeclaration, ExportAllDeclaration) > Literal.source[value=/^[.].*[.][cm]?jsx?$/]",
          message:
            "Import the .ts file. Node runs the source directly, so there is no .js file to find.",
        },
      ],
    },
  },
  {
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    ignores: testFiles,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "vitest",
              importNames: ["describe", "it", "suite", "test"],
              message: "Vitest runs only files in a test folder whose names end in .test.ts.",
            },
          ],
        },
      ],
    },
  },
  { files: ["apps/web/**/*.{ts,tsx}"], extends: [reactHooks.configs.flat["recommended-latest"]] },
  prettier,
);
