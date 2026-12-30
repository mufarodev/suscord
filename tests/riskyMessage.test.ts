import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
  checkRiskyMessage,
  findRiskyRole,
  formatRiskyDuration,
  hasRiskyRole,
  parseRiskyDuration,
  parseRiskyExpirationsJson,
  serializeRiskyExpirationsJson,
  type RiskyMessageCheckInput,
} from "../src/domain/riskyMessage.ts";

const riskyRole = { id: "role-risky", name: "Risky" };
const memberRole = { id: "role-member", name: "Member" };

const baseInput = (
  overrides: Partial<RiskyMessageCheckInput> = {},
): RiskyMessageCheckInput => ({
  content: "",
  attachmentCount: 0,
  embedUrls: [],
  memberRoles: [riskyRole],
  riskyRoleId: null,
  ...overrides,
});

describe("hasRiskyRole", () => {
  test("matches role named 'risky' case-insensitively when RISKY_ROLE_ID is unset", () => {
    expect(hasRiskyRole([{ id: "1", name: "risky" }], null)).toBe(true);
    expect(hasRiskyRole([{ id: "1", name: "Risky" }], null)).toBe(true);
    expect(hasRiskyRole([{ id: "1", name: " RISKY " }], null)).toBe(true);
    expect(hasRiskyRole([memberRole], null)).toBe(false);
    expect(hasRiskyRole([], null)).toBe(false);
  });

  test("matches only the pinned role ID when RISKY_ROLE_ID is configured", () => {
    expect(hasRiskyRole([{ id: "role-123", name: "custom" }], "role-123")).toBe(true);
    expect(hasRiskyRole([riskyRole], "role-123")).toBe(false);
  });
});

describe("checkRiskyMessage", () => {
  test("does not delete messages from members without the risky role", () => {
    const result = checkRiskyMessage(
      baseInput({
        content: "https://example.com",
        attachmentCount: 1,
        memberRoles: [memberRole],
      }),
    );

    expect(result.hasRiskyRole).toBe(false);
    expect(result.shouldDelete).toBe(false);
  });

  test("does not delete plain text messages from members with the risky role", () => {
    const result = checkRiskyMessage(
      baseInput({
        content: "just saying hi to everyone",
      }),
    );

    expect(result.hasRiskyRole).toBe(true);
    expect(result.hasLink).toBe(false);
    expect(result.hasAttachment).toBe(false);
    expect(result.shouldDelete).toBe(false);
  });

  test("deletes any link (http, https, www, invite, embed) from a risky member", () => {
    for (const content of [
      "https://github.com/mufarodev/suscord",
      "http://example.com",
      "check www.example.com/page",
      "join discord.gg/abc123",
      "https://discord.com/invite/xyz",
    ]) {
      const result = checkRiskyMessage(baseInput({ content }));
      expect(result.hasLink).toBe(true);
      expect(result.shouldDelete).toBe(true);
    }

    const embedOnly = checkRiskyMessage(
      baseInput({
        content: "",
        embedUrls: ["https://example.com/image.png"],
      }),
    );
    expect(embedOnly.hasLink).toBe(true);
    expect(embedOnly.shouldDelete).toBe(true);
  });

  test("deletes any attachment from a risky member", () => {
    const result = checkRiskyMessage(
      baseInput({
        content: "",
        attachmentCount: 1,
      }),
    );

    expect(result.hasAttachment).toBe(true);
    expect(result.hasLink).toBe(false);
    expect(result.shouldDelete).toBe(true);
  });

  test("deletes messages with both a link and attachment from a risky member", () => {
    const result = checkRiskyMessage(
      baseInput({
        content: "look https://example.com",
        attachmentCount: 2,
      }),
    );

    expect(result.hasLink).toBe(true);
    expect(result.hasAttachment).toBe(true);
    expect(result.shouldDelete).toBe(true);
  });

  test("deletes forwarded links or attachments from a risky member", () => {
    const fwdLink = checkRiskyMessage(
      baseInput({
        forwardedContents: ["https://example.com"],
      }),
    );
    expect(fwdLink.hasLink).toBe(true);
    expect(fwdLink.shouldDelete).toBe(true);

    const fwdAttachment = checkRiskyMessage(
      baseInput({
        forwardedAttachmentCount: 1,
      }),
    );
    expect(fwdAttachment.hasAttachment).toBe(true);
    expect(fwdAttachment.shouldDelete).toBe(true);
  });

  test("ignores plain text with dots that are not URLs", () => {
    const result = checkRiskyMessage(
      baseInput({
        content: "hmm... wait, e.g. that looks fine. Done!",
      }),
    );

    expect(result.hasLink).toBe(false);
    expect(result.shouldDelete).toBe(false);
  });
});

