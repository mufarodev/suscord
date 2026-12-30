import { describe, expect, test } from "bun:test";
import {
  DEFAULT_ALLOWED_DOMAINS,
  evaluateTrust,
  shouldFetchMessageCount,
  type TrustEvaluationInput,
  type TrustPolicy,
} from "../src/domain/trust.ts";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

const basePolicy: TrustPolicy = {
  trustedRoleId: "role-trusted",
  revokedRoleId: "role-revoked",
  logChannelId: "chan-log",
  bypassRoleIds: ["role-patron"],
  minAccountAgeDays: 30,
  minServerTenureDays: 7,
  rejoinExtraTenureDays: 7,
  minMessages: 25,
  trustServerBoosters: true,
  minBoosterAccountAgeDays: 7,
  autoModEnabled: true,
  allowedDomains: DEFAULT_ALLOWED_DOMAINS,
  presetAvatarHashes: [],
  ocrEnabled: true,
  ocrTimeoutMinutes: 60,
  ocrScanTrustedMembers: true,
  riskyMessageDeleteEnabled: true,
  riskyRoleId: null,
};

const baseInput = (overrides: Partial<TrustEvaluationInput> = {}): TrustEvaluationInput => ({
  policy: basePolicy,
  accountCreatedAtMs: NOW - 120 * DAY_MS,
  joinedServerAtMs: NOW - 14 * DAY_MS,
  messageCount: 40,
  isServerBooster: false,
  isPendingScreening: false,
  isTimedOut: false,
  isAutomodQuarantined: false,
  didRejoin: false,
  roleIds: [],
  nowMs: NOW,
  ...overrides,
});

describe("evaluateTrust (stateless deterministic)", () => {
  test("grants trust when account age, server tenure, and message count meet thresholds", () => {
    const result = evaluateTrust(baseInput());
    expect(result.isTrusted).toBe(true);
    expect(result.matchedRule).toBe("account_tenure_and_messages");
    expect(result.nextEligibleAtMs).toBeNull();
  });

  test("blocks member when message count is below minMessages", () => {
    const result = evaluateTrust(baseInput({ messageCount: 10 }));
    expect(result.isTrusted).toBe(false);
    expect(result.missingRequirements).toEqual(["Server messages: 10/25"]);
  });

  test("skips message count requirement when minMessages is 0", () => {
    const result = evaluateTrust(
      baseInput({
        policy: { ...basePolicy, minMessages: 0 },
        messageCount: null,
      }),
    );
    expect(result.isTrusted).toBe(true);
    expect(result.matchedRule).toBe("account_tenure_and_messages");
  });

  test("shouldFetchMessageCount only returns true after account age & tenure pass", () => {
    expect(
      shouldFetchMessageCount({
        ...baseInput({ accountCreatedAtMs: NOW - 2 * DAY_MS }),
      }),
    ).toBe(false);

    expect(
      shouldFetchMessageCount({
        ...baseInput({ roleIds: ["role-patron"] }),
      }),
    ).toBe(false);

    expect(shouldFetchMessageCount(baseInput())).toBe(true);
  });

  test("blocks fresh alt account and calculates exact nextEligibleAtMs", () => {
    const accountCreatedAtMs = NOW - 2 * DAY_MS;
    const joinedServerAtMs = NOW - 1 * DAY_MS;

    const result = evaluateTrust(
      baseInput({
        accountCreatedAtMs,
        joinedServerAtMs,
        messageCount: null,
      }),
    );

    expect(result.isTrusted).toBe(false);
    expect(result.nextEligibleAtMs).toBe(accountCreatedAtMs + 30 * DAY_MS);
  });

  test("adds extra tenure cooldown when member left and rejoined (DidRejoin)", () => {
    const result = evaluateTrust(
      baseInput({
        joinedServerAtMs: NOW - 10 * DAY_MS,
        didRejoin: true,
      }),
    );

    expect(result.isTrusted).toBe(false);
    expect(result.factors.requiredTenureDays).toBe(14);
    expect(result.nextEligibleAtMs).toBe(NOW + 4 * DAY_MS);
  });

  test("disqualifies revoked role, pending screening, timeout, or AutoMod quarantine", () => {
    expect(evaluateTrust(baseInput({ roleIds: ["role-revoked"] })).isTrusted).toBe(false);
    expect(evaluateTrust(baseInput({ isPendingScreening: true })).isTrusted).toBe(false);
    expect(evaluateTrust(baseInput({ isTimedOut: true })).isTrusted).toBe(false);
    expect(evaluateTrust(baseInput({ isAutomodQuarantined: true })).isTrusted).toBe(false);
  });

  test("fast-tracks server booster with account >= 7d without needing messages", () => {
    const result = evaluateTrust(
      baseInput({
        accountCreatedAtMs: NOW - 10 * DAY_MS,
        joinedServerAtMs: NOW - 1 * DAY_MS,
        messageCount: 0,
        isServerBooster: true,
      }),
    );

    expect(result.isTrusted).toBe(true);
    expect(result.matchedRule).toBe("server_booster");
  });

  test("trusts members holding a configured bypass role", () => {
    const result = evaluateTrust(
      baseInput({
        accountCreatedAtMs: NOW - 1 * DAY_MS,
        joinedServerAtMs: NOW,
        messageCount: 0,
        roleIds: ["role-patron"],
      }),
    );

    expect(result.isTrusted).toBe(true);
    expect(result.matchedRule).toBe("bypass_role");
  });
});
