import { describe, it, expect } from "vitest";
import { composeReviewMessage } from "./compose-review-body.js";

describe("composeReviewMessage", () => {
  it("names the file in the request and in the reviewer's brief", () => {
    const [request, brief] = composeReviewMessage("docs/plan.md").split("--- review brief");
    expect(request).toContain("docs/plan.md");
    expect(brief.split("--- end brief ---")[0]).toContain("docs/plan.md");
  });
});

describe("composeReviewMessage — the brokered reviewer (docs/220 + docs/261)", () => {
  it("asks for the ROLE and never names a reviewer (docs/261 req 6)", () => {
    const msg = composeReviewMessage("a.ts");
    expect(msg).toContain("shipit agent run --role reviewer --prompt-file -");

    // refused at the edge, so all five must stay out of the generated command.
    for (const flag of ["--agent", "--service", "--billing-mode", "--model", "--effort"]) {
      expect(msg, `role message must not pass ${flag}`).not.toMatch(
        new RegExp(`${flag}\\s+\\S`),
      );
    }
  });

  it("ends the review when the brokered run fails, quoting the reason (planning#571)", () => {
    // The message is hard-wrapped, so these sentences span lines.
    const msg = composeReviewMessage("a.ts").replace(/\s+/g, " ");
    expect(msg).toContain("exits non-zero");
    expect(msg).toContain("that is the end of the review");
    expect(msg).toContain("quote the reason the command printed");
    // No second reviewer of any shape: a review the agent writes about its own
    // work is the bias this feature exists to avoid, and a same-model subagent
    // is exactly that.
    expect(msg).toContain("Do NOT review the file yourself");
    expect(msg).toContain("do NOT substitute another reviewer");
  });
});
