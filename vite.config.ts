import { defineConfig } from "vite-plus";

export default defineConfig({
  defaultPackage: "apps/web",
  staged: {
    "*": ["vp check --fix", () => "bun run typecheck"],
  },
  lint: {
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "comments", specifier: "./no-comments.js" },
      { name: "test-output", specifier: "./no-hand-copied-output.js" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "comments/no-comments": "error",
      "test-output/no-hand-copied-output": "error",
      "typescript/no-explicit-any": "error",
      "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "typescript/no-non-null-assertion": "error",
      "typescript/no-unsafe-argument": "error",
      "typescript/no-unsafe-assignment": "error",
      "typescript/no-unsafe-call": "error",
      "typescript/no-unsafe-member-access": "error",
      "typescript/no-unsafe-return": "error",
      "typescript/switch-exhaustiveness-check": "error",
      "no-console": "error",
    },
    overrides: [
      {
        files: ["no-comments.js", "no-hand-copied-output.js"],
        rules: {
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
});
