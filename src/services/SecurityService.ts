import {
  Colors,
  type ContainerBuilder,
  type Guild,
  type GuildMember,
  GuildMemberFlags,
  type Message,
  MessageFlags,
  type PartialGuildMember,
  PermissionFlagsBits,
} from "discord.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AppConfig } from "../config.ts";
import { analyzeJoinSignals } from "../domain/altDetection.ts";
import { DiscordApiError } from "../domain/errors.ts";
import { checkRiskyMessage } from "../domain/riskyMessage.ts";
import {
  evaluateTrust,
  shouldFetchMessageCount,
  type TrustEvaluation,
  type TrustPolicy,
} from "../domain/trust.ts";
import { logContainer } from "../ui/components.ts";
import { InviteTrackerService } from "./InviteTrackerService.ts";
import { MessageCountService } from "./MessageCountService.ts";

const MS_PER_DAY = 86_400_000;
const MESSAGE_RECHECK_COOLDOWN_MS = 5 * 60 * 1000;
const TIME_RECHECK_CAP_MS = 60 * 60 * 1000;
const MAX_COOLDOWN_ENTRIES = 10_000;
const AVATAR_CLUSTER_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_AVATAR_CLUSTER_HASHES = 500;

const isStaffMember = (member: GuildMember): boolean =>
  member.permissions.has(PermissionFlagsBits.Administrator) ||
  member.permissions.has(PermissionFlagsBits.ManageMessages) ||
  member.permissions.has(PermissionFlagsBits.ModerateMembers);

const isHardDisqualified = (member: GuildMember, policy: TrustPolicy, nowMs: number): boolean =>
  (policy.revokedRoleId !== null && member.roles.cache.has(policy.revokedRoleId)) ||
  member.pending === true ||
  (member.communicationDisabledUntilTimestamp !== null &&
    member.communicationDisabledUntilTimestamp > nowMs) ||
  member.flags.has(GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname) ||
  member.flags.has(GuildMemberFlags.AutoModQuarantinedGuildTag);

const describeMemberChanges = (
  oldMember: GuildMember | PartialGuildMember,
  newMember: GuildMember,
): ReadonlyArray<string> => {
  if (oldMember.partial) {
    return ["uncached — prior state unavailable"];
  }

  const changes: Array<string> = [];

  if (oldMember.pending !== newMember.pending) {
    changes.push(`screening (${oldMember.pending ? "pending" : "verified"} → ${newMember.pending ? "pending" : "verified"})`);
  }

  if (oldMember.premiumSinceTimestamp !== newMember.premiumSinceTimestamp) {
    changes.push(newMember.premiumSinceTimestamp !== null ? "boost (started)" : "boost (ended)");
  }

  if (
    oldMember.communicationDisabledUntilTimestamp !==
    newMember.communicationDisabledUntilTimestamp
  ) {
    if (newMember.communicationDisabledUntilTimestamp !== null) {
      const unix = Math.floor(newMember.communicationDisabledUntilTimestamp / 1000);
      changes.push(`timeout (until <t:${unix}:R>)`);
    } else {
      changes.push("timeout (cleared)");
    }
  }

  if (oldMember.flags.bitfield !== newMember.flags.bitfield) {
    const oldFlags = new Set(oldMember.flags.toArray());
    const newFlags = new Set(newMember.flags.toArray());
    const flagDiffs: Array<string> = [];
    for (const flag of newFlags) {
      if (!oldFlags.has(flag)) flagDiffs.push(`+${flag}`);
    }
    for (const flag of oldFlags) {
      if (!newFlags.has(flag)) flagDiffs.push(`-${flag}`);
    }
    changes.push(flagDiffs.length > 0 ? `flags (${flagDiffs.join(", ")})` : "flags");
  }

  const oldRoles = oldMember.roles.cache;
  const newRoles = newMember.roles.cache;
  const roleDiffs: Array<string> = [];
  for (const roleId of newRoles.keys()) {
    if (roleId !== newMember.guild.id && !oldRoles.has(roleId)) {
      roleDiffs.push(`+<@&${roleId}>`);
    }
  }
  for (const roleId of oldRoles.keys()) {
    if (roleId !== newMember.guild.id && !newRoles.has(roleId)) {
      roleDiffs.push(`-<@&${roleId}>`);
    }
  }
  if (roleDiffs.length > 0) {
    changes.push(`roles (${roleDiffs.join(", ")})`);
  }

  return changes;
};

