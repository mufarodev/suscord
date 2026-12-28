import path from "node:path";
import {
  Colors,
  type Guild,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { createWorker, type Worker } from "tesseract.js";
import { AppConfig } from "../config.ts";
import { DiscordApiError, OcrError } from "../domain/errors.ts";
import {
  analyzeScamOcrText,
  type AttachmentMediaInput,
  type EmbedMediaInput,
  extractScannableMedia,
  isSafeFetchUrl,
  MAX_OCR_IMAGE_BYTES,
  type ScamOcrAnalysis,
  type ScannableMediaTarget,
} from "../domain/scamOcr.ts";
import { logContainer } from "../ui/components.ts";

const FETCH_TIMEOUT_MS = 10_000;
const URL_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_URL_CACHE_ENTRIES = 500;
const MAX_SCANNED_MESSAGE_URLS = 2_000;
const MAX_DISCORD_CODEBLOCK_CHARS = 300;

const LANG_DATA_DIR = path.resolve(
  import.meta.dir,
  "../../node_modules/@tesseract.js-data/eng/4.0.0_best_int",
);

const isStaffMember = (member: GuildMember): boolean =>
  member.permissions.has(PermissionFlagsBits.Administrator) ||
  member.permissions.has(PermissionFlagsBits.ManageMessages) ||
  member.permissions.has(PermissionFlagsBits.ModerateMembers);

const sanitizeForCodeBlock = (text: string): string => {
  const cleaned = text.replaceAll("```", "'''").trim();
  if (cleaned.length <= MAX_DISCORD_CODEBLOCK_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_DISCORD_CODEBLOCK_CHARS - 3)}...`;
};

const collectMessageMedia = (message: Message): ReadonlyArray<ScannableMediaTarget> => {
  const attachments: Array<AttachmentMediaInput> = [];
  for (const attachment of message.attachments.values()) {
    attachments.push({
      url: attachment.url,
      proxyUrl: attachment.proxyURL,
      name: attachment.name,
      contentType: attachment.contentType,
      size: attachment.size,
    });
  }

  const embeds: Array<EmbedMediaInput> = [];
  for (const embed of message.embeds) {
    embeds.push({
      imageUrl: embed.image?.url ?? null,
      imageProxyUrl: embed.image?.proxyURL ?? null,
      thumbnailUrl: embed.thumbnail?.url ?? null,
      thumbnailProxyUrl: embed.thumbnail?.proxyURL ?? null,
    });
  }

  const forwardedAttachments: Array<AttachmentMediaInput> = [];
  const forwardedEmbeds: Array<EmbedMediaInput> = [];
  for (const snapshot of message.messageSnapshots.values()) {
    for (const attachment of snapshot.attachments.values()) {
      forwardedAttachments.push({
        url: attachment.url,
        proxyUrl: attachment.proxyURL,
        name: attachment.name,
        contentType: attachment.contentType,
        size: attachment.size,
      });
    }
    for (const embed of snapshot.embeds) {
      forwardedEmbeds.push({
        imageUrl: embed.image?.url ?? null,
        imageProxyUrl: embed.image?.proxyURL ?? null,
        thumbnailUrl: embed.thumbnail?.url ?? null,
        thumbnailProxyUrl: embed.thumbnail?.proxyURL ?? null,
      });
    }
  }

  return extractScannableMedia({
    content: message.content,
    attachments,
    embeds,
    forwardedAttachments,
    forwardedEmbeds,
  });
};

const fetchImageBuffer = (url: string): Effect.Effect<Buffer | null, OcrError> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "follow",
        headers: {
          "User-Agent": "Suscord-OCR/1.0",
        },
      });

      if (!response.ok) {
        return null;
      }

      if (response.url && !isSafeFetchUrl(response.url)) {
        return null;
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.startsWith("image/")) {
        return null;
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_OCR_IMAGE_BYTES) {
          return null;
        }
      }

      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_OCR_IMAGE_BYTES) {
        return null;
      }

      return Buffer.from(arrayBuffer);
    },
    catch: (cause) =>
      new OcrError({
        url,
        reason: "Failed to fetch image for OCR",
        cause,
      }),
  });

const postScamModLog = (
  guild: Guild,
  logChannelId: string | null,
  input: {
    readonly authorId: string;
    readonly authorTag: string;
    readonly channelId: string;
    readonly trigger: string;
    readonly target: ScannableMediaTarget;
    readonly actionsTaken: ReadonlyArray<string>;
    readonly analysis: ScamOcrAnalysis;
    readonly timestampMs: number;
  },
) => {
  if (!logChannelId) return Effect.void;

  const fields: Array<readonly [string, string]> = [
    ["Trigger", input.trigger],
    ["Source", `${input.target.source} (\`${input.target.label}\`)`],
    ["Score", String(input.analysis.score)],
    [
      "Actions Taken",
      input.actionsTaken.length > 0 ? input.actionsTaken.join(", ") : "Logged only",
    ],
    ["Signals", input.analysis.signals.map((s) => `• ${s}`).join("\n")],
  ];

  if (input.analysis.excerpt.length > 0) {
    fields.push(["OCR Excerpt", `\`\`\`\n${sanitizeForCodeBlock(input.analysis.excerpt)}\n\`\`\``]);
  }

  const container = logContainer({
    accentColor: Colors.Red,
    title: "Scam Image Detected (OCR)",
    summary: `<@${input.authorId}> (\`${input.authorTag}\`) posted a suspected scam image in <#${input.channelId}>.`,
    fields,
    timestampMs: input.timestampMs,
  });

  return Effect.tryPromise({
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
        operation: "ScamOcrService.postScamModLog",
        cause,
      }),
  }).pipe(
    Effect.catch((err) =>
      Effect.logWarning(`Failed to post OCR mod log in guild ${guild.id}: ${String(err.cause)}`),
    ),
  );
};