describe("findRiskyRole", () => {
  test("returns the matching role object or null", () => {
    expect(findRiskyRole([memberRole, riskyRole], null)).toEqual(riskyRole);
    expect(findRiskyRole([memberRole], null)).toBeNull();
    expect(findRiskyRole([memberRole, riskyRole], memberRole.id)).toEqual(memberRole);
  });
});

describe("parseRiskyDuration", () => {
  test("parses permanent keywords", () => {
    for (const raw of ["permanent", "PERM", " forever ", "indefinite", "none"]) {
      expect(parseRiskyDuration(raw)).toEqual({ ok: true, kind: "permanent" });
    }
  });

  test("parses single and compound durations", () => {
    expect(parseRiskyDuration("30s")).toEqual({ ok: true, kind: "temporary", durationMs: 30_000 });
    expect(parseRiskyDuration("15m")).toEqual({
      ok: true,
      kind: "temporary",
      durationMs: 15 * 60_000,
    });
    expect(parseRiskyDuration("6 hours")).toEqual({
      ok: true,
      kind: "temporary",
      durationMs: 6 * 3_600_000,
    });
    expect(parseRiskyDuration("1d12h30m")).toEqual({
      ok: true,
      kind: "temporary",
      durationMs: 86_400_000 + 12 * 3_600_000 + 30 * 60_000,
    });
    expect(parseRiskyDuration("1w 2 days")).toEqual({
      ok: true,
      kind: "temporary",
      durationMs: 9 * 86_400_000,
    });
  });

  test("rejects empty, invalid, too-short, and too-long durations", () => {
    expect(parseRiskyDuration("").ok).toBe(false);
    expect(parseRiskyDuration("   ").ok).toBe(false);
    expect(parseRiskyDuration("abc").ok).toBe(false);
    expect(parseRiskyDuration("2h extra").ok).toBe(false);
    expect(parseRiskyDuration("-1d").ok).toBe(false);
    expect(parseRiskyDuration("2x").ok).toBe(false);
    expect(parseRiskyDuration("5s").ok).toBe(false);
    expect(parseRiskyDuration("0m").ok).toBe(false);
    expect(parseRiskyDuration("366d").ok).toBe(false);
  });
});

describe("formatRiskyDuration", () => {
  test("formats durations cleanly", () => {
    expect(formatRiskyDuration(45_000)).toBe("45s");
    expect(formatRiskyDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatRiskyDuration(9 * 86_400_000 + 3_600_000)).toBe("1w 2d 1h");
  });
});

describe("risky expirations JSON store", () => {
  test("round-trips serialized entries through schema validation", async () => {
    const entries = [
      {
        guildId: "111",
        userId: "222",
        roleId: "333",
        expiresAtMs: 1_800_000_000_000,
        assignedAtMs: 1_799_000_000_000,
      },
    ];
    const json = serializeRiskyExpirationsJson(entries);
    const parsed = await Effect.runPromise(parseRiskyExpirationsJson(json));
    expect(parsed).toEqual({ version: 1, entries });
  });

  test("rejects malformed or wrong-version JSON payloads", async () => {
    const badVersion = await Effect.runPromise(
      parseRiskyExpirationsJson(JSON.stringify({ version: 2, entries: [] })).pipe(Effect.result),
    );
    expect(badVersion._tag).toBe("Failure");

    const badJson = await Effect.runPromise(
      parseRiskyExpirationsJson("{not-json").pipe(Effect.result),
    );
    expect(badJson._tag).toBe("Failure");
  });
});
