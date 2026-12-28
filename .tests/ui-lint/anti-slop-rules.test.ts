import { test } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { noEmptyConditionalSpread } from "../../frontend/lint-rules/anti-slop-rules.js";
import { noDirectMetadataUrl } from "../../frontend/lint-rules/metadata-url-rule.js";

const tester = new RuleTester({ languageOptions: { sourceType: "module" } });

test("conditional spreads with an empty branch become `cond && { ... }`", () => {
  const fixes = [
    ["({ ...(a ? { b } : {}) });", "({ ...(a && { b }) });"],
    ["({ ...(a || c ? { b } : {}) });", "({ ...((a || c) && { b }) });"],
    ["({ ...(a ?? c ? { b } : {}) });", "({ ...((a ?? c) && { b }) });"],
    ["({ ...(a && c ? { b } : {}) });", "({ ...(a && c && { b }) });"],
    ["({ ...(a ? {} : { b }) });", "({ ...(!a && { b }) });"],
    ["({ ...(a.b() ? {} : { b }) });", "({ ...(!a.b() && { b }) });"],
    ["({ ...(a === null ? {} : { b }) });", "({ ...(a !== null && { b }) });"],
    ["({ ...(a != null ? {} : { b }) });", "({ ...(a == null && { b }) });"],
    ["({ ...((a || b) === c ? {} : { d }) });", "({ ...((a || b) !== c && { d }) });"],
    ["({ ...(a === (b && c) ? {} : { d }) });", "({ ...(a !== (b && c) && { d }) });"],
    ["({ ...(a === (b ?? c) ? {} : { d }) });", "({ ...(a !== (b ?? c) && { d }) });"],
    ["({ ...(a > 1 ? {} : { b }) });", "({ ...(!(a > 1) && { b }) });"],
    ["({ ...(a ? (c ? d : e) : {}) });", "({ ...(a && (c ? d : e)) });"],
  ] as const;
  tester.run(
    "aurral/no-empty-conditional-spread",
    noEmptyConditionalSpread as Parameters<typeof tester.run>[1],
    {
      valid: [
        { code: "({ ...(a ? { b } : { c }) });" },
        { code: "[...(a ? [b] : [])];" },
        { code: "f(...(a ? [b] : []));" },
      ],
      invalid: fixes.map(([code, output]) => ({
        code,
        output,
        errors: [{ messageId: "emptySpread" }],
      })),
    },
  );
});

test("rejects direct AurralBrainz and MusicBrainz API URLs outside metadata boundaries", () => {
  tester.run(
    "aurral/no-direct-metadata-url",
    noDirectMetadataUrl as Parameters<typeof tester.run>[1],
    {
      valid: [
        { code: 'const link = "https://musicbrainz.org/artist/1234";' },
        { code: 'const ext = "https://musicbrainz.org/doc/jspf#playlist";' },
      ],
      invalid: [
        {
          code: 'fetch("https://data.aurral.org/v1/artist/1234");',
          errors: [{ messageId: "directUrl" }],
        },
        {
          code: "fetch(`https://musicbrainz.org/ws/2/artist/${id}`);",
          errors: [{ messageId: "directUrl" }],
        },
      ],
    },
  );
});
