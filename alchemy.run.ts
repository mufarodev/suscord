import * as Docker from "@alchemy.run/docker";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

const OPTIONAL_ENV_KEYS = [
  "DISCORD_GUILD_ID",
  "REVOKED_ROLE_ID",
  "LOG_CHANNEL_ID",
  "BYPASS_ROLE_IDS",
  "MIN_ACCOUNT_AGE_DAYS",
  "MIN_SERVER_TENURE_DAYS",
  "REJOIN_EXTRA_TENURE_DAYS",
  "MIN_MESSAGES",
  "TRUST_SERVER_BOOSTERS",
  "MIN_BOOSTER_ACCOUNT_AGE_DAYS",
  "AUTOMOD_ENABLED",
  "ALLOWED_DOMAINS",
  "PRESET_AVATAR_HASHES",
  "OCR_ENABLED",
  "OCR_TIMEOUT_MINUTES",
  "OCR_SCAN_TRUSTED_MEMBERS",
  "RISKY_MESSAGE_DELETE_ENABLED",
  "RISKY_ROLE_ID",
  "RISKY_EXPIRATIONS_PATH",
  "LOG_LEVEL",
] as const;

type ContainerEnvValue = string | Redacted.Redacted<string>;

export default Alchemy.Stack(
  "Suscord",
  {
    providers: Docker.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const discordToken = yield* Config.Redacted("DISCORD_TOKEN");
    const discordClientId = yield* Config.String("DISCORD_CLIENT_ID");
    const trustedRoleId = yield* Config.String("TRUSTED_ROLE_ID");

    const image = yield* Docker.Image("BotImage", {
      name: "suscord-bot",
      tag: "latest",
      build: {
        context: ".",
        dockerfile: "Dockerfile",
      },
    });

    const entries: Array<readonly [string, ContainerEnvValue]> = [
      ["DISCORD_TOKEN", discordToken],
      ["DISCORD_CLIENT_ID", discordClientId],
      ["TRUSTED_ROLE_ID", trustedRoleId],
    ];

    for (const key of OPTIONAL_ENV_KEYS) {
      const value = yield* Config.option(Config.String(key));
      if (Option.isSome(value) && value.value.trim().length > 0) {
        entries.push([key, value.value.trim()]);
      }
    }

    const dataVolume = yield* Docker.Volume("Data");

    const container = yield* Docker.Container("Bot", {
      image,
      restart: "unless-stopped",
      memory: "512m",
      stopTimeout: "15 seconds",
      environment: Object.fromEntries(entries),
      volumes: [{ hostPath: dataVolume.name, containerPath: "/app/data" }],
      start: true,
    });

    return {
      imageRef: image.imageRef,
      containerName: container.name,
    };
  }),
);