const extractEvaluationBase = (member: GuildMember, policy: TrustPolicy, nowMs: number) => ({
  policy,
  accountCreatedAtMs: member.user.createdTimestamp,
  joinedServerAtMs: member.joinedTimestamp,
  isServerBooster: member.premiumSinceTimestamp !== null,
  isPendingScreening: member.pending === true,
  isTimedOut:
    member.communicationDisabledUntilTimestamp !== null &&
    member.communicationDisabledUntilTimestamp > nowMs,
  isAutomodQuarantined:
    member.flags.has(GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname) ||
    member.flags.has(GuildMemberFlags.AutoModQuarantinedGuildTag),
  didRejoin: member.flags.has(GuildMemberFlags.DidRejoin),
  roleIds: [...member.roles.cache.keys()],
  nowMs,
});

const sendModLog = Effect.fn("SecurityService.sendModLog")(function* (
  guild: Guild,
  logChannelId: string | null,
  container: ContainerBuilder,
) {
  if (!logChannelId) return;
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
    catch: (cause) =>
      new DiscordApiError({
        operation: "sendModLog",
        cause,
      }),
  }).pipe(
    Effect.catch((err) =>
      Effect.logWarning(`Failed to post mod log in guild ${guild.id}: ${String(err.cause)}`),
    ),
  );
});

const ensureRole = (member: GuildMember, roleId: string, reason: string) =>
  Effect.tryPromise({
    try: async () => {
      if (!member.roles.cache.has(roleId)) {
        await member.roles.add(roleId, reason);
        return true;
      }
      return false;
    },
    catch: (cause) =>
      new DiscordApiError({
        operation: "member.roles.add",
        cause,
      }),
  });

const removeRole = (member: GuildMember, roleId: string, reason: string) =>
  Effect.tryPromise({
    try: async () => {
      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(roleId, reason);
        return true;
      }
      return false;
    },
    catch: (cause) =>
      new DiscordApiError({
        operation: "member.roles.remove",
        cause,
      }),
  });

export class SecurityService extends Context.Service<
  SecurityService,
  {
    readonly policy: TrustPolicy;
    readonly evaluateMember: (
      member: GuildMember,
      options?: { readonly includeMessageCount?: boolean; readonly bypassCache?: boolean },
    ) => Effect.Effect<TrustEvaluation>;
    readonly syncMemberJIT: (
      member: GuildMember,
      options?: { readonly force?: boolean; readonly trigger?: string },
    ) => Effect.Effect<"promoted" | "demoted" | "unchanged", DiscordApiError>;
    readonly handleMemberAdd: (member: GuildMember) => Effect.Effect<void, DiscordApiError>;
    readonly handleMemberUpdate: (
      oldMember: GuildMember | PartialGuildMember,
      newMember: GuildMember,
    ) => Effect.Effect<void, DiscordApiError>;
    readonly handleRiskyMessage: (
      message: Message,
      trigger: string,
    ) => Effect.Effect<boolean>;
    readonly grantTrust: (input: {
      readonly member: GuildMember;
      readonly actorId: string;
      readonly reason: string | null;
    }) => Effect.Effect<void, DiscordApiError>;
    readonly revokeTrust: (input: {
      readonly member: GuildMember;
      readonly actorId: string;
      readonly reason: string | null;
    }) => Effect.Effect<void, DiscordApiError>;
    readonly resetTrust: (input: {
      readonly member: GuildMember;
      readonly actorId: string;
    }) => Effect.Effect<TrustEvaluation, DiscordApiError>;
  }
