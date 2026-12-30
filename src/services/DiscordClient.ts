import { Client, Events, GatewayIntentBits, Options, Partials } from "discord.js";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AppConfig } from "../config.ts";
import { DiscordApiError } from "../domain/errors.ts";

export class DiscordClient extends Context.Service<
  DiscordClient,
  {
    readonly client: Client<true>;
  }
>()("suscord/services/DiscordClient") {
  static readonly layer = Layer.effect(
    DiscordClient,
    Effect.gen(function* () {
      const config = yield* AppConfig;

      const readyClient = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const intents: Array<GatewayIntentBits> = [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMembers,
            GatewayIntentBits.GuildInvites,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.GuildVoiceStates,
            GatewayIntentBits.AutoModerationConfiguration,
            GatewayIntentBits.AutoModerationExecution,
          ];
          if (config.policy.ocrEnabled || config.policy.riskyMessageDeleteEnabled) {
            intents.push(GatewayIntentBits.MessageContent);
          }

          const client = new Client({
            intents,
            partials: [Partials.GuildMember, Partials.Message, Partials.Channel],
            makeCache: Options.cacheWithLimits({
              ...Options.DefaultMakeCacheSettings,
              MessageManager: 0,
              PresenceManager: 0,
              ReactionManager: 0,
              GuildEmojiManager: 0,
              GuildStickerManager: 0,
              GuildScheduledEventManager: 0,
              StageInstanceManager: 0,
              ThreadManager: 50,
              GuildMemberManager: {
                maxSize: 2_000,
                keepOverLimit: (member) => member.id === member.client.user?.id,
              },
            }),
            sweepers: {
              ...Options.DefaultSweeperSettings,
              guildMembers: {
                interval: 300,
                filter: () => (member) => member.id !== member.client.user?.id,
              },
            },
          });

          const readyPromise = new Promise<Client<true>>((resolve, reject) => {
            const onReady = (ready: Client<true>) => {
              client.off(Events.Error, onError);
              resolve(ready);
            };
            const onError = (error: Error) => {
              client.off(Events.ClientReady, onReady);
              reject(error);
            };
            client.once(Events.ClientReady, onReady);
            client.once(Events.Error, onError);
          });

          const ready = yield* Effect.tryPromise({
            try: async () => {
              await client.login(Redacted.value(config.discordToken));
              return await readyPromise;
            },
            catch: (cause) =>
              new DiscordApiError({
                operation: "client.login",
                cause,
              }),
          });

          yield* Effect.logInfo(
            `Discord client connected as ${ready.user.tag} (${ready.guilds.cache.size} guilds)`,
          );

          return ready;
        }),
        (client) =>
          Effect.sync(() => {
            void client.destroy();
          }).pipe(Effect.tap(() => Effect.logInfo("Discord client disconnected cleanly"))),
      );

      return DiscordClient.of({ client: readyClient });
    }),
  );
}
