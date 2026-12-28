// @slow-test (see docs/development.md, "Test tiers")
// Part 3 of 3 of test/local-target-staging.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(3, () => import("./local-target-staging.test.js"));
