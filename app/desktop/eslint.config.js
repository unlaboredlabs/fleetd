import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

// `pnpm lint` runs ESLint twice, the renderer and web shell (tsconfig.web.json) then everything else (tsconfig.node.json and
// tsconfig.tools.json), so no process holds all three TypeScript programs at once. Together they peaked at 2.2 GB of
// heap (1.95 GB live) and ran out of Node's default 2.16 GB on a 4 GB machine; apart, 1.5 GB (1.2 GB live) and 1.1 GB.
export default defineConfig(
  { ignores: ["out/", "dist/", "dist-test/", "node_modules/", "eslint.config.js", "qa-results/", "test-results/", "fixtures/*.json", "src/shared/contracts/contracts.ts", "src/web/public/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", ignoreRestSiblings: true }],
      "@typescript-eslint/no-confusing-void-expression": "off",
    },
  },
  {
    files: ["src/renderer/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat["recommended-latest"]],
    languageOptions: { globals: globals.browser },
    rules: {
      // An address built by toHash names no workspace, so in a new tab it opens the first one's bots.
      "no-restricted-syntax": [
        "error",
        ...["JSXAttribute[name.name='href']", "Property[key.name='href']", "VariableDeclarator[id.name='href']"].map((link) => ({
          selector: `${link} CallExpression[callee.name='toHash']`,
          message: "Build a link's address with useHref (screens/shell/navigation.ts), which names its workspace.",
        })),
      ],
    },
  },
  {
    files: ["src/main/**/*.ts", "src/preload/**/*.ts", "*.config.ts", "qa/**/*.{ts,js}", "fixtures/**/*.ts", "perf/**/*.{ts,mjs}"],
    languageOptions: { globals: globals.node },
  },
);
