import { normalizeDomain } from "./trust.ts";

export type LinkListAction = "whitelist" | "blacklist";

export const AUTOMOD_ALLOWLIST_MAX = 100;
export const AUTOMOD_KEYWORD_FILTER_MAX = 1000;
export const AUTOMOD_MAX_TARGET_LENGTH = 56;

const URL_CANDIDATE_REGEX =
  /https?:\/\/[^\s<>()]+|discord(?:app)?\.(?:gg|com\/invite)\/[a-zA-Z0-9-]+|(?:^|[\s(<])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s<>()]*/gi;

const TRAILING_PUNCTUATION_REGEX = /[.,!?;:)\]>'"`]+$/;
const INVITE_PATH_REGEX = /^(discord\.gg|discord\.com\/invite|discordapp\.com\/invite)\/([a-z0-9-]+)/i;

export const normalizeLinkTarget = (raw: string): string => {
  const cleaned = raw.trim().replace(/^[<(]+/, "").replace(TRAILING_PUNCTUATION_REGEX, "");
  if (cleaned.length === 0) return "";

  const withoutProtocol = cleaned.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  const inviteMatch = INVITE_PATH_REGEX.exec(withoutProtocol);
  if (inviteMatch?.[1] && inviteMatch[2]) {
    const normalizedInvite = `${inviteMatch[1].toLowerCase()}/${inviteMatch[2].toLowerCase()}`;
    return normalizedInvite.length <= AUTOMOD_MAX_TARGET_LENGTH ? normalizedInvite : "";
  }

  try {
    const withProtocol = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    const parsed = new URL(withProtocol);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!host.includes(".") || host.length > AUTOMOD_MAX_TARGET_LENGTH) {
      return "";
    }
    return host;
  } catch {
    const fallback = normalizeDomain(cleaned);
    if (!fallback.includes(".") || fallback.length > AUTOMOD_MAX_TARGET_LENGTH) {
      return "";
    }
    return fallback;
  }
};

export const extractLinkTargets = (
  content: string,
  embedUrls: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const results: Array<string> = [];

  const addCandidate = (raw: string) => {
    const normalized = normalizeLinkTarget(raw);
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  };

  for (const match of content.matchAll(URL_CANDIDATE_REGEX)) {
    const candidate = match[0];
    if (candidate) {
      addCandidate(candidate);
    }
  }

  for (const url of embedUrls) {
    addCandidate(url);
  }

  return results;
};

export const formatAutoModPattern = (target: string): string => `*${target}*`;

export const buildAllowListPatterns = (allowedDomains: ReadonlyArray<string>): Array<string> =>
  allowedDomains
    .values()
    .map(normalizeLinkTarget)
    .filter((target) => target.length > 0 && target.length <= AUTOMOD_MAX_TARGET_LENGTH)
    .take(AUTOMOD_ALLOWLIST_MAX)
    .map(formatAutoModPattern)
    .toArray();

export const mergeAllowListOnSync = (input: {
  readonly existingAllowList: ReadonlyArray<string>;
  readonly existingKeywordFilter: ReadonlyArray<string>;
  readonly configuredDomains: ReadonlyArray<string>;
}): Array<string> => {
  const blockedLower = new Set(input.existingKeywordFilter.map((entry) => entry.toLowerCase()));
  const seen = new Set<string>();
  const merged: Array<string> = [];

  const pushIfAllowed = (pattern: string) => {
    const key = pattern.toLowerCase();
    if (blockedLower.has(key) || seen.has(key) || merged.length >= AUTOMOD_ALLOWLIST_MAX) {
      return;
    }
    seen.add(key);
    merged.push(pattern);
  };

  for (const existing of input.existingAllowList) {
    pushIfAllowed(existing);
  }

  for (const configured of buildAllowListPatterns(input.configuredDomains)) {
    pushIfAllowed(configured);
  }

  return merged;
};

export interface ApplyLinkListResult {
  readonly allowList: Array<string>;
  readonly keywordFilter: Array<string>;
  readonly applied: ReadonlyArray<string>;
  readonly alreadySet: ReadonlyArray<string>;
  readonly limitReached: boolean;
  readonly changed: boolean;
}

export const applyLinkListAction = (input: {
  readonly allowList: ReadonlyArray<string>;
  readonly keywordFilter: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly action: LinkListAction;
}): ApplyLinkListResult => {
  const allowList = [...input.allowList];
  const keywordFilter = [...input.keywordFilter];
  const applied: Array<string> = [];
  const alreadySet: Array<string> = [];
  let limitReached = false;
  let changed = false;

  const removeIgnoreCase = (list: Array<string>, pattern: string): boolean => {
    const targetLower = pattern.toLowerCase();
    let removed = false;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.toLowerCase() === targetLower) {
        list.splice(i, 1);
        removed = true;
      }
    }
    return removed;
  };

  const hasIgnoreCase = (list: ReadonlyArray<string>, pattern: string): boolean => {
    const targetLower = pattern.toLowerCase();
    return list.some((entry) => entry.toLowerCase() === targetLower);
  };

  for (const rawTarget of input.targets) {
    const normalized = normalizeLinkTarget(rawTarget);
    if (normalized.length === 0) continue;
    const pattern = formatAutoModPattern(normalized);

    if (input.action === "whitelist") {
      if (removeIgnoreCase(keywordFilter, pattern)) {
        changed = true;
      }
      if (hasIgnoreCase(allowList, pattern)) {
        alreadySet.push(normalized);
      } else if (allowList.length >= AUTOMOD_ALLOWLIST_MAX) {
        limitReached = true;
      } else {
        allowList.push(pattern);
        applied.push(normalized);
        changed = true;
      }
    } else {
      if (removeIgnoreCase(allowList, pattern)) {
        changed = true;
      }
      if (hasIgnoreCase(keywordFilter, pattern)) {
        alreadySet.push(normalized);
      } else if (keywordFilter.length >= AUTOMOD_KEYWORD_FILTER_MAX) {
        limitReached = true;
      } else {
        keywordFilter.push(pattern);
        applied.push(normalized);
        changed = true;
      }
    }
  }

  return {
    allowList,
    keywordFilter,
    applied,
    alreadySet,
    limitReached,
    changed,
  };
};