export interface ScamScanResult {
  readonly detected: boolean;
  readonly scannedCount: number;
}

export class ScamOcrService extends Context.Service<
  ScamOcrService,
  {
    readonly scanMessage: (
      message: Message,
      trigger: string,
    ) => Effect.Effect<ScamScanResult>;
  }
>()("suscord/services/ScamOcrService") {
  static readonly layer = Layer.effect(
    ScamOcrService,
    Effect.gen(function* () {
      const config = yield* AppConfig;
      const policy = config.policy;
      const ocrLock = Semaphore.makeUnsafe(1);

      const scannedMessageUrls = new Map<string, number>();
      const urlCache = new Map<
        string,
        { readonly analysis: ScamOcrAnalysis; readonly expiresAtMs: number }
      >();

      const worker: Worker | null = policy.ocrEnabled
        ? yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () =>
                createWorker("eng", 1, {
                  langPath: LANG_DATA_DIR,
                  cacheMethod: "none",
                }),
              catch: (cause) =>
                new OcrError({
                  url: "worker:init",
                  reason: "Failed to initialize Tesseract OCR worker",
                  cause,
                }),
            }).pipe(
              Effect.tap(() => Effect.logInfo("Tesseract OCR worker initialized")),
            ),
            (activeWorker) =>
              Effect.promise(() => activeWorker.terminate()).pipe(
                Effect.tap(() => Effect.logInfo("Tesseract OCR worker terminated cleanly")),
              ),
          )
        : null;

      const markScanned = (key: string, nowMs: number) => {
        if (!scannedMessageUrls.has(key) && scannedMessageUrls.size >= MAX_SCANNED_MESSAGE_URLS) {
          const oldestKey = scannedMessageUrls.keys().next().value;
          if (oldestKey !== undefined) scannedMessageUrls.delete(oldestKey);
        }
        scannedMessageUrls.set(key, nowMs);
      };

      const setCachedAnalysis = (url: string, analysis: ScamOcrAnalysis, nowMs: number) => {
        if (!urlCache.has(url) && urlCache.size >= MAX_URL_CACHE_ENTRIES) {
          const oldestKey = urlCache.keys().next().value;
          if (oldestKey !== undefined) urlCache.delete(oldestKey);
        }
        urlCache.set(url, { analysis, expiresAtMs: nowMs + URL_CACHE_TTL_MS });
      };

      const recognizeBuffer = (url: string, buffer: Buffer): Effect.Effect<string, OcrError> => {
        if (worker === null) {
          return Effect.succeed("");
        }
        return ocrLock.withPermits(1)(
          Effect.tryPromise({
            try: async () => {
              const result = await worker.recognize(buffer);
              return result.data.text;
            },
            catch: (cause) =>
              new OcrError({
                url,
                reason: "Tesseract recognition failed",
                cause,
              }),
          }),
        );
      };

      const analyzeTarget = (
        target: ScannableMediaTarget,
        nowMs: number,
      ): Effect.Effect<ScamOcrAnalysis | null> =>
        Effect.gen(function* () {
          const cached = urlCache.get(target.url);
          if (cached !== undefined && cached.expiresAtMs > nowMs) {
            return cached.analysis;
          }

          const buffer = yield* fetchImageBuffer(target.url).pipe(
            Effect.catch((err) =>
              Effect.logDebug(`OCR fetch skipped for ${target.url}: ${err.reason}`).pipe(
                Effect.as(null),
              ),
            ),
          );

          if (buffer === null) {
            return null;
          }

          const text = yield* recognizeBuffer(target.url, buffer).pipe(
            Effect.catch((err) =>
              Effect.logWarning(
                `OCR recognition failed for ${target.url}: ${err.reason} (${String(err.cause)})`,
              ).pipe(Effect.as("")),
            ),
          );

          const analysis = analyzeScamOcrText(text);
          setCachedAnalysis(target.url, analysis, nowMs);
          return analysis;
        });

      const enforceScamMatch = Effect.fn("ScamOcrService.enforceScamMatch")(function* (input: {
        readonly message: Message;
        readonly guild: Guild;
        readonly member: GuildMember | null;
        readonly trigger: string;
        readonly target: ScannableMediaTarget;
        readonly analysis: ScamOcrAnalysis;
        readonly nowMs: number;
      }) {
        const { message, guild, member, trigger, target, analysis, nowMs } = input;
        const actionsTaken: Array<string> = [];

        if (message.deletable) {
          const deleted = yield* Effect.tryPromise({
            try: async () => {
              await message.delete();
              return true;
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((err) =>
              Effect.logWarning(
                `Failed to delete scam message ${message.id} in ${guild.id}: ${String(err)}`,
              ).pipe(Effect.as(false)),
            ),
          );
          if (deleted) {
            actionsTaken.push("Message deleted");
          }
        }

        if (member !== null) {
          const reason = `Suscord OCR: suspected scam image (${analysis.matchedCategories.join(", ")})`;

          if (member.roles.cache.has(policy.trustedRoleId)) {
            const removed = yield* Effect.tryPromise({
              try: async () => {
                await member.roles.remove(policy.trustedRoleId, reason);
                return true;
              },
              catch: (cause) => cause,
            }).pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `Failed to remove trusted role from ${member.id} in ${guild.id}: ${String(err)}`,
                ).pipe(Effect.as(false)),
              ),
            );
            if (removed) {
              actionsTaken.push("Trusted role removed");
            }
          }

          if (policy.revokedRoleId !== null && !member.roles.cache.has(policy.revokedRoleId)) {
            const revokedRoleId = policy.revokedRoleId;
            const added = yield* Effect.tryPromise({
              try: async () => {
                await member.roles.add(revokedRoleId, reason);
                return true;
              },
              catch: (cause) => cause,
            }).pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `Failed to assign revoked role to ${member.id} in ${guild.id}: ${String(err)}`,
                ).pipe(Effect.as(false)),
              ),
            );
            if (added) {
              actionsTaken.push("Revoked role assigned");
            }
          }

          if (policy.ocrTimeoutMinutes > 0 && member.moderatable) {
            const timeoutMs = policy.ocrTimeoutMinutes * 60_000;
            const timedOut = yield* Effect.tryPromise({
              try: async () => {
                await member.timeout(timeoutMs, reason);
                return true;
              },
              catch: (cause) => cause,
            }).pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `Failed to timeout ${member.id} in ${guild.id}: ${String(err)}`,
                ).pipe(Effect.as(false)),
              ),
            );
            if (timedOut) {
              actionsTaken.push(`Timed out for ${policy.ocrTimeoutMinutes}m`);
            }
          }
        }

        yield* Effect.logWarning(
          `OCR scam detected from ${message.author.tag} (${message.author.id}) in ${guild.id} via ${trigger}: score=${analysis.score} categories=${analysis.matchedCategories.join(",")} actions=[${actionsTaken.join(", ")}]`,
        );

        yield* postScamModLog(guild, policy.logChannelId, {
          authorId: message.author.id,
          authorTag: message.author.tag,
          channelId: message.channelId,
          trigger,
          target,
          actionsTaken,
          analysis,
          timestampMs: nowMs,
        });
      });

      const scanMessage = Effect.fn("ScamOcrService.scanMessage")(function* (
        message: Message,
        trigger: string,
      ) {
        if (!policy.ocrEnabled || !message.guild || message.author.bot) {
          return { detected: false, scannedCount: 0 };
        }

        const guild = message.guild;
        const member =
          message.member ??
          (yield* Effect.tryPromise({
            try: () => guild.members.fetch(message.author.id),
            catch: (cause) => cause,
          }).pipe(Effect.catch(() => Effect.succeed(null))));

        if (member !== null && isStaffMember(member)) {
          return { detected: false, scannedCount: 0 };
        }

        if (
          !policy.ocrScanTrustedMembers &&
          member !== null &&
          member.roles.cache.has(policy.trustedRoleId)
        ) {
          return { detected: false, scannedCount: 0 };
        }

        const targets = collectMessageMedia(message);
        if (targets.length === 0) {
          return { detected: false, scannedCount: 0 };
        }

        const nowMs = yield* Clock.currentTimeMillis;
        let scannedCount = 0;

        for (const target of targets) {
          const dedupeKey = `${message.id}:${target.url}`;
          if (scannedMessageUrls.has(dedupeKey)) {
            continue;
          }
          markScanned(dedupeKey, nowMs);
          scannedCount += 1;

          const analysis = yield* analyzeTarget(target, nowMs);
          if (analysis?.isScam) {
            yield* enforceScamMatch({
              message,
              guild,
              member,
              trigger,
              target,
              analysis,
              nowMs,
            });
            return { detected: true, scannedCount };
          }
        }

        return { detected: false, scannedCount };
      });

      return ScamOcrService.of({ scanMessage });
    }),
  );
}
