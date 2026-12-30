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

export const hasRiskyRole = (
  roles: ReadonlyArray<RiskyRoleRef>,
  riskyRoleId: string | null,
): boolean =>
  riskyRoleId !== null
    ? roles.some((role) => role.id === riskyRoleId)
    : roles.some((role) => role.name.trim().toLowerCase() === RISKY_ROLE_NAME);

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
