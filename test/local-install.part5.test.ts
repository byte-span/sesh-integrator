// @slow-test (see docs/development.md, "Test tiers")
// Part 5 of 6 of test/local-install.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(5, () => import("./local-install.test.js"));
