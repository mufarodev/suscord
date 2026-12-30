import * as Schema from "effect/Schema";
import { extractLinkTargets } from "./automod.ts";

export interface RiskyRoleRef {
  readonly id: string;
  readonly name: string;
}

export interface RiskyMessageCheckInput {
  readonly content: string;
  readonly attachmentCount: number;
  readonly embedUrls: ReadonlyArray<string>;
  readonly forwardedContents?: ReadonlyArray<string>;
  readonly forwardedAttachmentCount?: number;
  readonly forwardedEmbedUrls?: ReadonlyArray<string>;
  readonly memberRoles: ReadonlyArray<RiskyRoleRef>;
  readonly riskyRoleId: string | null;
}

export interface RiskyMessageCheckResult {
  readonly shouldDelete: boolean;
  readonly hasLink: boolean;
  readonly hasAttachment: boolean;
  readonly hasRiskyRole: boolean;
  readonly links: ReadonlyArray<string>;
}

export const RISKY_ROLE_NAME = "risky";
export const MIN_RISKY_DURATION_MS = 10_000;
export const MAX_RISKY_DURATION_MS = 365 * 86_400_000;

export const findRiskyRole = <T extends RiskyRoleRef>(
  roles: ReadonlyArray<T>,
  riskyRoleId: string | null,
): T | null =>
  riskyRoleId !== null
    ? (roles.find((role) => role.id === riskyRoleId) ?? null)
    : (roles.find((role) => role.name.trim().toLowerCase() === RISKY_ROLE_NAME) ?? null);

export const hasRiskyRole = (
  roles: ReadonlyArray<RiskyRoleRef>,
  riskyRoleId: string | null,
): boolean => findRiskyRole(roles, riskyRoleId) !== null;

export type ParsedRiskyDuration =
  | { readonly ok: true; readonly kind: "permanent" }
  | { readonly ok: true; readonly kind: "temporary"; readonly durationMs: number }
  | { readonly ok: false; readonly error: string };

const DURATION_UNITS_MS = new Map<string, number>([
  ["s", 1_000],
  ["sec", 1_000],
  ["secs", 1_000],
  ["second", 1_000],
  ["seconds", 1_000],
  ["m", 60_000],
  ["min", 60_000],
  ["mins", 60_000],
  ["minute", 60_000],
  ["minutes", 60_000],
  ["h", 3_600_000],
  ["hr", 3_600_000],
  ["hrs", 3_600_000],
  ["hour", 3_600_000],
  ["hours", 3_600_000],
  ["d", 86_400_000],
  ["day", 86_400_000],
  ["days", 86_400_000],
  ["w", 7 * 86_400_000],
  ["wk", 7 * 86_400_000],
  ["wks", 7 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["weeks", 7 * 86_400_000],
]);

const PERMANENT_KEYWORDS = new Set(["permanent", "perm", "forever", "indefinite", "none"]);
const DURATION_SEGMENT_RE = /^\s*(\d+)\s*([a-z]+)/i;

export const parseRiskyDuration = (raw: string): ParsedRiskyDuration => {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: "Duration cannot be empty. Examples: `30m`, `6h`, `7d`, `1d12h`, or `permanent`.",
    };
  }

  if (PERMANENT_KEYWORDS.has(trimmed)) {
    return { ok: true, kind: "permanent" };
  }

  let remaining = trimmed;
  let totalMs = 0;

  while (remaining.length > 0) {
    const match = DURATION_SEGMENT_RE.exec(remaining);
    if (!match) {
      return {
        ok: false,
        error: `Invalid duration \`${raw.trim()}\`. Examples: \`30m\`, \`6h\`, \`7d\`, \`1d12h\`, or \`permanent\`.`,
      };
    }

    const amountStr = match[1];
    const unitStr = match[2];
    if (amountStr === undefined || unitStr === undefined) {
      return {
        ok: false,
        error: `Invalid duration \`${raw.trim()}\`. Examples: \`30m\`, \`6h\`, \`7d\`, \`1d12h\`, or \`permanent\`.`,
      };
    }

    const unitMs = DURATION_UNITS_MS.get(unitStr.toLowerCase());
    if (unitMs === undefined) {
      return {
        ok: false,
        error: `Unknown duration unit \`${unitStr}\`. Use \`s\`, \`m\`, \`h\`, \`d\`, or \`w\`.`,
      };
    }

    const amount = Number.parseInt(amountStr, 10);
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return { ok: false, error: `Invalid duration number \`${amountStr}\`.` };
    }

    const addition = amount * unitMs;
    if (!Number.isSafeInteger(totalMs + addition)) {
      return { ok: false, error: "Duration is too large (maximum is 365 days)." };
    }

    totalMs += addition;
    remaining = remaining.slice(match[0].length).trimStart();
  }

  if (totalMs < MIN_RISKY_DURATION_MS) {
    return { ok: false, error: "Duration must be at least 10 seconds (or use `permanent`)." };
  }

  if (totalMs > MAX_RISKY_DURATION_MS) {
    return { ok: false, error: "Duration cannot exceed 365 days (or use `permanent`)." };
  }

  return { ok: true, kind: "temporary", durationMs: totalMs };
};

