import { describe, it, expect } from "vitest";
import { APPLIED, applyFailed, applyPartial, applyUncertain, combineOutcomes } from "./apply-outcome.js";

describe("combineOutcomes", () => {
  it("is applied only when every part is", () => {
    expect(combineOutcomes([APPLIED, APPLIED])).toEqual(APPLIED);
    expect(combineOutcomes([APPLIED, applyUncertain("could not say")]).status).toBe("uncertain");
  });

  it("calls a failure beside something that landed a `partial`", () => {
    expect(combineOutcomes([APPLIED, applyFailed("disk full")]).status).toBe("partial");
    expect(combineOutcomes([applyPartial("half"), APPLIED]).status).toBe("partial");
  });

  it("calls a failure beside an UNCERTAIN an `uncertain`, never a `failed`", () => {
    expect(combineOutcomes([applyFailed("disk full"), applyUncertain("could not say")]).status)
      .toBe("uncertain");
  });

  it("is applied for an empty group, which a caller with no writes must not fold in", () => {
    expect(combineOutcomes([])).toEqual(APPLIED);
    expect(combineOutcomes([applyFailed("disk full"), combineOutcomes([])]).status).toBe("partial");
  });

  it("carries every part's detail, so the caller can say which half landed", () => {
    const combined = combineOutcomes([applyFailed("the email did not save"), APPLIED]);
    expect(combined.detail).toContain("the email did not save");
  });
});
