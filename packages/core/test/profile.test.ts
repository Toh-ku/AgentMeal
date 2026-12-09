import { describe, expect, it } from "vitest";
import { ProfileProposeUpdateInputSchema } from "@agent-meal/protocol";
import { ProfileService } from "../src/profile/profile-service.js";
import {
  FakeClock,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryProfileRepository,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("ProfileService onboarding lifecycle", () => {
  it("initializes onboardingCompletedAt as null, completes idempotently with audit event, and supports reset", () => {
    const db = new InMemoryDatabase();
    const profileRepo = new InMemoryProfileRepository(db);
    const auditRepo = new InMemoryAuditRepository(db);
    const clock = new FakeClock("2026-12-09T09:00:00.000Z");
    const ids = new SequentialIdGenerator();

    const service = new ProfileService(profileRepo, auditRepo, clock, ids);

    const initial = service.get();
    expect(initial.onboardingCompletedAt).toBeNull();

    // Updating ordinary fields without completeOnboarding keeps onboarding pending
    clock.set("2026-12-09T09:00:10.000Z");
    const partial = service.update({ defaultServings: 3 });
    expect(partial.defaultServings).toBe(3);
    expect(partial.onboardingCompletedAt).toBeNull();

    // Completing onboarding persists authoritative timestamp and emits audit event
    clock.set("2026-12-09T09:00:30.000Z");
    const completed = service.update({
      allergens: ["花生"],
      appliances: ["空气炸锅"],
      pantryStaples: [{ name: "盐", available: true }],
      completeOnboarding: true,
    });
    expect(completed.onboardingCompletedAt).toBe("2026-12-09T09:00:30.000Z");
    expect(completed.allergens).toEqual(["花生"]);

    const auditAfterComplete = auditRepo.listRecent(20);
    expect(
      auditAfterComplete.filter(
        (e) => e.eventType === "profile.onboarding_completed",
      ),
    ).toHaveLength(1);

    // Repeating completeOnboarding is idempotent: preserves original timestamp & does not duplicate audit
    clock.advanceMinutes(1);
    const repeated = service.update({ completeOnboarding: true });
    expect(repeated.onboardingCompletedAt).toBe("2026-12-09T09:00:30.000Z");
    expect(
      auditRepo
        .listRecent(20)
        .filter((e) => e.eventType === "profile.onboarding_completed"),
    ).toHaveLength(1);

    // Resetting onboarding clears timestamp so the user can replay the guide
    clock.advanceMinutes(1);
    const reset = service.update({ completeOnboarding: false });
    expect(reset.onboardingCompletedAt).toBeNull();
    expect(reset.allergens).toEqual(["花生"]);
  });

  it("does not expose completeOnboarding on agent profile_propose_update schema", () => {
    const parsed = ProfileProposeUpdateInputSchema.parse({
      patch: {
        allergens: ["虾"],
        completeOnboarding: true,
      },
      reason: "用户提到对虾过敏",
    });
    expect("completeOnboarding" in parsed.patch).toBe(false);
  });
});
