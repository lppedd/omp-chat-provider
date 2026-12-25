/**
 * Checks for mistakes, and for those rules of "Code style" in CONTRIBUTING.md that
 * Prettier can't check.
 */
import eslint from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import jsdoc from "eslint-plugin-jsdoc";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

/**
 * Statements with a blank line before and after them.
 */
const SPACED = ["if", "for", "while", "do", "switch", "try", "function", "class", "interface"];

const FULL_PROPERTIES = {
  selector: "ObjectExpression > Property[shorthand=true]",
  message: "Write the property in full: `{ prop: prop }`.",
};

const READONLY_PROPERTIES = {
  selector: ":matches(TSInterfaceDeclaration, TSTypeAliasDeclaration) TSPropertySignature:not([readonly=true])",
  message: "Make the property `readonly`, unless it really has to change.",
};

/**
 * How long an object with several properties may be if it is written in one line.
 */
const MAX_INLINE_OBJECT = 60;

/**
 * Reports long objects in one line, because their properties are easy to miss. Prettier
 * leaves both forms as they are.
 */
const multilineObjects = {
  meta: {
    type: "layout",
    fixable: "whitespace",
  },
  create: (context) => {
    const check = (node) => {
      const [start, end] = node.range;
      const properties = node.properties ?? node.members;

      if (properties.length > 1 && end - start > MAX_INLINE_OBJECT && node.loc.start.line === node.loc.end.line) {
        context.report({
          node: node,
          message: "Write each property of a long object in its own line.",
          fix: (fixer) => fixer.insertTextAfterRange([start, start + 1], "\n"),
        });
      }
    };

    return {
      ObjectExpression: check,
      TSTypeLiteral: check,
    };
  },
};

export default defineConfig(
  { ignores: ["dist/", "scripts/local/"] },
  eslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    // An `async` method without `await` still turns everything it throws into a rejected
    // promise.
    rules: { "@typescript-eslint/require-await": "off" },
  },
  {
    // Tests look into JSON whose shape they know, so they may use `any`.
    files: ["test/**/*.ts", "*.mts"],
    extends: [tseslint.configs.recommended],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/member-ordering": ["error", { default: ["private-field", "field", "constructor"] }],
      // A leading underscore marks what is left out on purpose.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    plugins: {
      "@stylistic": stylistic,
      "jsdoc": jsdoc,
      "local": { rules: { "multiline-objects": multilineObjects } },
    },
    rules: {
      // TypeScript finds unknown names itself, and the scripts run in Node, whose globals
      // ESLint doesn't know.
      "no-undef": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "curly": "error",
      "no-restricted-syntax": ["error", FULL_PROPERTIES],
      "local/multiline-objects": "error",
      // Comments wrap at 90 columns, but may be a bit longer if the last line would be a
      // single word.
      "@stylistic/max-len": ["error", { code: 1000, comments: 95, ignoreUrls: true }],
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: SPACED, next: "*" },
        { blankLine: "always", prev: "*", next: SPACED },
      ],
      "@stylistic/lines-between-class-members": ["error", "always", { exceptAfterSingleLine: true }],
      "jsdoc/multiline-blocks": ["error", { noSingleLineBlocks: true }],
    },
  },
  {
    // Comes last, because it replaces the setting above.
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", FULL_PROPERTIES, READONLY_PROPERTIES],
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "In VS Code it can hang. Use `sendRequest`, which says why.",
        },
      ],
    },
  },
);
