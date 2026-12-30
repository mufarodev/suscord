import { describe, expect, test } from "bun:test";
import {
  checkRiskyMessage,
  hasRiskyRole,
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