>()("suscord/services/SecurityService") {
  static readonly layer = Layer.effect(
    SecurityService,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const messageCounts = yield* MessageCountService;
      const inviteTracker = yield* InviteTrackerService;
      const policy = config.policy;
      const recheckAfter = new Map<string, number>();
      const recentJoinAvatars = new Map<
        string,
        Array<{ readonly userId: string; readonly joinedAtMs: number }>
      >();

      const recordAndFindSharedAvatar = (
        guildId: string,
        userId: string,
        avatarHash: string | null,
        nowMs: number,
      ): ReadonlyArray<string> => {
        if (avatarHash === null) return [];
        const key = `${guildId}:${avatarHash.toLowerCase()}`;
        const cutoff = nowMs - AVATAR_CLUSTER_WINDOW_MS;
        const existing = (recentJoinAvatars.get(key) ?? []).filter(
          (entry) => entry.joinedAtMs >= cutoff && entry.userId !== userId,
        );
        const sharedUserIds = existing.map((entry) => entry.userId);
        existing.push({ userId, joinedAtMs: nowMs });
        if (!recentJoinAvatars.has(key) && recentJoinAvatars.size >= MAX_AVATAR_CLUSTER_HASHES) {
          const oldestKey = recentJoinAvatars.keys().next().value;
          if (oldestKey !== undefined) recentJoinAvatars.delete(oldestKey);
        }
        recentJoinAvatars.set(key, existing);
        return sharedUserIds;
      };

      const setCooldown = (key: string, untilMs: number) => {
        if (recheckAfter.size >= MAX_COOLDOWN_ENTRIES) {
          const oldestKey = recheckAfter.keys().next().value;
          if (oldestKey !== undefined) recheckAfter.delete(oldestKey);
        }
        recheckAfter.set(key, untilMs);
      };

      const fetchMessageCountSafe = (guildId: string, userId: string, bypassCache: boolean) =>
        messageCounts.getAuthorMessageCount(guildId, userId, bypassCache).pipe(
          Effect.catch((err) =>
            Effect.logWarning(
              `Message count lookup failed for ${userId} in ${guildId}: ${err.reason}`,
            ).pipe(Effect.as(null)),
          ),
        );

      const evaluateMember = Effect.fn("SecurityService.evaluateMember")(function* (
        member: GuildMember,
        options?: { readonly includeMessageCount?: boolean; readonly bypassCache?: boolean },
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        const base = extractEvaluationBase(member, policy, nowMs);

        const needCount =
          policy.minMessages > 0 &&
          (options?.includeMessageCount === true || shouldFetchMessageCount(base));

        const messageCount = needCount
          ? yield* fetchMessageCountSafe(
              member.guild.id,
              member.id,
              options?.bypassCache === true,
            )
          : null;

        return evaluateTrust({
          ...base,
          messageCount,
        });
      });

      const syncMemberJIT = Effect.fn("SecurityService.syncMemberJIT")(function* (
        member: GuildMember,
        options?: { readonly force?: boolean; readonly trigger?: string },
      ) {
        if (member.user.bot || isStaffMember(member)) {
          return "unchanged" as const;
        }

        const trigger = options?.trigger ?? "unknown";
        const nowMs = yield* Clock.currentTimeMillis;
        const key = `${member.guild.id}:${member.id}`;
        const hasTrustedRole = member.roles.cache.has(policy.trustedRoleId);

        if (hasTrustedRole && !isHardDisqualified(member, policy, nowMs)) {
          return "unchanged" as const;
        }

        if (!hasTrustedRole && options?.force !== true) {
          const nextCheck = recheckAfter.get(key);
          if (nextCheck !== undefined && nowMs < nextCheck) {
            return "unchanged" as const;
          }
        }

        const evaluation = yield* evaluateMember(member, {
          bypassCache: options?.force === true,
        });

        if (evaluation.isTrusted && !hasTrustedRole) {
          const added = yield* ensureRole(
            member,
            policy.trustedRoleId,
            `Suscord: ${evaluation.reason}`,
          );
          recheckAfter.delete(key);
          if (!added) return "unchanged" as const;

          yield* Effect.logInfo(
            `Promoted ${member.user.tag} (${member.id}) in ${member.guild.id} via ${trigger}: ${evaluation.reason}`,
          );

          const fields: Array<readonly [string, string]> = [
            ["Trigger", trigger],
            ["Rule", evaluation.reason],
            ["Account Age", `${evaluation.factors.accountAgeDays}d`],
            ["Server Tenure", `${evaluation.factors.serverTenureDays}d`],
          ];
          if (evaluation.factors.messageCount !== null) {
            fields.push(["Messages", String(evaluation.factors.messageCount)]);
          }

          yield* sendModLog(
            member.guild,
            policy.logChannelId,
            logContainer({
              accentColor: Colors.Green,
              title: "Member Granted Trusted Role",
              summary: `<@${member.id}> (\`${member.user.tag}\`) received <@&${policy.trustedRoleId}>.`,
              fields,
              timestampMs: nowMs,
            }),
          );
          return "promoted" as const;
        }

        if (!evaluation.isTrusted && hasTrustedRole && evaluation.disqualifiers.length > 0) {
          const removed = yield* removeRole(
            member,
            policy.trustedRoleId,
            `Suscord: ${evaluation.reason}`,
          );
          if (!removed) return "unchanged" as const;

          yield* Effect.logInfo(
            `Demoted ${member.user.tag} (${member.id}) in ${member.guild.id} via ${trigger}: ${evaluation.reason}`,
          );

          yield* sendModLog(
            member.guild,
            policy.logChannelId,
            logContainer({
              accentColor: Colors.Orange,
              title: "Trusted Role Removed",
              summary: `<@${member.id}> (\`${member.user.tag}\`) lost <@&${policy.trustedRoleId}>.`,
              fields: [
                ["Trigger", trigger],
                ["Reason", evaluation.reason],
              ],
              timestampMs: nowMs,
            }),
          );
          return "demoted" as const;
        }

        if (!evaluation.isTrusted) {
          const nextMs =
            evaluation.nextEligibleAtMs !== null
              ? Math.min(evaluation.nextEligibleAtMs, nowMs + TIME_RECHECK_CAP_MS)
              : nowMs + MESSAGE_RECHECK_COOLDOWN_MS;
          setCooldown(key, Math.max(nowMs + 30_000, nextMs));
        }

        return "unchanged" as const;
      });

      const handleMemberAdd = Effect.fn("SecurityService.handleMemberAdd")(function* (
        member: GuildMember,
      ) {
        if (member.user.bot) return;

        const [nowMs, joinInvite] = yield* Effect.all([
          Clock.currentTimeMillis,
          inviteTracker.resolveJoinInvite(member.guild),
        ]);

        const accountAgeDays = Math.max(0, (nowMs - member.user.createdTimestamp) / MS_PER_DAY);
        const avatarHash = member.user.avatar;
        const sharedAvatarUserIds = recordAndFindSharedAvatar(
          member.guild.id,
          member.id,
          avatarHash,
          nowMs,
        );

        const report = analyzeJoinSignals({
          accountAgeDays,
          avatarHash,
          presetAvatarHashes: policy.presetAvatarHashes,
          sharedAvatarUserIds,
          didRejoin: member.flags.has(GuildMemberFlags.DidRejoin),
          username: member.user.username,
          globalName: member.user.globalName,
          publicFlagsBitfield: member.user.flags?.bitfield ?? 0,
          hasAvatarDecoration: member.user.avatarDecorationData !== null,
          inviteCode: joinInvite?.code ?? null,
          recentJoinsOnInvite: joinInvite?.recentJoinsOnInvite ?? 0,
        });

        if (report.suspicious) {
          const accentColor =
            report.riskLevel === "high"
              ? Colors.Red
              : report.riskLevel === "medium"
                ? Colors.Orange
                : Colors.Yellow;

          const fields: Array<readonly [string, string]> = [
            ["Risk Level", report.riskLevel.toUpperCase()],
            ["Account Age", `${accountAgeDays.toFixed(1)} days`],
            [
              "Avatar",
              avatarHash ? `${report.avatarKind} (\`${avatarHash}\`)` : "default (null)",
            ],
          ];

          if (joinInvite !== null) {
            fields.push([
              "Invite",
              joinInvite.inviterId
                ? `\`${joinInvite.code}\` by <@${joinInvite.inviterId}> (${joinInvite.uses} uses)`
                : `\`${joinInvite.code}\` (${joinInvite.uses} uses)`,
            ]);
          }

          fields.push(["Signals", report.signals.map((s) => `• ${s}`).join("\n")]);

          if (sharedAvatarUserIds.length > 0) {
            fields.push([
              "Matching Recent Joiners",
              sharedAvatarUserIds
                .slice(0, 5)
                .map((id) => `<@${id}>`)
                .join(", "),
            ]);
          }

          yield* sendModLog(
            member.guild,
            policy.logChannelId,
            logContainer({
              accentColor,
              title: "Suspicious / Potential Alt Join",
              summary: `<@${member.id}> (\`${member.user.tag}\`) triggered join alt-detection signals.`,
              fields,
              timestampMs: nowMs,
            }),
          );
        }

        yield* syncMemberJIT(member, { force: true, trigger: "GuildMemberAdd" });
      });

      const handleMemberUpdate = Effect.fn("SecurityService.handleMemberUpdate")(function* (
        oldMember: GuildMember | PartialGuildMember,
        newMember: GuildMember,
      ) {
        if (newMember.user.bot) return;

        const changes = describeMemberChanges(oldMember, newMember);
        if (changes.length === 0) return;

        recheckAfter.delete(`${newMember.guild.id}:${newMember.id}`);
        yield* syncMemberJIT(newMember, {
          force: true,
          trigger: `GuildMemberUpdate (${changes.join("; ")})`,
        });
      });

      const handleRiskyMessage = Effect.fn("SecurityService.handleRiskyMessage")(function* (
        message: Message,
        trigger: string,
      ) {
        if (!policy.riskyMessageDeleteEnabled || !message.guild || message.author.bot) {
          return false;
        }

        const guild = message.guild;
        const member =
          message.member ??
          (yield* Effect.tryPromise({
            try: () => guild.members.fetch(message.author.id),
            catch: (cause) => cause,
          }).pipe(Effect.catch(() => Effect.succeed(null))));

        if (member === null) {
          return false;
        }

        const embedUrls: Array<string> = [];
        for (const embed of message.embeds) {
          if (embed.url !== null) embedUrls.push(embed.url);
          if (embed.image?.url) embedUrls.push(embed.image.url);
          if (embed.thumbnail?.url) embedUrls.push(embed.thumbnail.url);
        }

        const forwardedContents: Array<string> = [];
        let forwardedAttachmentCount = 0;
        const forwardedEmbedUrls: Array<string> = [];
        for (const snapshot of message.messageSnapshots.values()) {
          if (snapshot.content.length > 0) forwardedContents.push(snapshot.content);
          forwardedAttachmentCount += snapshot.attachments.size;
          for (const embed of snapshot.embeds) {
            if (embed.url !== null) forwardedEmbedUrls.push(embed.url);
            if (embed.image?.url) forwardedEmbedUrls.push(embed.image.url);
            if (embed.thumbnail?.url) forwardedEmbedUrls.push(embed.thumbnail.url);
          }
        }

        const result = checkRiskyMessage({
          content: message.content,
          attachmentCount: message.attachments.size,
          embedUrls,
          forwardedContents,
          forwardedAttachmentCount,
          forwardedEmbedUrls,
          memberRoles: [...member.roles.cache.values()].map((role) => ({
            id: role.id,
            name: role.name,
          })),
          riskyRoleId: policy.riskyRoleId,
        });

        if (!result.shouldDelete) {
          return false;
        }

        const nowMs = yield* Clock.currentTimeMillis;
        let deleted = false;
        if (message.deletable) {
          deleted = yield* Effect.tryPromise({
            try: async () => {
              await message.delete();
              return true;
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((err) =>
              Effect.logWarning(
                `Failed to delete risky message ${message.id} in ${guild.id}: ${String(err)}`,
              ).pipe(Effect.as(false)),
            ),
          );
        }

        const kind =
          result.hasLink && result.hasAttachment
            ? "link and attachment"
            : result.hasAttachment
              ? "attachment"
              : "link";

        yield* Effect.logWarning(
          `Risky-role message ${deleted ? "deleted" : "flagged (not deletable)"} from ${message.author.tag} (${message.author.id}) in ${guild.id} via ${trigger}: ${kind}`,
        );

        const fields: Array<readonly [string, string]> = [
          ["Trigger", trigger],
          ["Detected", kind],
          ["Action", deleted ? "Message deleted" : "Unable to delete (missing permission)"],
        ];
        if (result.links.length > 0) {
          fields.push([
            "Links",
            result.links
              .slice(0, 5)
              .map((link) => `\`${link}\``)
              .join(", "),
          ]);
        }

        yield* sendModLog(
          guild,
          policy.logChannelId,
          logContainer({
            accentColor: Colors.Orange,
            title: "Risky Role Message Deleted",
            summary: `<@${message.author.id}> (\`${message.author.tag}\`) sent a ${kind} in <#${message.channelId}>.`,
            fields,
            timestampMs: nowMs,
          }),
        );

        return deleted;
      });

      const grantTrust = Effect.fn("SecurityService.grantTrust")(function* ({
        member,
        actorId,
        reason,
      }: {
        readonly member: GuildMember;
        readonly actorId: string;
        readonly reason: string | null;
      }) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (policy.revokedRoleId) {
          yield* removeRole(
            member,
            policy.revokedRoleId,
            `Suscord: manually vouched by ${actorId}`,
          );
        }
        yield* ensureRole(
          member,
          policy.trustedRoleId,
          `Suscord: manually vouched by ${actorId}${reason ? ` (${reason})` : ""}`,
        );
        recheckAfter.delete(`${member.guild.id}:${member.id}`);

        yield* sendModLog(
          member.guild,
          policy.logChannelId,
          logContainer({
            accentColor: Colors.Green,
            title: "Trust Manually Granted",
            summary: `<@${member.id}> was granted <@&${policy.trustedRoleId}> by <@${actorId}>.`,
            fields: [["Reason", reason ?? "No reason provided"]],
            timestampMs: nowMs,
          }),
        );
      });

      const revokeTrust = Effect.fn("SecurityService.revokeTrust")(function* ({
        member,
        actorId,
        reason,
      }: {
        readonly member: GuildMember;
        readonly actorId: string;
        readonly reason: string | null;
      }) {
        const nowMs = yield* Clock.currentTimeMillis;
        yield* removeRole(
          member,
          policy.trustedRoleId,
          `Suscord: trust revoked by ${actorId}${reason ? ` (${reason})` : ""}`,
        );
        if (policy.revokedRoleId) {
          yield* ensureRole(
            member,
            policy.revokedRoleId,
            `Suscord: trust revoked by ${actorId}${reason ? ` (${reason})` : ""}`,
          );
        }
        recheckAfter.delete(`${member.guild.id}:${member.id}`);

        yield* sendModLog(
          member.guild,
          policy.logChannelId,
          logContainer({
            accentColor: Colors.Red,
            title: "Trust Revoked",
            summary: policy.revokedRoleId
              ? `<@${member.id}> lost <@&${policy.trustedRoleId}> and was assigned <@&${policy.revokedRoleId}> by <@${actorId}>.`
              : `<@${member.id}> lost <@&${policy.trustedRoleId}> via <@${actorId}> (set REVOKED_ROLE_ID to permanently block auto-promotion).`,
            fields: [["Reason", reason ?? "No reason provided"]],
            timestampMs: nowMs,
          }),
        );
      });

      const resetTrust = Effect.fn("SecurityService.resetTrust")(function* ({
        member,
        actorId,
      }: {
        readonly member: GuildMember;
        readonly actorId: string;
      }) {
        if (policy.revokedRoleId) {
          yield* removeRole(
            member,
            policy.revokedRoleId,
            `Suscord: trust override reset by ${actorId}`,
          );
        }
        recheckAfter.delete(`${member.guild.id}:${member.id}`);
        yield* syncMemberJIT(member, { force: true, trigger: `/trust reset (<@${actorId}>)` });
        return yield* evaluateMember(member, { includeMessageCount: true, bypassCache: true });
      });

      return SecurityService.of({
        policy,
        evaluateMember,
        syncMemberJIT,
        handleMemberAdd,
        handleMemberUpdate,
        handleRiskyMessage,
        grantTrust,
        revokeTrust,
        resetTrust,
      });
    }),
  );
}
