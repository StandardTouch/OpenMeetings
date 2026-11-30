import { describe, expect, it } from "vitest";
import { type AdmissionProbe, judgeAdmission } from "./admission";

function probe(overrides: Partial<AdmissionProbe> = {}): AdmissionProbe {
  return {
    waiting: false,
    connecting: false,
    denied: false,
    noResponse: false,
    notFound: false,
    blocked: false,
    selfPresent: false,
    otherParticipantCount: 0,
    inCallControl: false,
    joinButtonVisible: false,
    ...overrides,
  };
}

describe("judgeAdmission", () => {
  it("does not treat other people's tiles as admission", () => {
    const verdict = judgeAdmission(
      probe({ otherParticipantCount: 2, inCallControl: false, selfPresent: false }),
    );
    expect(verdict.status).toBe("pending");
    expect(verdict.reason).toMatch(/bot's own tile/);
  });

  it("stays in the waiting room even if someone else's tile is already rendered", () => {
    expect(
      judgeAdmission(probe({ waiting: true, otherParticipantCount: 2, selfPresent: true })).status,
    ).toBe("waiting");
  });

  it("does not admit while the join button is still on screen", () => {
    expect(
      judgeAdmission(probe({ joinButtonVisible: true, selfPresent: true, inCallControl: true }))
        .status,
    ).toBe("pending");
  });

  it("admits only when the bot's own tile and an in-call control are both visible", () => {
    expect(judgeAdmission(probe({ selfPresent: true, inCallControl: true }))).toMatchObject({
      status: "admitted",
    });
  });

  it("reports a denied, ignored, missing, or blocked meeting", () => {
    expect(judgeAdmission(probe({ denied: true })).status).toBe("denied");
    expect(judgeAdmission(probe({ noResponse: true })).status).toBe("no-response");
    expect(judgeAdmission(probe({ notFound: true })).status).toBe("not-found");
    expect(judgeAdmission(probe({ blocked: true })).status).toBe("blocked");
  });

  it("keeps waiting while the call is still connecting and the bot has no tile", () => {
    expect(judgeAdmission(probe({ connecting: true })).status).toBe("pending");
    expect(
      judgeAdmission(probe({ connecting: true, selfPresent: true, inCallControl: true })).status,
    ).toBe("admitted");
  });
});
