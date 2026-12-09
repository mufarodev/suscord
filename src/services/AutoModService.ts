import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  type AutoModerationRule,
  type Guild,
} from "discord.js";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AutoModSyncError } from "../domain/errors.ts";
import { normalizeDomain, type TrustPolicy } from "../domain/trust.ts";

export const MANAGED_AUTOMOD_RULE_NAME = "[Suscord] Block Links (Untrusted)";

const LINK_REGEX_PATTERNS: ReadonlyArray<string> = [
  "https?://[^\\s]+",
  "discord\\.(gg|com/invite)/[a-zA-Z0-9-]+",
  "(?:^|\\s)www\\.[a-z0-9-]+\\.[a-z]{2,}",
];

const buildAllowList = (allowedDomains: ReadonlyArray<string>): Array<string> =>
  allowedDomains
    .values()
    .map(normalizeDomain)
    .filter((domain) => domain.length > 0 && domain.length <= 56)
    .take(100)
    .map((domain) => `*${domain}*`)
    .toArray();

export class AutoModService extends Context.Service<
  AutoModService,
  {
    readonly syncUntrustedLinkRule: (
      guild: Guild,
      policy: TrustPolicy,
    ) => Effect.Effect<AutoModerationRule | null, AutoModSyncError>;
  }
>()("suscord/services/AutoModService") {
  static readonly layer = Layer.sync(AutoModService, () => {
    const syncUntrustedLinkRule = Effect.fn("AutoModService.syncUntrustedLinkRule")(function* (
      guild: Guild,
      policy: TrustPolicy,
    ) {
      if (!policy.autoModEnabled) {
        yield* Effect.tryPromise({
          try: async () => {
            const rules = await guild.autoModerationRules.fetch();
            const existing = rules.find((r) => r.name === MANAGED_AUTOMOD_RULE_NAME);
            if (existing?.enabled) {
              await existing.setEnabled(false, "Suscord AutoMod disabled in config");
            }
          },
          catch: (cause) =>
            new AutoModSyncError({
              guildId: guild.id,
              reason: "Failed to disable existing AutoMod rule",
              cause,
            }),
        });
        return null;
      }

      const actions: Array<{
        type: AutoModerationActionType;
        metadata?: { customMessage?: string; channel?: string };
      }> = [
        {
          type: AutoModerationActionType.BlockMessage,
          metadata: {
            customMessage:
              "Links are restricted to Trusted members to prevent spam. Run /trust check to see your eligibility.",
          },
        },
      ];

      if (policy.logChannelId) {
        actions.push({
          type: AutoModerationActionType.SendAlertMessage,
          metadata: {
            channel: policy.logChannelId,
          },
        });
      }

      const allowList = buildAllowList(policy.allowedDomains);
      const exemptRoles = [...new Set([policy.trustedRoleId, ...policy.bypassRoleIds])].slice(
        0,
        20,
      );

      const rule = yield* Effect.tryPromise({
        try: async () => {
          const rules = await guild.autoModerationRules.fetch();
          const existing = rules.find((r) => r.name === MANAGED_AUTOMOD_RULE_NAME);

          if (existing) {
            return await existing.edit({
              name: MANAGED_AUTOMOD_RULE_NAME,
              enabled: true,
              exemptRoles,
              triggerMetadata: {
                regexPatterns: [...LINK_REGEX_PATTERNS],
                allowList,
              },
              actions,
              reason: "Suscord: sync untrusted link AutoMod rule",
            });
          }

          return await guild.autoModerationRules.create({
            name: MANAGED_AUTOMOD_RULE_NAME,
            eventType: AutoModerationRuleEventType.MessageSend,
            triggerType: AutoModerationRuleTriggerType.Keyword,
            triggerMetadata: {
              regexPatterns: [...LINK_REGEX_PATTERNS],
              allowList,
            },
            actions,
            enabled: true,
            exemptRoles,
            reason: "Suscord: create untrusted link AutoMod rule",
          });
        },
        catch: (cause) =>
          new AutoModSyncError({
            guildId: guild.id,
            reason:
              "Failed to sync Discord AutoMod rule (ensure Manage Guild permission and < 6 keyword rules)",
            cause,
          }),
      });

      yield* Effect.logInfo(
        `Synced Discord AutoMod rule "${rule.name}" (${rule.id}) for guild ${guild.id}`,
      );
      return rule;
    });

    return AutoModService.of({ syncUntrustedLinkRule });
  });
}
