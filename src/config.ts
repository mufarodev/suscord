import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import {
  DEFAULT_ALLOWED_DOMAINS,
  normalizeDomain,
  type TrustPolicy,
} from "./domain/trust.ts";

const parseCsv = (raw: string): Array<string> =>
  raw
    .split(",")
    .values()
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .toArray();

const optionalNonEmpty = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.map((opt) =>
      Option.filter(
        Option.map(opt, (s) => s.trim()),
        (s) => s.length > 0,
      ),
    ),
  );

export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly discordToken: Redacted.Redacted<string>;
    readonly discordClientId: string;
    readonly guildId: Option.Option<string>;
    readonly logLevel: string;
    readonly riskyExpirationsPath: string;
    readonly policy: TrustPolicy;
  }
>()("suscord/config/AppConfig") {
  static readonly layer = Layer.effect(
    AppConfig,
    Effect.gen(function* () {
      const discordToken = yield* Config.Redacted("DISCORD_TOKEN");
      const discordClientId = yield* Config.String("DISCORD_CLIENT_ID");
      const guildId = yield* optionalNonEmpty("DISCORD_GUILD_ID");
      const logLevel = yield* Config.String("LOG_LEVEL").pipe(Config.withDefault("info"));

      const trustedRoleId = yield* Config.String("TRUSTED_ROLE_ID");
      const revokedRoleId = yield* optionalNonEmpty("REVOKED_ROLE_ID");
      const riskyRoleId = yield* optionalNonEmpty("RISKY_ROLE_ID");
      const logChannelId = yield* optionalNonEmpty("LOG_CHANNEL_ID");
      const bypassRolesRaw = yield* Config.String("BYPASS_ROLE_IDS").pipe(Config.withDefault(""));
      const allowedDomainsRaw = yield* Config.String("ALLOWED_DOMAINS").pipe(
        Config.withDefault(DEFAULT_ALLOWED_DOMAINS.join(",")),
      );

      const minAccountAgeDays = yield* Config.Int("MIN_ACCOUNT_AGE_DAYS").pipe(
        Config.withDefault(30),
      );
      const minServerTenureDays = yield* Config.Int("MIN_SERVER_TENURE_DAYS").pipe(
        Config.withDefault(7),
      );
      const rejoinExtraTenureDays = yield* Config.Int("REJOIN_EXTRA_TENURE_DAYS").pipe(
        Config.withDefault(7),
      );
      const minMessages = yield* Config.Int("MIN_MESSAGES").pipe(Config.withDefault(25));
      const trustServerBoosters = yield* Config.Boolean("TRUST_SERVER_BOOSTERS").pipe(
        Config.withDefault(true),
      );
      const minBoosterAccountAgeDays = yield* Config.Int("MIN_BOOSTER_ACCOUNT_AGE_DAYS").pipe(
        Config.withDefault(7),
      );
      const autoModEnabled = yield* Config.Boolean("AUTOMOD_ENABLED").pipe(
        Config.withDefault(true),
      );
      const presetAvatarHashesRaw = yield* Config.String("PRESET_AVATAR_HASHES").pipe(
        Config.withDefault(""),
      );
      const ocrEnabled = yield* Config.Boolean("OCR_ENABLED").pipe(Config.withDefault(true));
      const ocrTimeoutMinutes = yield* Config.Int("OCR_TIMEOUT_MINUTES").pipe(
        Config.withDefault(60),
      );
      const ocrScanTrustedMembers = yield* Config.Boolean("OCR_SCAN_TRUSTED_MEMBERS").pipe(
        Config.withDefault(true),
      );
      const riskyMessageDeleteEnabled = yield* Config.Boolean(
        "RISKY_MESSAGE_DELETE_ENABLED",
      ).pipe(Config.withDefault(true));
      const riskyExpirationsPath = yield* Config.String("RISKY_EXPIRATIONS_PATH").pipe(
        Config.withDefault("data/risky-expirations.json"),
      );

      return AppConfig.of({
        discordToken,
        discordClientId,
        guildId,
        logLevel,
        riskyExpirationsPath: riskyExpirationsPath.trim() || "data/risky-expirations.json",
        policy: {
          trustedRoleId: trustedRoleId.trim(),
          revokedRoleId: Option.getOrNull(revokedRoleId),
          logChannelId: Option.getOrNull(logChannelId),
          bypassRoleIds: parseCsv(bypassRolesRaw),
          minAccountAgeDays,
          minServerTenureDays,
          rejoinExtraTenureDays,
          minMessages,
          trustServerBoosters,
          minBoosterAccountAgeDays,
          autoModEnabled,
          allowedDomains: parseCsv(allowedDomainsRaw).map(normalizeDomain),
          presetAvatarHashes: parseCsv(presetAvatarHashesRaw).map((h) => h.toLowerCase()),
          ocrEnabled,
          ocrTimeoutMinutes: Math.max(0, ocrTimeoutMinutes),
          ocrScanTrustedMembers,
          riskyMessageDeleteEnabled,
          riskyRoleId: Option.getOrNull(riskyRoleId),
        },
      });
    }),
  );
}
