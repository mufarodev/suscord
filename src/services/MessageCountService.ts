import { Routes } from "discord.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MessageSearchError } from "../domain/errors.ts";
import { DiscordClient } from "./DiscordClient.ts";

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5_000;

interface CacheEntry {
  readonly count: number;
  readonly expiresAtMs: number;
}

const MessageSearchReadySchema = Schema.Struct({
  total_results: Schema.Number,
});

const MessageSearchNotReadySchema = Schema.Struct({
  message: Schema.String,
  code: Schema.Number,
  retry_after: Schema.Number,
});

const MessageSearchResponseSchema = Schema.Union([
  MessageSearchReadySchema,
  MessageSearchNotReadySchema,
]);

const decodeSearchResponse = Schema.decodeUnknownEffect(MessageSearchResponseSchema);

export class MessageCountService extends Context.Service<
  MessageCountService,
  {
    readonly getAuthorMessageCount: (
      guildId: string,
      userId: string,
      bypassCache?: boolean,
    ) => Effect.Effect<number | null, MessageSearchError>;
  }
>()("suscord/services/MessageCountService") {
  static readonly layer = Layer.effect(
    MessageCountService,
    Effect.gen(function* () {
      const { client } = yield* DiscordClient;
      const cache = new Map<string, CacheEntry>();

      const setCache = (key: string, count: number, nowMs: number) => {
        if (cache.size >= MAX_CACHE_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(key, { count, expiresAtMs: nowMs + CACHE_TTL_MS });
      };

      const getAuthorMessageCount = Effect.fn("MessageCountService.getAuthorMessageCount")(
        function* (guildId: string, userId: string, bypassCache = false) {
          const nowMs = yield* Clock.currentTimeMillis;
          const key = `${guildId}:${userId}`;

          if (!bypassCache) {
            const cached = cache.get(key);
            if (cached && cached.expiresAtMs > nowMs) {
              return cached.count;
            }
          }

          const query = new URLSearchParams({
            author_id: userId,
            limit: "1",
          });

          const raw = yield* Effect.tryPromise({
            try: () => client.rest.get(Routes.guildMessagesSearch(guildId), { query }),
            catch: (cause) =>
              new MessageSearchError({
                guildId,
                userId,
                reason: "Discord Guild Message Search request failed",
                cause,
              }),
          });

          const decoded = yield* decodeSearchResponse(raw).pipe(
            Effect.mapError(
              (cause) =>
                new MessageSearchError({
                  guildId,
                  userId,
                  reason: "Unexpected Discord Guild Message Search response payload",
                  cause,
                }),
            ),
          );

          if (!("total_results" in decoded)) {
            return null;
          }

          setCache(key, decoded.total_results, nowMs);
          return decoded.total_results;
        },
      );

      return MessageCountService.of({ getAuthorMessageCount });
    }),
  );
}
