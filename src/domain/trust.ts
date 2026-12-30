export const DEFAULT_ALLOWED_DOMAINS: ReadonlyArray<string> = [
  "github.com",
  "youtube.com",
  "youtu.be",
  "tenor.com",
  "giphy.com",
];

export interface TrustPolicy {
  readonly trustedRoleId: string;
  readonly revokedRoleId: string | null;
  readonly logChannelId: string | null;
  readonly bypassRoleIds: ReadonlyArray<string>;
  readonly minAccountAgeDays: number;
  readonly minServerTenureDays: number;
  readonly rejoinExtraTenureDays: number;
  readonly minMessages: number;
  readonly trustServerBoosters: boolean;
  readonly minBoosterAccountAgeDays: number;
  readonly autoModEnabled: boolean;
  readonly allowedDomains: ReadonlyArray<string>;
  readonly presetAvatarHashes: ReadonlyArray<string>;
  readonly ocrEnabled: boolean;
  readonly ocrTimeoutMinutes: number;
  readonly ocrScanTrustedMembers: boolean;
  readonly riskyMessageDeleteEnabled: boolean;
  readonly riskyRoleId: string | null;
}

export interface TrustEvaluationInput {
  readonly policy: TrustPolicy;
  readonly accountCreatedAtMs: number;
  readonly joinedServerAtMs: number | null;
  readonly messageCount: number | null;
  readonly isServerBooster: boolean;
  readonly isPendingScreening: boolean;
  readonly isTimedOut: boolean;
  readonly isAutomodQuarantined: boolean;
  readonly didRejoin: boolean;
  readonly roleIds: ReadonlyArray<string>;
  readonly nowMs: number;
}

export interface TrustFactorSnapshot {
  readonly accountAgeDays: number;
  readonly serverTenureDays: number;
  readonly requiredTenureDays: number;
  readonly messageCount: number | null;
  readonly isServerBooster: boolean;
  readonly didRejoin: boolean;
  readonly hasBypassRole: boolean;
  readonly hasRevokedRole: boolean;
}

export type TrustRuleMatch =
  | "bypass_role"
  | "server_booster"
  | "account_tenure_and_messages"
  | null;

export interface TrustEvaluation {
  readonly isTrusted: boolean;
  readonly matchedRule: TrustRuleMatch;
  readonly reason: string;
  readonly disqualifiers: ReadonlyArray<string>;
  readonly missingRequirements: ReadonlyArray<string>;
  readonly nextEligibleAtMs: number | null;
  readonly factors: TrustFactorSnapshot;
}

const MS_PER_DAY = 86_400_000;

export const normalizeDomain = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");

export const shouldFetchMessageCount = (
  input: Omit<TrustEvaluationInput, "messageCount">,
): boolean => {
  if (input.policy.minMessages <= 0) return false;
  const preCheck = evaluateTrust({ ...input, messageCount: input.policy.minMessages });
  return preCheck.isTrusted && preCheck.matchedRule === "account_tenure_and_messages";
};

