import { defineConfig } from "vite-plus";
import { readAurralTokens } from "./frontend/scripts/ui-token-source.mts";

const tokenSource = await readAurralTokens();
const tokenNames = tokenSource.declarations.map(({ name }) => name);

const testSetup = {
  globalSetup: ".tests/global-setup.ts",
  setupFiles: [".tests/setup-env.ts", ".tests/setup-vitest.ts"],
  restoreMocks: true,
  testTimeout: 60_000,
};

export default defineConfig({
  fmt: {
    ignorePatterns: [".tests/**/*.json", ".tests/fixtures/**", ".macroscope/ignore.md"],
  },
  staged: {
    "*": "vp check --fix",
  },
  lint: {
    plugins: ["eslint", "oxc", "react", "unicorn", "typescript", "import"],
    jsPlugins: ["./frontend/lint-rules/index.js"],
    categories: { correctness: "error" },
    env: { builtin: true, node: true },
    ignorePatterns: ["docs/**", "**/dist/**"],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-undef": "error",
      "no-unused-vars": [
        "error",
        {
          caughtErrors: "none",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "typescript/no-floating-promises": "error",
      "typescript/no-explicit-any": "error",
      "typescript/switch-exhaustiveness-check": "error",
      "typescript/no-unnecessary-type-assertion": "error",
      "typescript/no-unsafe-type-assertion": "error",
      "typescript/no-redundant-type-constituents": "error",
      "typescript/no-duplicate-type-constituents": "error",
      "typescript/prefer-reduce-type-parameter": "error",
      "max-depth": ["error", 4],
      "no-else-return": "error",
      "no-nested-ternary": "error",
      complexity: ["error", { max: 12 }],
      "typescript/no-unnecessary-condition": "error",
      "typescript/no-non-null-assertion": "error",
      "aurral/no-empty-conditional-spread": "error",
      "aurral/no-chained-type-assertion": "error",
      "typescript/ban-ts-comment": [
        "error",
        { "ts-expect-error": true, "ts-ignore": true, "ts-nocheck": true },
      ],
      "no-case-declarations": "error",
      "no-fallthrough": "error",
      "no-prototype-builtins": "error",
      "no-redeclare": "error",
      "no-regex-spaces": "error",
      "react/display-name": "error",
      "typescript/await-thenable": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-misused-spread": "off",
      "typescript/no-this-alias": "off",
      "typescript/no-useless-default-assignment": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "unicorn/no-invalid-fetch-options": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-useless-fallback-in-spread": "off",
      "unicorn/no-useless-spread": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
    },
    overrides: [
      {
        files: ["frontend/public/**/*.js", "web/*.js"],
        env: { browser: true },
      },
      {
        files: ["frontend/src/**/*.ts", "frontend/src/**/*.tsx"],
        env: { browser: true, node: false },
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "@untitledui/icons",
                  message:
                    "Import icons from frontend/src/components/icons.tsx so Aurral's icon wrappers and stroke width stay consistent.",
                },
              ],
              patterns: [
                {
                  group: ["**/backend/routes/api.ts", "**/backend/routes/api"],
                  message:
                    "Do not import the root api router type in the frontend. Use a per-feature hc client in frontend/src/utils/api/clients/.",
                },
                {
                  group: ["**/backend/**"],
                  allowTypeImports: true,
                  message: "Frontend code may only use type-only imports from backend/.",
                },
                {
                  group: ["**/hub/**"],
                  message: "Frontend code must not import from hub/.",
                },
              ],
            },
          ],
          "typescript/no-floating-promises": "off",
          "no-empty": ["error", { allowEmptyCatch: true }],
          "preserve-caught-error": "error",
          "react/unsupported-syntax": "warn",
          "react/rules-of-hooks": "error",
          "react/exhaustive-deps": "error",
          "react/jsx-key": "error",
          "react/jsx-no-duplicate-props": "error",
          "react/jsx-no-undef": "error",
          "react/no-children-prop": "error",
          "react/no-danger-with-children": "error",
          "react/no-direct-mutation-state": "error",
          "react/no-string-refs": "error",
          "react/no-unescaped-entities": "error",
          "react/no-unknown-property": "error",
          "react/jsx-no-comment-textnodes": "error",
          "react/require-render-return": "error",
          "react/immutability": "error",
          "react/incompatible-library": "off",
          "react/preserve-manual-memoization": "off",
          "react/purity": "error",
          "react/refs": "error",
          "react/set-state-in-effect": "error",
          "aurral/no-hard-coded-style-color": ["error", { tokenNames }],
          "aurral/no-undefined-style-token": ["error", { tokenNames }],
          "aurral/no-backdrop-blur-style": "error",
          "aurral/shared-control-patterns": "error",
          "aurral/shared-widgets": "error",
          "aurral/no-native-tooltip": "error",
        },
      },
      {
        files: ["frontend/src/components/icons.tsx"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**/backend/**"],
                  allowTypeImports: true,
                  message: "Frontend code may only use type-only imports from backend/.",
                },
                {
                  group: ["**/hub/**"],
                  message: "Frontend code must not import from hub/.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["frontend/src/components/Tabs.tsx", "frontend/src/components/LibraryItemMenu.tsx"],
        rules: { "aurral/shared-widgets": "off" },
      },
      {
        files: ["frontend/src/**/*.tsx"],
        rules: { "aurral/single-main": "error" },
      },
      {
        files: [
          "frontend/src/components/Layout.tsx",
          "frontend/src/pages/Login.tsx",
          "frontend/src/pages/PairPage.tsx",
          "frontend/src/pages/SsoComplete.tsx",
          "frontend/src/hosted/screens.tsx",
        ],
        rules: { "aurral/single-main": "off" },
      },
      {
        files: ["backend/**", "lib/**", "scripts/**", "eden/**", ".tests/**"],
        rules: { "import/extensions": ["error", "always", { ignorePackages: true }] },
      },
      {
        files: [".tests/**", "eden/journeys/**"],
        rules: { "aurral/no-fixed-wait": "error" },
      },
      {
        files: ["backend/**"],
        rules: {
          "aurral/no-direct-metadata-url": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "music-metadata",
                  allowTypeImports: true,
                  message:
                    "Import music-metadata through backend/services/musicMetadata.ts so tag parsing and sanitization stay in one boundary.",
                },
              ],
              patterns: [
                {
                  group: ["**/config/constants.ts", "**/config/constants"],
                  importNames: ["MUSICBRAINZ_API", "DEFAULT_METADATA_BASE_URL"],
                  message:
                    "Call MusicBrainz and AurralBrainz only through backend/services/providers/metadataProvider.ts or backend/services/apiClients/musicbrainzHttp.ts.",
                },
                {
                  group: ["**/hub/**"],
                  message: "Backend code must not import from hub/, which the release image omits.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["backend/services/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "music-metadata",
                  allowTypeImports: true,
                  message:
                    "Import music-metadata through backend/services/musicMetadata.ts so tag parsing and sanitization stay in one boundary.",
                },
              ],
              patterns: [
                {
                  group: ["**/routes/**"],
                  allowTypeImports: true,
                  message:
                    "Services must not import from backend/routes/. Move shared logic into backend/services/.",
                },
                {
                  group: ["**/config/constants.ts", "**/config/constants"],
                  importNames: ["MUSICBRAINZ_API", "DEFAULT_METADATA_BASE_URL"],
                  message:
                    "Call MusicBrainz and AurralBrainz only through backend/services/providers/metadataProvider.ts or backend/services/apiClients/musicbrainzHttp.ts.",
                },
                {
                  group: ["**/hub/**"],
                  message: "Backend code must not import from hub/, which the release image omits.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["backend/services/jobs/groups.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["*"],
                  message:
                    "groups.ts must stay side-effect free and must not import the database or queue modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["lib/**"],
        rules: {
          "aurral/no-direct-metadata-url": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "music-metadata",
                  allowTypeImports: true,
                  message:
                    "Import music-metadata through backend/services/musicMetadata.ts so tag parsing and sanitization stay in one boundary.",
                },
              ],
              patterns: [
                {
                  group: ["**/frontend/**"],
                  message: "lib/ is shared code and must not import from frontend/.",
                },
                {
                  group: ["**/backend/**"],
                  allowTypeImports: true,
                  message: "lib/ is shared code and must not runtime-import from backend/.",
                },
                {
                  group: ["**/hub/**"],
                  message: "lib/ is shared code and must not import from hub/.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["hub/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**/backend/**", "**/frontend/**"],
                  message:
                    "hub/ is a standalone Worker and must not import from backend/ or frontend/.",
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "backend/config/constants.ts",
          "backend/services/apiClients/musicbrainzHttp.ts",
          "backend/services/providers/metadataProvider.ts",
          "backend/services/spotify/spotifyConfig.ts",
        ],
        rules: { "aurral/no-direct-metadata-url": "off" },
      },
      {
        files: [
          "backend/services/musicMetadata.ts",
          "backend/services/apiClients/musicbrainzHttp.ts",
          "backend/services/providers/metadataProvider.ts",
          "backend/services/connect/connectListener.ts",
          "backend/services/shareLinks/shareListener.ts",
          "lib/http.ts",
        ],
        rules: { "no-restricted-imports": "off" },
      },
      {
        files: ["**/*.ts", "**/*.tsx", "**/*.mts"],
        rules: {
          "typescript/no-unsafe-argument": "error",
          "typescript/no-unsafe-assignment": "error",
          "typescript/no-unsafe-call": "error",
          "typescript/no-unsafe-member-access": "error",
          "typescript/no-unsafe-return": "error",
        },
      },
      {
        files: [".tests/**"],
        rules: {
          "aurral/no-chained-type-assertion": "off",
          "typescript/no-unsafe-type-assertion": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          complexity: "off",
          "no-nested-ternary": "off",
          "typescript/no-unnecessary-condition": "off",
          "typescript/no-non-null-assertion": "off",
        },
      },
      {
        files: [
          "backend/services/logger.ts",
          "backend/services/importLists/lastfmStations.ts",
          "backend/services/plexLoginAuth.ts",
        ],
        rules: { "eslint/no-control-regex": "off" },
      },
    ],
  },
  test: {
    projects: [
      {
        test: {
          ...testSetup,
          name: "unit",
          include: [".tests/**/*.test.ts"],
          exclude: [".tests/**/*.int.test.ts"],
        },
      },
      {
        test: {
          ...testSetup,
          name: "integration",
          include: [".tests/**/*.int.test.ts"],
        },
      },
      {
        test: {
          name: "eden",
          include: ["eden/journeys/**/*.eden.test.ts"],
          testTimeout: 300_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
