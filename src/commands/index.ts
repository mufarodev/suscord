import {
  ApplicationCommandType,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  Colors,
  type ContainerBuilder,
  ContextMenuCommandBuilder,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AppConfig } from "../config.ts";
import { extractLinkTargets, type LinkListAction } from "../domain/automod.ts";
import { DiscordApiError } from "../domain/errors.ts";
import { formatRiskyDuration, parseRiskyDuration } from "../domain/riskyMessage.ts";
import { AutoModService } from "../services/AutoModService.ts";
import { SecurityService } from "../services/SecurityService.ts";
import {
  AUTOMOD_LINK_SELECT_PREFIX,
  CLAIM_TRUST_BUTTON_ID,
  claimPanelContainer,
  linkListUpdateContainer,
  linkSelectionContainer,
  noticeContainer,
  policyStatusContainer,
  trustStatusContainer,
} from "../ui/components.ts";

export const WHITELIST_LINK_COMMAND_NAME = "Whitelist Link";
export const BLACKLIST_LINK_COMMAND_NAME = "Blacklist Link";

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName("trust")
    .setDescription("Check or manage Trusted role eligibility for embeds, links, and attachments")
    .addSubcommand((sub) =>
      sub
        .setName("check")
        .setDescription("Check eligibility and automatically claim Trusted role if qualified")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to inspect (defaults to you)"),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("grant")
        .setDescription("Manually grant the Trusted role to a member (Staff)")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to grant Trusted role").setRequired(true),
        )
        .addStringOption((opt) => opt.setName("reason").setDescription("Optional reason")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("revoke")
        .setDescription("Remove Trusted role and apply Trust Revoked role (Staff)")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to revoke").setRequired(true),
        )
        .addStringOption((opt) => opt.setName("reason").setDescription("Optional reason")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("reset")
        .setDescription("Remove Trust Revoked role and re-evaluate deterministically (Staff)")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to reset").setRequired(true),
        ),
    ),

  new SlashCommandBuilder()
    .setName("risky")
    .setDescription("Assign, inspect, or remove the Risky role (permanent or timed) (Staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addSubcommand((sub) =>
      sub
        .setName("add")
        .setDescription("Assign the Risky role to a member permanently or for a duration")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to mark as risky").setRequired(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("duration")
            .setDescription("Optional duration (e.g. 30m, 6h, 7d, 1d12h). Omit for permanent."),
        )
        .addStringOption((opt) => opt.setName("reason").setDescription("Optional reason")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Remove the Risky role from a member and cancel any expiry timer")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to unmark").setRequired(true),
        )
        .addStringOption((opt) => opt.setName("reason").setDescription("Optional reason")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("status")
        .setDescription("Check whether a member has the Risky role and when it expires")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to inspect").setRequired(true),
        ),
    ),

  new SlashCommandBuilder()
    .setName("suscord")
    .setDescription("Suscord stateless trust gating & Discord AutoMod management")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub.setName("status").setDescription("View current Suscord policy loaded from environment"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("automod-sync")
        .setDescription("Create or sync the managed Discord AutoMod rule for untrusted links"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("panel")
        .setDescription("Post a 1-click 'Check / Claim Trusted Role' button in this channel"),
    ),

  new ContextMenuCommandBuilder()
    .setName(WHITELIST_LINK_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new ContextMenuCommandBuilder()
    .setName(BLACKLIST_LINK_COMMAND_NAME)
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
];

export const registerSlashCommands = Effect.gen(function* () {
  const config = yield* AppConfig;
  const rest = new REST({ version: "10" }).setToken(Redacted.value(config.discordToken));
  const body = commandDefinitions.map((cmd) => cmd.toJSON());

  yield* Effect.tryPromise({
    try: async () => {
      if (Option.isSome(config.guildId)) {
        await rest.put(
          Routes.applicationGuildCommands(config.discordClientId, config.guildId.value),
          { body },
        );
      } else {
        await rest.put(Routes.applicationCommands(config.discordClientId), { body });
      }
    },
    catch: (cause) =>
      new DiscordApiError({
        operation: "registerSlashCommands",
        cause,
      }),
  });

  yield* Effect.logInfo(
    Option.isSome(config.guildId)
      ? `Registered ${body.length} application commands to guild ${config.guildId.value}`
      : `Registered ${body.length} global application commands`,
  );
});

const replyContainer = (
  interaction:
    | ChatInputCommandInteraction
    | ButtonInteraction
    | MessageContextMenuCommandInteraction
    | StringSelectMenuInteraction,
  container: ContainerBuilder,
) =>
  Effect.tryPromise({
    try: async () => {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
      } else {
        await interaction.reply({
          components: [container],
          flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
        });
      }
    },
    catch: (cause) => new DiscordApiError({ operation: "interaction.reply", cause }),
  });