export const formatRiskyDuration = (durationMs: number): string => {
  let remainingSeconds = Math.max(0, Math.round(durationMs / 1_000));
  const parts: Array<string> = [];

  const weeks = Math.floor(remainingSeconds / 604_800);
  if (weeks > 0) {
    parts.push(`${weeks}w`);
    remainingSeconds %= 604_800;
  }

  const days = Math.floor(remainingSeconds / 86_400);
  if (days > 0) {
    parts.push(`${days}d`);
    remainingSeconds %= 86_400;
  }

  const hours = Math.floor(remainingSeconds / 3_600);
  if (hours > 0) {
    parts.push(`${hours}h`);
    remainingSeconds %= 3_600;
  }

  const minutes = Math.floor(remainingSeconds / 60);
  if (minutes > 0) {
    parts.push(`${minutes}m`);
    remainingSeconds %= 60;
  }

  if (remainingSeconds > 0 || parts.length === 0) {
    parts.push(`${remainingSeconds}s`);
  }

  return parts.join(" ");
};

export const RiskyExpirationRecordSchema = Schema.Struct({
  guildId: Schema.String,
  userId: Schema.String,
  roleId: Schema.String,
  expiresAtMs: Schema.Number,
  assignedAtMs: Schema.Number,
});

export type RiskyExpirationRecord = typeof RiskyExpirationRecordSchema.Type;

export const RiskyExpirationStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(RiskyExpirationRecordSchema),
});

const decodeStoreJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RiskyExpirationStoreSchema),
);

export const parseRiskyExpirationsJson = (raw: string) => decodeStoreJson(raw);

export const serializeRiskyExpirationsJson = (
  entries: ReadonlyArray<RiskyExpirationRecord>,
): string => `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;

export const checkRiskyMessage = (input: RiskyMessageCheckInput): RiskyMessageCheckResult => {
  const isRisky = hasRiskyRole(input.memberRoles, input.riskyRoleId);
  if (!isRisky) {
    return {
      shouldDelete: false,
      hasLink: false,
      hasAttachment: false,
      hasRiskyRole: false,
      links: [],
    };
  }

  const allContent = [input.content, ...(input.forwardedContents ?? [])].join("\n");
  const allEmbedUrls = [...input.embedUrls, ...(input.forwardedEmbedUrls ?? [])];
  const links = extractLinkTargets(allContent, allEmbedUrls);
  const hasLink = links.length > 0;
  const hasAttachment = input.attachmentCount + (input.forwardedAttachmentCount ?? 0) > 0;

  return {
    shouldDelete: hasLink || hasAttachment,
    hasLink,
    hasAttachment,
    hasRiskyRole: true,
    links,
  };
};
