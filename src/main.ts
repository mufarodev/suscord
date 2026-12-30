import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import {
  Events,
  type GuildMember,
  type Interaction,
  type Invite,
  type Message,
  type PartialGuildMember,
  type PartialMessage,
  type VoiceState,
} from "discord.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  handleButtonInteraction,
  handleMessageContextMenuCommand,
  handleSlashCommand,
  handleStringSelectMenu,
  registerSlashCommands,
} from "./commands/index.ts";
import { AppConfig } from "./config.ts";
import { AutoModService } from "./services/AutoModService.ts";
import { DiscordClient } from "./services/DiscordClient.ts";
import { InviteTrackerService } from "./services/InviteTrackerService.ts";
import { MessageCountService } from "./services/MessageCountService.ts";
import { ScamOcrService } from "./services/ScamOcrService.ts";
import { SecurityService } from "./services/SecurityService.ts";

const DiscordLayer = DiscordClient.layer.pipe(Layer.provide(AppConfig.layer));
const MessageCountLayer = MessageCountService.layer.pipe(Layer.provide(DiscordLayer));
const ScamOcrLayer = ScamOcrService.layer.pipe(Layer.provide(AppConfig.layer));
const SecurityLayer = SecurityService.layer.pipe(
  Layer.provide(Layer.mergeAll(AppConfig.layer, MessageCountLayer, InviteTrackerService.layer)),
);

const AppLayer = Layer.mergeAll(
  AppConfig.layer,
  DiscordLayer,
  MessageCountLayer,
  InviteTrackerService.layer,
  AutoModService.layer,
  ScamOcrLayer,
  SecurityLayer,
);

