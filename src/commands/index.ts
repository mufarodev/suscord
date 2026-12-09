import {
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  Colors,
  type ContainerBuilder,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AppConfig } from "../config.ts";
import { DiscordApiError } from "../domain/errors.ts";
import { AutoModService } from "../services/AutoModService.ts";
import { SecurityService } from "../services/SecurityService.ts";
import {
  CLAIM_TRUST_BUTTON_ID,
  claimPanelContainer,
  noticeContainer,
  policyStatusContainer,
  trustStatusContainer,
} from "../ui/components.ts";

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
      ? `Registered ${body.length} slash commands to guild ${config.guildId.value}`
      : `Registered ${body.length} global slash commands`,
  );
});

const replyContainer = (
  interaction: ChatInputCommandInteraction | ButtonInteraction,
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

  const outcome = yield* security.syncMemberJIT(member, { force: true });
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

      const outcome = yield* security.syncMemberJIT(member, { force: true });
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