const hasStaffPermission = (interaction: ChatInputCommandInteraction): boolean =>
  interaction.memberPermissions?.has(PermissionFlagsBits.ModerateMembers) === true ||
  interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) === true;

export const handleButtonInteraction = Effect.fn("commands.handleButtonInteraction")(function* (
  interaction: ButtonInteraction,
) {
  if (interaction.customId !== CLAIM_TRUST_BUTTON_ID || !interaction.guild) return;

  const guild = interaction.guild;
  const security = yield* SecurityService;

  yield* Effect.tryPromise({
    try: () => interaction.deferReply({ flags: MessageFlags.Ephemeral }),
    catch: (cause) => new DiscordApiError({ operation: "interaction.deferReply", cause }),
  });

  const member = yield* Effect.tryPromise({
    try: () => guild.members.fetch(interaction.user.id),
    catch: (cause) => new DiscordApiError({ operation: "guild.members.fetch", cause }),
  });

  const outcome = yield* security.syncMemberJIT(member, {
    force: true,
    trigger: "Claim Button",
  });
  const evaluation = yield* security.evaluateMember(member, { includeMessageCount: true });

  yield* replyContainer(
    interaction,
    trustStatusContainer(member, security.policy, evaluation, outcome),
  );
});

export const handleSlashCommand = Effect.fn("commands.handleSlashCommand")(function* (
  interaction: ChatInputCommandInteraction,
) {
  if (!interaction.guild) {
    yield* replyContainer(
      interaction,
      noticeContainer(Colors.Red, "Server Only", "This command can only be used inside a server."),
    );
    return;
  }

  const guild = interaction.guild;
  const security = yield* SecurityService;
  const autoMod = yield* AutoModService;
  const policy = security.policy;

  if (interaction.commandName === "trust") {
    const sub = interaction.options.getSubcommand(true);

    if (sub === "check") {
      yield* Effect.tryPromise({
        try: () => interaction.deferReply({ flags: MessageFlags.Ephemeral }),
        catch: (cause) => new DiscordApiError({ operation: "interaction.deferReply", cause }),
      });

      const targetUser = interaction.options.getUser("user") ?? interaction.user;
      const member = yield* Effect.tryPromise({
        try: () => guild.members.fetch(targetUser.id),
        catch: (cause) => new DiscordApiError({ operation: "guild.members.fetch", cause }),
      });

      const outcome = yield* security.syncMemberJIT(member, {
        force: true,
        trigger: `/trust check (<@${interaction.user.id}>)`,
      });
      const evaluation = yield* security.evaluateMember(member, {
        includeMessageCount: true,
      });

      yield* replyContainer(interaction, trustStatusContainer(member, policy, evaluation, outcome));
      return;
    }

    if (!hasStaffPermission(interaction)) {
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Red,
          "Permission Denied",
          "You need the **Moderate Members** permission to manage member trust.",
        ),
      );
      return;
    }

    const targetUser = interaction.options.getUser("user", true);
    const reason = interaction.options.getString("reason");
    const member = yield* Effect.tryPromise({
      try: () => guild.members.fetch(targetUser.id),
      catch: (cause) => new DiscordApiError({ operation: "guild.members.fetch", cause }),
    });

    if (sub === "grant") {
      yield* security.grantTrust({ member, actorId: interaction.user.id, reason });
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Green,
          "Trust Granted",
          `Granted <@&${policy.trustedRoleId}> to <@${member.id}>.`,
        ),
      );
      return;
    }

    if (sub === "revoke") {
      yield* security.revokeTrust({ member, actorId: interaction.user.id, reason });
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Red,
          "Trust Revoked",
          policy.revokedRoleId
            ? `Revoked <@&${policy.trustedRoleId}> from <@${member.id}> and applied <@&${policy.revokedRoleId}>.`
            : `Removed <@&${policy.trustedRoleId}> from <@${member.id}>.`,
        ),
      );
      return;
    }

    if (sub === "reset") {
      const evaluation = yield* security.resetTrust({ member, actorId: interaction.user.id });
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Blurple,
          "Trust Override Reset",
          `Reset trust override for <@${member.id}>.\nCurrent status: **${evaluation.isTrusted ? "Trusted" : "Untrusted"}** (${evaluation.reason}).`,
        ),
      );
      return;
    }
  }

  if (interaction.commandName === "risky") {
    if (!hasStaffPermission(interaction)) {
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Red,
          "Permission Denied",
          "You need the **Moderate Members** permission to manage the Risky role.",
        ),
      );
      return;
    }

    const sub = interaction.options.getSubcommand(true);
    const targetUser = interaction.options.getUser("user", true);
    const member = yield* Effect.tryPromise({
      try: () => guild.members.fetch(targetUser.id),
      catch: (cause) => new DiscordApiError({ operation: "guild.members.fetch", cause }),
    });

    if (sub === "add") {
      const durationRaw = interaction.options.getString("duration");
      const reason = interaction.options.getString("reason");
      let durationMs: number | null = null;

      if (durationRaw !== null && durationRaw.trim().length > 0) {
        const parsed = parseRiskyDuration(durationRaw);
        if (!parsed.ok) {
          yield* replyContainer(
            interaction,
            noticeContainer(Colors.Red, "Invalid Duration", parsed.error),
          );
          return;
        }
        durationMs = parsed.kind === "temporary" ? parsed.durationMs : null;
      }

      const result = yield* security.assignRiskyRole({
        member,
        actorId: interaction.user.id,
        durationMs,
        reason,
      });

      if (!result.ok) {
        yield* replyContainer(
          interaction,
          noticeContainer(Colors.Red, "Risky Role Not Found", result.reason),
        );
        return;
      }

      const expiryLine =
        result.expiresAtMs !== null
          ? `Expires <t:${Math.floor(result.expiresAtMs / 1_000)}:R> (<t:${Math.floor(result.expiresAtMs / 1_000)}:f>)`
          : "Duration: **Permanent**";

      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Orange,
          result.alreadyHadRole ? "Risky Role Updated" : "Risky Role Assigned",
          `${result.alreadyHadRole ? "Updated" : "Assigned"} <@&${result.roleId}> for <@${member.id}>.\n${expiryLine}${durationMs !== null ? ` (${formatRiskyDuration(durationMs)})` : ""}`,
        ),
      );
      return;
    }

    if (sub === "remove") {
      const reason = interaction.options.getString("reason");
      const result = yield* security.removeRiskyRole({
        member,
        actorId: interaction.user.id,
        reason,
      });

      if (!result.ok) {
        yield* replyContainer(
          interaction,
          noticeContainer(Colors.Red, "Risky Role Not Found", result.reason),
        );
        return;
      }

      const message = result.removed
        ? `Removed <@&${result.roleId}> from <@${member.id}>.`
        : result.clearedTimer
          ? `<@${member.id}> did not have <@&${result.roleId}>, but a pending expiry timer was cleared.`
          : `<@${member.id}> does not have <@&${result.roleId}>.`;

      yield* replyContainer(
        interaction,
        noticeContainer(Colors.Green, "Risky Role Removed", message),
      );
      return;
    }

    if (sub === "status") {
      const status = yield* security.getRiskyRoleStatus(member);
      if (status.roleId === null) {
        yield* replyContainer(
          interaction,
          noticeContainer(
            Colors.Yellow,
            "Risky Role Not Found",
            policy.riskyRoleId
              ? `Configured risky role <@&${policy.riskyRoleId}> was not found in this server.`
              : "No role named `risky` was found in this server.",
          ),
        );
        return;
      }

      if (!status.hasRole) {
        yield* replyContainer(
          interaction,
          noticeContainer(
            Colors.Blurple,
            "Risky Role Status",
            `<@${member.id}> does not currently have <@&${status.roleId}>.`,
          ),
        );
        return;
      }

      const expiryText =
        status.expiresAtMs !== null
          ? `Expires <t:${Math.floor(status.expiresAtMs / 1_000)}:R> (<t:${Math.floor(status.expiresAtMs / 1_000)}:f>).`
          : "Duration: **Permanent** (or assigned outside Suscord).";

      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Orange,
          "Risky Role Status",
          `<@${member.id}> has <@&${status.roleId}>.\n${expiryText}`,
        ),
      );
      return;
    }
  }

  if (interaction.commandName === "suscord") {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Red,
          "Permission Denied",
          "You need the **Manage Server** permission to manage Suscord.",
        ),
      );
      return;
    }

    const sub = interaction.options.getSubcommand(true);

    if (sub === "status") {
      yield* replyContainer(interaction, policyStatusContainer(policy));
      return;
    }

    if (sub === "automod-sync") {
      const result = yield* autoMod.syncUntrustedLinkRule(guild, policy).pipe(Effect.result);
      if (result._tag === "Failure") {
        yield* replyContainer(
          interaction,
          noticeContainer(Colors.Red, "AutoMod Sync Failed", result.failure.reason),
        );
        return;
      }
      yield* replyContainer(
        interaction,
        noticeContainer(
          Colors.Green,
          "AutoMod Synced",
          result.success
            ? `Synced Discord AutoMod rule **${result.success.name}** (\`${result.success.id}\`).`
            : "Managed Discord AutoMod rule is currently disabled.",
        ),
      );
      return;
    }

    if (sub === "panel") {
      const channel = interaction.channel;
      if (!channel || !("send" in channel)) {
        yield* replyContainer(
          interaction,
          noticeContainer(Colors.Red, "Unsupported Channel", "Cannot post a panel in this channel."),
        );
        return;
      }

      yield* Effect.tryPromise({
        try: async () => {
          await channel.send({
            components: [claimPanelContainer()],
            flags: MessageFlags.IsComponentsV2,
          });
        },
        catch: (cause) => new DiscordApiError({ operation: "channel.send", cause }),
      });

      yield* replyContainer(
        interaction,
        noticeContainer(Colors.Green, "Panel Posted", "Posted the Trusted Member claim panel."),
      );
    }
  }
});

