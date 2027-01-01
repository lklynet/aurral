import { test } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { noFixedWait } from "../../frontend/lint-rules/fixed-wait-rule.js";

const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
const errors = [{ messageId: "fixedWait" }];

test("tests wait for events and conditions, not for a fixed time", () => {
  tester.run("aurral/no-fixed-wait", noFixedWait as Parameters<typeof tester.run>[1], {
    valid: [
      { code: "await new Promise((resolve) => server.once('ready', resolve));" },
      { code: "await new Promise((resolve) => setTimeout(resolve, 0));" },
      { code: "while (busy()) await new Promise((resolve) => setTimeout(resolve, 20));" },
      {
        code: "await new Promise((_, reject) => { setTimeout(() => reject(new Error('late')), 50); });",
      },
      { code: "setTimeout(() => controller.abort(), 40);" },
      {
        code: `import { setTimeout as delay } from "node:timers/promises";
for (let i = 0; i < 9 && !done(); i++) { await delay(20); }`,
      },
    ],
    invalid: [
      { code: "await new Promise((resolve) => setTimeout(resolve, 50));", errors },
      {
        code: "await new Promise(function (done) { setTimeout(done, 50); });",
        errors,
      },
      { code: "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));", errors },
      {
        code: 'import { setTimeout as delay } from "node:timers/promises";\nawait delay(50);',
        errors,
      },
      {
        code: "while (next()) { queue(async () => { await new Promise((r) => setTimeout(r, 50)); }); }",
        errors,
      },
    ],
  });
});