const program = Effect.gen(function* () {
  const config = yield* AppConfig;
  const { client } = yield* DiscordClient;
  const security = yield* SecurityService;
  const autoMod = yield* AutoModService;
  const inviteTracker = yield* InviteTrackerService;
  const scamOcr = yield* ScamOcrService;

  const services = yield* Effect.context<
    | AppConfig
    | MessageCountService
    | InviteTrackerService
    | SecurityService
    | AutoModService
    | ScamOcrService
  >();
  const runFork = Effect.runForkWith(services);

  yield* registerSlashCommands.pipe(
    Effect.catch((err) =>
      Effect.logError(`Failed to register slash commands: ${String(err.cause)}`),
    ),
  );

  yield* Effect.forEach(
    [...client.guilds.cache.values()],
    (guild) => inviteTracker.primeGuild(guild),
    { concurrency: 2 },
  );

  yield* security.loadRiskyExpirations(client);

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep("15 seconds").pipe(
        Effect.andThen(
          security.sweepExpiredRiskyRoles(client).pipe(
            Effect.catch((err) =>
              Effect.logWarning(`Risky role expiration sweep error: ${String(err)}`),
            ),
          ),
        ),
      ),
    ),
  );

  if (Option.isSome(config.guildId)) {
    const guild = client.guilds.cache.get(config.guildId.value);
    if (guild) {
      yield* autoMod
        .syncUntrustedLinkRule(guild, config.policy)
        .pipe(
          Effect.catch((err) =>
            Effect.logWarning(
              `Startup AutoMod sync failed: ${err.reason} (${String(err.cause)})`,
            ),
          ),
        );
    }
  }

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const onMessageCreate = (message: Message) => {
        if (!message.guild || message.author.bot) return;

        if (message.member) {
          runFork(
            security
              .syncMemberJIT(message.member, {
                trigger: `MessageCreate (<#${message.channelId}>)`,
              })
              .pipe(
                Effect.catch((err) =>
                  Effect.logWarning(
                    `JIT sync error on MessageCreate (${message.author.id}): ${String(err)}`,
                  ),
                ),
              ),
          );
        }

        if (config.policy.riskyMessageDeleteEnabled || config.policy.ocrEnabled) {
          const trigger = `MessageCreate (<#${message.channelId}>)`;
          runFork(
            Effect.gen(function* () {
              const deleted = config.policy.riskyMessageDeleteEnabled
                ? yield* security.handleRiskyMessage(message, trigger).pipe(
                    Effect.catch((err) =>
                      Effect.logWarning(
                        `Risky message check error on MessageCreate (${message.id}): ${String(err)}`,
                      ).pipe(Effect.as(false)),
                    ),
                  )
                : false;

              if (!deleted && config.policy.ocrEnabled) {
                yield* scamOcr.scanMessage(message, trigger).pipe(
                  Effect.catch((err) =>
                    Effect.logWarning(
                      `OCR scan error on MessageCreate (${message.id}): ${String(err)}`,
                    ),
                  ),
                );
              }
            }),
          );
        }
      };

      const onMessageUpdate = (
        _oldMessage: Message | PartialMessage,
        newMessage: Message | PartialMessage,
      ) => {
        if (
          (!config.policy.ocrEnabled && !config.policy.riskyMessageDeleteEnabled) ||
          !newMessage.guild
        ) {
          return;
        }
        runFork(
          Effect.gen(function* () {
            const resolved = newMessage.partial
              ? yield* Effect.tryPromise({
                  try: () => newMessage.fetch(),
                  catch: (cause) => cause,
                }).pipe(Effect.catch(() => Effect.succeed(null)))
              : newMessage;

            if (resolved === null || resolved.author.bot) return;

            const trigger = `MessageUpdate (<#${resolved.channelId}>)`;
            const deleted = config.policy.riskyMessageDeleteEnabled
              ? yield* security.handleRiskyMessage(resolved, trigger).pipe(
                  Effect.catch((err) =>
                    Effect.logWarning(
                      `Risky message check error on MessageUpdate (${resolved.id}): ${String(err)}`,
                    ).pipe(Effect.as(false)),
                  ),
                )
              : false;

            if (!deleted && config.policy.ocrEnabled) {
              yield* scamOcr.scanMessage(resolved, trigger).pipe(
                Effect.catch((err) =>
                  Effect.logWarning(
                    `OCR scan error on MessageUpdate (${resolved.id}): ${String(err)}`,
                  ),
                ),
              );
            }
          }).pipe(
            Effect.catch((err) =>
              Effect.logWarning(
                `Message check error on MessageUpdate (${newMessage.id}): ${String(err)}`,
              ),
            ),
          ),
        );
      };

      const onVoiceStateUpdate = (_oldState: VoiceState, newState: VoiceState) => {
        if (!newState.channelId || !newState.member || newState.member.user.bot) return;
        runFork(
          security
            .syncMemberJIT(newState.member, {
              trigger: `VoiceStateUpdate (<#${newState.channelId}>)`,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `JIT sync error on VoiceStateUpdate (${newState.member?.id}): ${String(err)}`,
                ),
              ),
            ),
        );
      };

      const onGuildMemberAdd = (member: GuildMember) => {
        runFork(
          security.handleMemberAdd(member).pipe(
            Effect.catch((err) =>
              Effect.logError(`Error handling GuildMemberAdd (${member.id}): ${String(err)}`),
            ),
          ),
        );
      };

      const onGuildMemberUpdate = (
        oldMember: GuildMember | PartialGuildMember,
        newMember: GuildMember,
      ) => {
        runFork(
          security.handleMemberUpdate(oldMember, newMember).pipe(
            Effect.catch((err) =>
              Effect.logError(`Error handling GuildMemberUpdate (${newMember.id}): ${String(err)}`),
            ),
          ),
        );
      };

      const onInviteCreate = (invite: Invite) => {
        runFork(inviteTracker.handleInviteCreate(invite));
      };

      const onInviteDelete = (invite: Invite) => {
        runFork(inviteTracker.handleInviteDelete(invite));
      };

      const onInteractionCreate = (interaction: Interaction) => {
        if (interaction.isChatInputCommand()) {
          runFork(
            handleSlashCommand(interaction).pipe(
              Effect.catch((err) =>
                Effect.logError(
                  `Error handling command /${interaction.commandName}: ${String(err)}`,
                ),
              ),
            ),
          );
          return;
        }

        if (interaction.isButton()) {
          runFork(
            handleButtonInteraction(interaction).pipe(
              Effect.catch((err) =>
                Effect.logError(`Error handling button ${interaction.customId}: ${String(err)}`),
              ),
            ),
          );
          return;
        }

        if (interaction.isMessageContextMenuCommand()) {
          runFork(
            handleMessageContextMenuCommand(interaction).pipe(
              Effect.catch((err) =>
                Effect.logError(
                  `Error handling context menu "${interaction.commandName}": ${String(err)}`,
                ),
              ),
            ),
          );
          return;
        }

        if (interaction.isStringSelectMenu()) {
          runFork(
            handleStringSelectMenu(interaction).pipe(
              Effect.catch((err) =>
                Effect.logError(
                  `Error handling select menu ${interaction.customId}: ${String(err)}`,
                ),
              ),
            ),
          );
        }
      };

      client.on(Events.MessageCreate, onMessageCreate);
      client.on(Events.MessageUpdate, onMessageUpdate);
      client.on(Events.VoiceStateUpdate, onVoiceStateUpdate);
      client.on(Events.GuildMemberAdd, onGuildMemberAdd);
      client.on(Events.GuildMemberUpdate, onGuildMemberUpdate);
      client.on(Events.InviteCreate, onInviteCreate);
      client.on(Events.InviteDelete, onInviteDelete);
      client.on(Events.InteractionCreate, onInteractionCreate);

      return {
        onMessageCreate,
        onMessageUpdate,
        onVoiceStateUpdate,
        onGuildMemberAdd,
        onGuildMemberUpdate,
        onInviteCreate,
        onInviteDelete,
        onInteractionCreate,
      };
    }),
    (handlers) =>
      Effect.sync(() => {
        client.off(Events.MessageCreate, handlers.onMessageCreate);
        client.off(Events.MessageUpdate, handlers.onMessageUpdate);
        client.off(Events.VoiceStateUpdate, handlers.onVoiceStateUpdate);
        client.off(Events.GuildMemberAdd, handlers.onGuildMemberAdd);
        client.off(Events.GuildMemberUpdate, handlers.onGuildMemberUpdate);
        client.off(Events.InviteCreate, handlers.onInviteCreate);
        client.off(Events.InviteDelete, handlers.onInviteDelete);
        client.off(Events.InteractionCreate, handlers.onInteractionCreate);
      }),
  );

  yield* Effect.logInfo("Suscord is online (stateless JIT mode). Press Ctrl+C to stop.");
  yield* Effect.never;
}).pipe(Effect.scoped, Effect.provide(AppLayer));

BunRuntime.runMain(program);
