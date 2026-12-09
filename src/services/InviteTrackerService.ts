import { type Guild, type Invite } from "discord.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const INVITE_BURST_WINDOW_MS = 10 * 60 * 1000;

interface CachedInvite {
  readonly uses: number;
  readonly inviterId: string | null;
}

export interface ResolvedJoinInvite {
  readonly code: string;
  readonly inviterId: string | null;
  readonly uses: number;
  readonly recentJoinsOnInvite: number;
}

export class InviteTrackerService extends Context.Service<
  InviteTrackerService,
  {
    readonly primeGuild: (guild: Guild) => Effect.Effect<void>;
    readonly handleInviteCreate: (invite: Invite) => Effect.Effect<void>;
    readonly handleInviteDelete: (invite: Invite) => Effect.Effect<void>;
    readonly resolveJoinInvite: (guild: Guild) => Effect.Effect<ResolvedJoinInvite | null>;
  }
>()("suscord/services/InviteTrackerService") {
  static readonly layer = Layer.sync(InviteTrackerService, () => {
    const cache = new Map<string, Map<string, CachedInvite>>();
    const recentJoinsByInvite = new Map<string, Array<number>>();

    const snapshotGuild = Effect.fn("InviteTrackerService.snapshotGuild")(function* (guild: Guild) {
      return yield* Effect.tryPromise({
        try: async () => {
          const invites = await guild.invites.fetch();
          const map = new Map<string, CachedInvite>();
          for (const invite of invites.values()) {
            map.set(invite.code, {
              uses: invite.uses ?? 0,
              inviterId: invite.inviterId ?? null,
            });
          }
          return map;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((err) =>
          Effect.logWarning(
            `Invite fetch unavailable in guild ${guild.id} (needs Manage Guild): ${String(err)}`,
          ).pipe(Effect.as(null)),
        ),
      );
    });

    const recordInviteBurst = (guildId: string, code: string, nowMs: number): number => {
      const key = `${guildId}:${code}`;
      const cutoff = nowMs - INVITE_BURST_WINDOW_MS;
      const timestamps = (recentJoinsByInvite.get(key) ?? []).filter((ts) => ts >= cutoff);
      timestamps.push(nowMs);
      recentJoinsByInvite.set(key, timestamps);
      return timestamps.length;
    };

    const primeGuild = Effect.fn("InviteTrackerService.primeGuild")(function* (guild: Guild) {
      const snapshot = yield* snapshotGuild(guild);
      if (snapshot !== null) {
        cache.set(guild.id, snapshot);
        yield* Effect.logInfo(`Cached ${snapshot.size} invite(s) for guild ${guild.id}`);
      }
    });

    const handleInviteCreate = (invite: Invite): Effect.Effect<void> =>
      Effect.sync(() => {
        if (!invite.guild) return;
        const guildMap = cache.get(invite.guild.id) ?? new Map<string, CachedInvite>();
        guildMap.set(invite.code, {
          uses: invite.uses ?? 0,
          inviterId: invite.inviterId ?? null,
        });
        cache.set(invite.guild.id, guildMap);
      });

    const handleInviteDelete = (invite: Invite): Effect.Effect<void> =>
      Effect.sync(() => {
        if (!invite.guild) return;
        cache.get(invite.guild.id)?.delete(invite.code);
      });

    const resolveJoinInvite = Effect.fn("InviteTrackerService.resolveJoinInvite")(function* (
      guild: Guild,
    ) {
      const previous = cache.get(guild.id);
      const current = yield* snapshotGuild(guild);
      if (current === null) return null;

      cache.set(guild.id, current);
      if (!previous) return null;

      const nowMs = yield* Clock.currentTimeMillis;

      for (const [code, next] of current.entries()) {
        const prev = previous.get(code);
        if (next.uses > (prev?.uses ?? 0)) {
          const recentJoinsOnInvite = recordInviteBurst(guild.id, code, nowMs);
          return {
            code,
            inviterId: next.inviterId,
            uses: next.uses,
            recentJoinsOnInvite,
          };
        }
      }

      // Single-use invite that disappeared immediately upon use
      for (const [code, prev] of previous.entries()) {
        if (!current.has(code)) {
          const recentJoinsOnInvite = recordInviteBurst(guild.id, code, nowMs);
          return {
            code,
            inviterId: prev.inviterId,
            uses: prev.uses + 1,
            recentJoinsOnInvite,
          };
        }
      }

      return null;
    });

    return InviteTrackerService.of({
      primeGuild,
      handleInviteCreate,
      handleInviteDelete,
      resolveJoinInvite,
    });
  });
}
