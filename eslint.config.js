import babelParser from "@babel/eslint-parser";

const useNow = "Use ctx.now(). Replays must see the recorded time.";
const useId = "Use ctx.id(). Replays must generate the same IDs.";

// Service handlers must give the same result every time they are replayed, so
// they may not read the clock or generate random values themselves.
export default [
  { ignores: ["**/dist/**"] },
  {
    files: ["services/**/*.ts"],
    languageOptions: {
      // typescript-eslint does not support TypeScript 7 yet. These rules need
      // only a syntax tree, which Babel provides.
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ["typescript"] },
        },
      },
    },
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-properties": [
        "error",
        { object: "Date", property: "now", message: useNow },
        { object: "Math", property: "random", message: useId },
        { property: "randomUUID", message: useId },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "NewExpression[callee.name='Date']", message: useNow },
        { selector: "CallExpression[callee.name='Date']", message: useNow },
        { selector: "ImportSpecifier[imported.name='randomUUID']", message: useId },
      ],
    },
  },
];
