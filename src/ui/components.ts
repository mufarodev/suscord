import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Colors,
  ContainerBuilder,
  type GuildMember,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from "discord.js";
import type { TrustEvaluation, TrustPolicy } from "../domain/trust.ts";

export const CLAIM_TRUST_BUTTON_ID = "suscord:claim-trust";

export const noticeContainer = (accentColor: number, title: string, body: string): ContainerBuilder =>
  new ContainerBuilder()
    .setAccentColor(accentColor)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${title}\n${body}`),
    );

export const logContainer = (input: {
  readonly accentColor: number;
  readonly title: string;
  readonly summary: string;
  readonly fields: ReadonlyArray<readonly [label: string, value: string]>;
  readonly timestampMs: number;
}): ContainerBuilder => {
  const unix = Math.floor(input.timestampMs / 1000);
  const details = input.fields.map(([label, value]) => `**${label}:** ${value}`).join("\n");

  const container = new ContainerBuilder()
    .setAccentColor(input.accentColor)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${input.title}\n${input.summary}`),
    );

  if (details.length > 0) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(details));
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# <t:${unix}:F>`),
  );

  return container;
};

export const trustStatusContainer = (
  member: GuildMember,
  policy: TrustPolicy,
  evaluation: TrustEvaluation,
  outcome: "promoted" | "demoted" | "unchanged",
): ContainerBuilder => {
  const hasRole = member.roles.cache.has(policy.trustedRoleId) || outcome === "promoted";
  const accentColor =
    evaluation.isTrusted || hasRole
      ? Colors.Green
      : evaluation.disqualifiers.length > 0
        ? Colors.Red
        : Colors.Blurple;

  const headline =
    outcome === "promoted"
      ? `You now qualify and have been granted <@&${policy.trustedRoleId}>.\n${evaluation.reason}`
      : evaluation.reason;

  const stats = [
    `**Status:** ${hasRole ? "Trusted" : "Not yet trusted"}`,
    `**Trusted Role:** <@&${policy.trustedRoleId}>`,
    `**Account Age:** ${evaluation.factors.accountAgeDays} / ${policy.minAccountAgeDays} days`,
    `**Server Tenure:** ${evaluation.factors.serverTenureDays} / ${evaluation.factors.requiredTenureDays} days`,
  ];

  if (policy.minMessages > 0) {
    stats.push(
      `**Server Messages:** ${
        evaluation.factors.messageCount !== null
          ? `${evaluation.factors.messageCount} / ${policy.minMessages}`
          : `Index warming up (requires ${policy.minMessages})`
      }`,
    );
  }

  const container = new ContainerBuilder()
    .setAccentColor(accentColor)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### Trust Status — ${member.user.tag}\n${headline}`),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(stats.join("\n")));

  const extraSections: Array<string> = [];

  if (evaluation.disqualifiers.length > 0) {
    extraSections.push(
      `**Disqualifiers**\n${evaluation.disqualifiers.map((d) => `• ${d}`).join("\n")}`,
    );
  }

  if (evaluation.missingRequirements.length > 0) {
    extraSections.push(
      `**Remaining Requirements**\n${evaluation.missingRequirements.map((r) => `• ${r}`).join("\n")}`,
    );
  }

  if (evaluation.nextEligibleAtMs !== null) {
    const unix = Math.floor(evaluation.nextEligibleAtMs / 1000);
    extraSections.push(`**Time Requirement Met:** <t:${unix}:R> (<t:${unix}:f>)`);
  }

  if (extraSections.length > 0) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(extraSections.join("\n\n")));
  }

  return container;
};

export const policyStatusContainer = (policy: TrustPolicy): ContainerBuilder => {
  const rolesSection = [
    `**Trusted Role:** <@&${policy.trustedRoleId}>`,
    `**Revoked Role:** ${policy.revokedRoleId ? `<@&${policy.revokedRoleId}>` : "Not configured"}`,
    `**Mod-Log Channel:** ${policy.logChannelId ? `<#${policy.logChannelId}>` : "Not configured"}`,
    `**Bypass Roles:** ${
      policy.bypassRoleIds.length > 0
        ? policy.bypassRoleIds.map((id) => `<@&${id}>`).join(", ")
        : "None"
    }`,
  ].join("\n");

  const thresholdsSection = [
    `**Account Age:** ≥ ${policy.minAccountAgeDays}d`,
    `**Server Tenure:** ≥ ${policy.minServerTenureDays}d (+${policy.rejoinExtraTenureDays}d on rejoin)`,
    `**Server Messages:** ${policy.minMessages > 0 ? `≥ ${policy.minMessages}` : "Disabled"}`,
    `**Booster Fast-Track:** ${
      policy.trustServerBoosters ? `On (account ≥ ${policy.minBoosterAccountAgeDays}d)` : "Off"
    }`,
    `**Discord AutoMod:** ${policy.autoModEnabled ? "Enabled" : "Disabled"}`,
    `**Allowed Domains:** ${
      policy.allowedDomains.length > 0
        ? policy.allowedDomains.map((d) => `\`${d}\``).join(", ")
        : "None"
    }`,
  ].join("\n");

  return new ContainerBuilder()
    .setAccentColor(Colors.Blurple)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent("### Suscord Stateless Policy"))
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(rolesSection))
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(thresholdsSection));
};

export const claimPanelContainer = (): ContainerBuilder =>
  new ContainerBuilder()
    .setAccentColor(Colors.Blurple)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "### Trusted Member Access\nLinks, embeds, and file attachments are gated to **Trusted** members to keep the server free of alt spam.\n\nClick below to check your progress or claim the Trusted role immediately if you qualify.",
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(CLAIM_TRUST_BUTTON_ID)
          .setLabel("Check / Claim Trusted Role")
          .setStyle(ButtonStyle.Primary),
      ),
    );
