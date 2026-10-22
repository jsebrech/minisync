import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
    { ignores: ["dist/", "coverage/"] },
    {
        files: ["src/**/*.ts", "scripts/**/*.ts"],
        extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
        rules: {
            // the library wraps arbitrary JSON data, so any is often the honest type
            "@typescript-eslint/no-explicit-any": "warn",
            "@typescript-eslint/no-unsafe-argument": "off",
            "@typescript-eslint/no-unsafe-assignment": "off",
            "@typescript-eslint/no-unsafe-call": "off",
            "@typescript-eslint/no-unsafe-member-access": "off",
            "@typescript-eslint/no-unsafe-return": "off",
            // unions like `ChangesObject | any` document what is expected, even though any absorbs them
            "@typescript-eslint/no-redundant-type-constituents": "off",
            // store methods are async without awaiting, so that errors always surface as rejected promises
            "@typescript-eslint/require-await": "off",
            "@typescript-eslint/no-floating-promises": ["error", {
                allowForKnownSafeCalls: [{
                    from: "package",
                    package: "node:test",
                    name: ["describe", "it", "before", "beforeEach", "after", "afterEach"],
                }],
            }],
        },
    },
);
