import {
  UpdateUserProfileInputSchema,
  type UpdateUserProfileInput,
  type UserProfile,
} from "@agent-meal/protocol";
import {
  runInOptionalTx,
  type AuditRepository,
  type Clock,
  type IdGenerator,
  type ProfileRepository,
  type TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

const DEFAULT_PROFILE_ID = "default";

export class ProfileService {
  constructor(
    private readonly repo: ProfileRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  async get(): Promise<UserProfile> {
    const existing = await this.repo.get();
    if (existing) {
      return existing;
    }
    const nowIso = this.clock.now().toISOString();
    const initial: UserProfile = {
      id: DEFAULT_PROFILE_ID,
      allergens: [],
      dislikes: [],
      tastes: [],
      defaultServings: 2,
      appliances: [],
      pantryStaples: [],
      defaultMaxPrepMinutes: 30,
      onboardingCompletedAt: null,
      updatedAt: nowIso,
    };
    return this.repo.save(initial);
  }

  async update(rawInput: UpdateUserProfileInput): Promise<UserProfile> {
    const input = UpdateUserProfileInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, async () => {
      const existing = await this.get();

      let nextOnboardingCompletedAt = existing.onboardingCompletedAt ?? null;
      if (input.completeOnboarding === true) {
        nextOnboardingCompletedAt = existing.onboardingCompletedAt ?? nowIso;
      } else if (input.completeOnboarding === false) {
        nextOnboardingCompletedAt = null;
      }

      const next: UserProfile = {
        ...existing,
        allergens: input.allergens ?? existing.allergens,
        dislikes: input.dislikes ?? existing.dislikes,
        tastes: input.tastes ?? existing.tastes,
        defaultServings: input.defaultServings ?? existing.defaultServings,
        appliances: input.appliances ?? existing.appliances,
        pantryStaples: input.pantryStaples ?? existing.pantryStaples,
        defaultMaxPrepMinutes:
          input.defaultMaxPrepMinutes !== undefined
            ? input.defaultMaxPrepMinutes
            : existing.defaultMaxPrepMinutes,
        onboardingCompletedAt: nextOnboardingCompletedAt,
        updatedAt: nowIso,
      };

      const saved = await this.repo.save(next);

      const allergensChanged =
        JSON.stringify(existing.allergens) !== JSON.stringify(saved.allergens);
      const dislikesChanged =
        JSON.stringify(existing.dislikes) !== JSON.stringify(saved.dislikes);

      if (allergensChanged || dislikesChanged) {
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "profile.safety_constraints_updated",
          actor: "user",
          entityType: "UserProfile",
          entityId: saved.id,
          payload: redact({
            previousAllergens: existing.allergens,
            nextAllergens: saved.allergens,
            previousDislikes: existing.dislikes,
            nextDislikes: saved.dislikes,
          }),
          createdAt: nowIso,
        });
      }

      const onboardingJustCompleted =
        (existing.onboardingCompletedAt ?? null) === null &&
        saved.onboardingCompletedAt !== null;
      if (onboardingJustCompleted) {
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "profile.onboarding_completed",
          actor: "user",
          entityType: "UserProfile",
          entityId: saved.id,
          payload: redact({
            allergenCount: saved.allergens.length,
            dislikeCount: saved.dislikes.length,
            applianceCount: saved.appliances.length,
            pantryStapleCount: saved.pantryStaples.filter((s) => s.available)
              .length,
            defaultServings: saved.defaultServings,
          }),
          createdAt: nowIso,
        });
      }

      return saved;
    });
  }
}
