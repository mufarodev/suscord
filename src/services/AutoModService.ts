import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  type AutoModerationRule,
  type Collection,
  Colors,
  type Guild,
  MessageFlags,
} from "discord.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  applyLinkListAction,
  buildAllowListPatterns,
  mergeAllowListOnSync,
  type LinkListAction,
} from "../domain/automod.ts";
import { AutoModSyncError } from "../domain/errors.ts";
import type { TrustPolicy } from "../domain/trust.ts";
import { logContainer } from "../ui/components.ts";

export const MANAGED_AUTOMOD_RULE_NAME = "[Suscord] Block Links (Untrusted)";

const LINK_REGEX_PATTERNS: ReadonlyArray<string> = [
  "https?://[^\\s]+",
  "discord\\.(gg|com/invite)/[a-zA-Z0-9-]+",
  "(?:^|\\s)www\\.[a-z0-9-]+\\.[a-z]{2,}",
];

const findManagedRule = (
  rules: Collection<string, AutoModerationRule>,
  botUserId: string | undefined,
): AutoModerationRule | null =>
  rules.find((r) => r.name === MANAGED_AUTOMOD_RULE_NAME) ??
  (botUserId
    ? rules.find(
        (r) =>
          r.creatorId === botUserId &&
          r.triggerType === AutoModerationRuleTriggerType.Keyword,
      )
    : undefined) ??
  null;

export interface UpdateLinkListResult {
  readonly rule: AutoModerationRule;
  readonly applied: ReadonlyArray<string>;
  readonly alreadySet: ReadonlyArray<string>;
  readonly limitReached: boolean;
}

export class AutoModService extends Context.Service<
  AutoModService,
  {
    readonly syncUntrustedLinkRule: (
      guild: Guild,
      policy: TrustPolicy,
    ) => Effect.Effect<AutoModerationRule | null, AutoModSyncError>;
    readonly updateLinkList: (input: {
      readonly guild: Guild;
      readonly policy: TrustPolicy;
      readonly targets: ReadonlyArray<string>;
      readonly action: LinkListAction;
      readonly actorId: string;
    }) => Effect.Effect<UpdateLinkListResult, AutoModSyncError>;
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
            const existing = findManagedRule(rules, guild.client.user?.id);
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

      const configuredAllowList = buildAllowListPatterns(policy.allowedDomains);
      const exemptRoles = [...new Set([policy.trustedRoleId, ...policy.bypassRoleIds])].slice(
        0,
        20,
      );

      const rule = yield* Effect.tryPromise({
        try: async () => {
          const rules = await guild.autoModerationRules.fetch();
          const existing = findManagedRule(rules, guild.client.user?.id);

          if (existing) {
            const existingKeywordFilter = [...(existing.triggerMetadata.keywordFilter ?? [])];
            const mergedAllowList = mergeAllowListOnSync({
              existingAllowList: existing.triggerMetadata.allowList ?? [],
              existingKeywordFilter,
              configuredDomains: policy.allowedDomains,
            });

            return await existing.edit({
              enabled: true,
              exemptRoles,
              triggerMetadata: {
                regexPatterns: [...LINK_REGEX_PATTERNS],
                allowList: mergedAllowList,
                keywordFilter: existingKeywordFilter,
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
              allowList: configuredAllowList,
              keywordFilter: [],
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

    const updateLinkList = Effect.fn("AutoModService.updateLinkList")(function* (input: {
      readonly guild: Guild;
      readonly policy: TrustPolicy;
      readonly targets: ReadonlyArray<string>;
      readonly action: LinkListAction;
      readonly actorId: string;
    }) {
      const { guild, policy, targets, action, actorId } = input;

      let existingRule = yield* Effect.tryPromise({
        try: async () => {
          const rules = await guild.autoModerationRules.fetch();
          return findManagedRule(rules, guild.client.user?.id);
        },
        catch: (cause) =>
          new AutoModSyncError({
            guildId: guild.id,
            reason: "Failed to fetch Discord AutoMod rules (ensure Manage Guild permission)",
            cause,
          }),
      });

      if (!existingRule) {
        if (!policy.autoModEnabled) {
          return yield* new AutoModSyncError({
            guildId: guild.id,
            reason:
              "Managed AutoMod rule does not exist and AUTOMOD_ENABLED is false in configuration.",
            cause: null,
          });
        }
        existingRule = yield* syncUntrustedLinkRule(guild, policy);
      }

      if (!existingRule) {
        return yield* new AutoModSyncError({
          guildId: guild.id,
          reason: "Managed AutoMod rule could not be initialized.",
          cause: null,
        });
      }

      const currentRule = existingRule;
      const mutation = applyLinkListAction({
        allowList: currentRule.triggerMetadata.allowList ?? [],
        keywordFilter: currentRule.triggerMetadata.keywordFilter ?? [],
        targets,
        action,
      });

      const updatedRule = mutation.changed
        ? yield* Effect.tryPromise({
            try: () =>
              currentRule.edit({
                triggerMetadata: {
                  regexPatterns: [...LINK_REGEX_PATTERNS],
                  allowList: mutation.allowList,
                  keywordFilter: mutation.keywordFilter,
                },
                reason: `Suscord: ${action} link(s) by ${actorId}: ${targets.join(", ")}`,
              }),
            catch: (cause) =>
              new AutoModSyncError({
                guildId: guild.id,
                reason: `Failed to ${action} link(s) in Discord AutoMod rule`,
                cause,
              }),
          })
        : currentRule;

      if (mutation.changed && policy.logChannelId) {
        const nowMs = yield* Clock.currentTimeMillis;
        const logChannelId = policy.logChannelId;
        const label = action === "whitelist" ? "Whitelisted" : "Blacklisted";
        const container = logContainer({
          accentColor: action === "whitelist" ? Colors.Green : Colors.Red,
          title: `AutoMod Links ${label}`,
          summary: `<@${actorId}> ${label.toLowerCase()} link target(s) on **${updatedRule.name}**.`,
          fields: [
            [
              "Targets",
              (mutation.applied.length > 0 ? mutation.applied : targets)
                .map((t) => `\`${t}\``)
                .join(", "),
            ],
            ["Allow List Size", `${mutation.allowList.length} / 100`],
            ["Keyword Filter Size", `${mutation.keywordFilter.length} / 1000`],
          ],
          timestampMs: nowMs,
        });

        yield* Effect.tryPromise({
          try: async () => {
            const channel = await guild.channels.fetch(logChannelId);
            if (channel?.isTextBased() && "send" in channel) {
              await channel.send({
                components: [container],
                flags: MessageFlags.IsComponentsV2,
              });
            }
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((err) =>
            Effect.logWarning(`Failed to post AutoMod mod log in guild ${guild.id}: ${String(err)}`),
          ),
        );
      }

      return {
        rule: updatedRule,
        applied: mutation.applied,
        alreadySet: mutation.alreadySet,
        limitReached: mutation.limitReached,
      };
    });

    return AutoModService.of({ syncUntrustedLinkRule, updateLinkList });
  });
}
