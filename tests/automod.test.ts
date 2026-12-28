import { describe, expect, test } from "bun:test";
import {
  applyLinkListAction,
  extractLinkTargets,
  mergeAllowListOnSync,
  normalizeLinkTarget,
} from "../src/domain/automod.ts";

describe("normalizeLinkTarget & extractLinkTargets", () => {
  test("extracts and normalizes domains, www links, and embed URLs without duplicates", () => {
    const content =
      "Check out https://www.Example.com/path?x=1, https://example.com/other, and www.docs.rs/effect!";
    const targets = extractLinkTargets(content, ["https://github.com/mufarodev/suscord"]);
    expect(targets).toEqual(["example.com", "docs.rs", "github.com"]);
  });

  test("preserves invite codes for discord invite links instead of matching all of discord.gg", () => {
    const content =
      "Join discord.gg/Partner123 or https://discord.com/invite/BadServer! Also <https://sub.domain.org/a>.";
    const targets = extractLinkTargets(content);
    expect(targets).toEqual(["discord.gg/partner123", "discord.com/invite/badserver", "sub.domain.org"]);
  });

  test("ignores invalid or empty candidates", () => {
    expect(normalizeLinkTarget("not-a-domain")).toBe("");
    expect(extractLinkTargets("just plain text with no links")).toEqual([]);
  });
});

describe("applyLinkListAction", () => {
  test("whitelisting adds to allowList and removes from keywordFilter", () => {
    const result = applyLinkListAction({
      allowList: ["*github.com*"],
      keywordFilter: ["*example.com*"],
      targets: ["example.com", "github.com"],
      action: "whitelist",
    });

    expect(result.changed).toBe(true);
    expect(result.applied).toEqual(["example.com"]);
    expect(result.alreadySet).toEqual(["github.com"]);
    expect(result.allowList).toEqual(["*github.com*", "*example.com*"]);
    expect(result.keywordFilter).toEqual([]);
  });

  test("blacklisting removes from allowList and adds to keywordFilter", () => {
    const result = applyLinkListAction({
      allowList: ["*github.com*", "*tenor.com*"],
      keywordFilter: [],
      targets: ["tenor.com", "phish.xyz"],
      action: "blacklist",
    });

    expect(result.changed).toBe(true);
    expect(result.applied).toEqual(["tenor.com", "phish.xyz"]);
    expect(result.allowList).toEqual(["*github.com*"]);
    expect(result.keywordFilter).toEqual(["*tenor.com*", "*phish.xyz*"]);
  });

  test("reports alreadySet with changed=false when no modification is needed", () => {
    const result = applyLinkListAction({
      allowList: ["*github.com*"],
      keywordFilter: ["*scam.net*"],
      targets: ["scam.net"],
      action: "blacklist",
    });

    expect(result.changed).toBe(false);
    expect(result.applied).toEqual([]);
    expect(result.alreadySet).toEqual(["scam.net"]);
  });
});

describe("mergeAllowListOnSync", () => {
  test("preserves runtime whitelisted domains and respects blacklisted domains across sync", () => {
    const merged = mergeAllowListOnSync({
      existingAllowList: ["*github.com*", "*partner.dev*"],
      existingKeywordFilter: ["*tenor.com*"],
      configuredDomains: ["github.com", "tenor.com", "youtube.com"],
    });

    expect(merged).toEqual(["*github.com*", "*partner.dev*", "*youtube.com*"]);
  });
});