const applyAutoModLinkAction = Effect.fn("commands.applyAutoModLinkAction")(function* (input: {
  readonly interaction: MessageContextMenuCommandInteraction | StringSelectMenuInteraction;
  readonly action: LinkListAction;
  readonly targets: ReadonlyArray<string>;
}) {
  const { interaction, action, targets } = input;
  const guild = interaction.guild;
  if (!guild) return;

  const autoMod = yield* AutoModService;
  const security = yield* SecurityService;

  const result = yield* autoMod
    .updateLinkList({
      guild,
      policy: security.policy,
      targets,
      action,
      actorId: interaction.user.id,
    })
    .pipe(Effect.result);

  if (result._tag === "Failure") {
    yield* replyContainer(
      interaction,
      noticeContainer(Colors.Red, "AutoMod Update Failed", result.failure.reason),
    );
    return;
  }

  yield* replyContainer(
    interaction,
    linkListUpdateContainer({
      action,
      ruleName: result.success.rule.name,
      applied: result.success.applied,
      alreadySet: result.success.alreadySet,
      limitReached: result.success.limitReached,
    }),
  );
});

export const handleMessageContextMenuCommand = Effect.fn(
  "commands.handleMessageContextMenuCommand",
)(function* (interaction: MessageContextMenuCommandInteraction) {
  const action: LinkListAction | null =
    interaction.commandName === WHITELIST_LINK_COMMAND_NAME
      ? "whitelist"
      : interaction.commandName === BLACKLIST_LINK_COMMAND_NAME
        ? "blacklist"
        : null;

  if (!action) return;

  if (!interaction.guild) {
    yield* replyContainer(
      interaction,
      noticeContainer(Colors.Red, "Server Only", "This command can only be used inside a server."),
    );
    return;
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    yield* replyContainer(
      interaction,
      noticeContainer(
        Colors.Red,
        "Permission Denied",
        "You need the **Manage Server** permission to modify AutoMod link rules.",
      ),
    );
    return;
  }

  const embedUrls = interaction.targetMessage.embeds
    .values()
    .map((embed) => embed.url)
    .filter((url): url is string => url !== null)
    .toArray();

  const targets = extractLinkTargets(interaction.targetMessage.content, embedUrls);

  if (targets.length === 0) {
    yield* replyContainer(
      interaction,
      noticeContainer(
        Colors.Yellow,
        "No Links Found",
        "No valid links or domains were found in that message.",
      ),
    );
    return;
  }

  if (targets.length > 1) {
    yield* replyContainer(interaction, linkSelectionContainer(action, targets));
    return;
  }

  yield* Effect.tryPromise({
    try: () => interaction.deferReply({ flags: MessageFlags.Ephemeral }),
    catch: (cause) => new DiscordApiError({ operation: "interaction.deferReply", cause }),
  });

  yield* applyAutoModLinkAction({ interaction, action, targets });
});

export const handleStringSelectMenu = Effect.fn("commands.handleStringSelectMenu")(function* (
  interaction: StringSelectMenuInteraction,
) {
  if (!interaction.customId.startsWith(AUTOMOD_LINK_SELECT_PREFIX)) return;

  const suffix = interaction.customId.slice(AUTOMOD_LINK_SELECT_PREFIX.length);
  const action: LinkListAction | null =
    suffix === "whitelist" ? "whitelist" : suffix === "blacklist" ? "blacklist" : null;

  if (!action || !interaction.guild) return;

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    yield* replyContainer(
      interaction,
      noticeContainer(
        Colors.Red,
        "Permission Denied",
        "You need the **Manage Server** permission to modify AutoMod link rules.",
      ),
    );
    return;
  }

  yield* Effect.tryPromise({
    try: () => interaction.deferUpdate(),
    catch: (cause) => new DiscordApiError({ operation: "interaction.deferUpdate", cause }),
  });

  yield* applyAutoModLinkAction({
    interaction,
    action,
    targets: interaction.values,
  });
});
