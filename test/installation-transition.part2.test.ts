// @slow-test (see docs/development.md, "Test tiers")
// Part 2 of 3 of test/installation-transition.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(2, () => import("./installation-transition.test.js"));