export const evaluateTrust = (input: TrustEvaluationInput): TrustEvaluation => {
  const {
    policy,
    accountCreatedAtMs,
    joinedServerAtMs,
    messageCount,
    isServerBooster,
    isPendingScreening,
    isTimedOut,
    isAutomodQuarantined,
    didRejoin,
    roleIds,
    nowMs,
  } = input;

  const accountAgeDays = Math.max(0, (nowMs - accountCreatedAtMs) / MS_PER_DAY);
  const serverTenureDays =
    joinedServerAtMs === null ? 0 : Math.max(0, (nowMs - joinedServerAtMs) / MS_PER_DAY);
  const requiredTenureDays =
    policy.minServerTenureDays + (didRejoin ? policy.rejoinExtraTenureDays : 0);

  const roleSet = new Set(roleIds);
  const hasRevokedRole = policy.revokedRoleId !== null && roleSet.has(policy.revokedRoleId);
  const hasBypassRole = policy.bypassRoleIds.some((id) => roleSet.has(id));

  const factors: TrustFactorSnapshot = {
    accountAgeDays: Math.floor(accountAgeDays),
    serverTenureDays: Math.floor(serverTenureDays),
    requiredTenureDays,
    messageCount,
    isServerBooster,
    didRejoin,
    hasBypassRole,
    hasRevokedRole,
  };

  const disqualifiers: Array<string> = [];
  if (hasRevokedRole) {
    disqualifiers.push("Holds the Trust Revoked role");
  }
  if (isPendingScreening) {
    disqualifiers.push("Has not completed server membership screening");
  }
  if (isTimedOut) {
    disqualifiers.push("Currently timed out");
  }
  if (isAutomodQuarantined) {
    disqualifiers.push("Profile is quarantined by Discord AutoMod");
  }

  if (disqualifiers.length > 0) {
    return {
      isTrusted: false,
      matchedRule: null,
      reason: disqualifiers.join("; "),
      disqualifiers,
      missingRequirements: [],
      nextEligibleAtMs: null,
      factors,
    };
  }

  if (hasBypassRole) {
    return {
      isTrusted: true,
      matchedRule: "bypass_role",
      reason: "Holds a configured trusted bypass role",
      disqualifiers: [],
      missingRequirements: [],
      nextEligibleAtMs: null,
      factors,
    };
  }

  if (
    policy.trustServerBoosters &&
    isServerBooster &&
    accountAgeDays >= policy.minBoosterAccountAgeDays
  ) {
    return {
      isTrusted: true,
      matchedRule: "server_booster",
      reason: `Server Booster with account ≥ ${policy.minBoosterAccountAgeDays} days old`,
      disqualifiers: [],
      missingRequirements: [],
      nextEligibleAtMs: null,
      factors,
    };
  }

  const missingRequirements: Array<string> = [];
  const eligibleTimestamps: Array<number> = [];

  if (accountAgeDays < policy.minAccountAgeDays) {
    missingRequirements.push(
      `Account age: ${Math.floor(accountAgeDays)}/${policy.minAccountAgeDays} days`,
    );
    eligibleTimestamps.push(accountCreatedAtMs + policy.minAccountAgeDays * MS_PER_DAY);
  }

  if (joinedServerAtMs === null) {
    missingRequirements.push("Server join timestamp unavailable");
  } else if (serverTenureDays < requiredTenureDays) {
    missingRequirements.push(
      didRejoin
        ? `Server tenure: ${Math.floor(serverTenureDays)}/${requiredTenureDays} days (includes +${policy.rejoinExtraTenureDays}d rejoin cooldown)`
        : `Server tenure: ${Math.floor(serverTenureDays)}/${requiredTenureDays} days`,
    );
    eligibleTimestamps.push(joinedServerAtMs + requiredTenureDays * MS_PER_DAY);
  }

  if (policy.minMessages > 0) {
    if (messageCount === null) {
      missingRequirements.push(`Server messages: pending check (requires ${policy.minMessages})`);
    } else if (messageCount < policy.minMessages) {
      missingRequirements.push(`Server messages: ${messageCount}/${policy.minMessages}`);
    }
  }

  if (missingRequirements.length === 0) {
    return {
      isTrusted: true,
      matchedRule: "account_tenure_and_messages",
      reason:
        policy.minMessages > 0
          ? `Account ≥ ${policy.minAccountAgeDays}d, tenure ≥ ${requiredTenureDays}d, and messages ≥ ${policy.minMessages}`
          : `Account ≥ ${policy.minAccountAgeDays}d and server tenure ≥ ${requiredTenureDays}d`,
      disqualifiers: [],
      missingRequirements: [],
      nextEligibleAtMs: null,
      factors,
    };
  }

  let nextEligibleAtMs =
    joinedServerAtMs === null
      ? null
      : eligibleTimestamps.length > 0
        ? Math.max(...eligibleTimestamps)
        : null;

  if (policy.trustServerBoosters && isServerBooster) {
    const boosterEligibleAt = accountCreatedAtMs + policy.minBoosterAccountAgeDays * MS_PER_DAY;
    nextEligibleAtMs =
      nextEligibleAtMs === null ? boosterEligibleAt : Math.min(nextEligibleAtMs, boosterEligibleAt);
  }

  return {
    isTrusted: false,
    matchedRule: null,
    reason: `Missing ${missingRequirements.length} requirement(s)`,
    disqualifiers: [],
    missingRequirements,
    nextEligibleAtMs,
    factors,
  };
};
