// harness-test-tier: fast
import { it, expect } from "vitest";
import { MOTION_DURATION, MOTION_EASE } from "../src/renderer/motion-tokens.ts";

it("pins the current per-tier motion token values and bounds", () => {
  expect(MOTION_DURATION).toEqual({
    overlayRise: 0.3,
    overlayFall: 0.18,
    drawerSlide: 0.38,
    focusScrim: 0.35,
    focusGrow: 0.42,
    entryRise: 0.26,
    entryStagger: 0.04,
    entryMaxDelay: 0.16,
    controlSlide: 0.18,
    reducedFade: 0.1,
  });
  expect(MOTION_EASE).toEqual({ out: "easeOut", in: "easeIn", panel: [0.2, 0.85, 0.25, 1] });
  expect(MOTION_DURATION.entryRise).toBeGreaterThanOrEqual(0.24);
  expect(MOTION_DURATION.entryRise).toBeLessThanOrEqual(0.3);
  expect(MOTION_DURATION.entryRise + MOTION_DURATION.entryMaxDelay).toBeLessThanOrEqual(0.45);
});
