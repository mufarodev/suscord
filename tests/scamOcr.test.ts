import { describe, expect, test } from "bun:test";
import {
  analyzeScamOcrText,
  extractScannableMedia,
  isSafeFetchUrl,
  MAX_OCR_IMAGE_BYTES,
} from "../src/domain/scamOcr.ts";

describe("isSafeFetchUrl", () => {
  test("allows public http and https URLs", () => {
    expect(isSafeFetchUrl("https://cdn.discordapp.com/attachments/1/2/scam.png")).toBe(true);
    expect(isSafeFetchUrl("https://media.tenor.com/abc/mrbeast.gif")).toBe(true);
  });

  test("rejects loopback, private IPs, local domains, and non-http protocols", () => {
    expect(isSafeFetchUrl("http://127.0.0.1/scam.png")).toBe(false);
    expect(isSafeFetchUrl("http://localhost:8080/scam.gif")).toBe(false);
    expect(isSafeFetchUrl("http://10.0.0.5/a.png")).toBe(false);
    expect(isSafeFetchUrl("http://192.168.1.10/a.png")).toBe(false);
    expect(isSafeFetchUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafeFetchUrl("http://172.16.0.1/a.png")).toBe(false);
    expect(isSafeFetchUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeFetchUrl("ftp://example.com/a.png")).toBe(false);
  });
});

describe("extractScannableMedia", () => {
  test("extracts standard image attachments, preferring proxyUrl, and skips non-images and oversized files", () => {
    const targets = extractScannableMedia({
      content: "",
      attachments: [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/pic1.png",
          proxyUrl: "https://media.discordapp.net/attachments/1/2/pic1.png",
          name: "pic1.png",
          contentType: "image/png",
          size: 120_000,
        },
        {
          url: "https://cdn.discordapp.com/attachments/1/2/notes.txt",
          proxyUrl: "https://media.discordapp.net/attachments/1/2/notes.txt",
          name: "notes.txt",
          contentType: "text/plain",
          size: 500,
        },
        {
          url: "https://cdn.discordapp.com/attachments/1/2/huge.gif",
          proxyUrl: null,
          name: "huge.gif",
          contentType: "image/gif",
          size: MAX_OCR_IMAGE_BYTES + 1,
        },
      ],
      embeds: [],
    });

    expect(targets).toEqual([
      {
        url: "https://media.discordapp.net/attachments/1/2/pic1.png",
        source: "attachment",
        label: "pic1.png",
      },
    ]);
  });

  test("extracts embed images, embed thumbnails (GIF previews), direct GIF links in edited content, and forwarded media without duplicates", () => {
    const targets = extractScannableMedia({
      content:
        "check this out https://example.com/mrbeast-promo.gif and https://media.tenor.com/xyz/beast.gif!",
      attachments: [],
      embeds: [
        {
          imageUrl: null,
          imageProxyUrl: null,
          thumbnailUrl: "https://media.tenor.com/xyz/beast.gif",
          thumbnailProxyUrl: "https://images-ext-1.discordapp.net/external/abc/beast.gif",
        },
        {
          imageUrl: "https://example.com/mrbeast-promo.gif",
          imageProxyUrl: null,
          thumbnailUrl: null,
          thumbnailProxyUrl: null,
        },
      ],
      forwardedAttachments: [
        {
          url: "https://cdn.discordapp.com/attachments/9/8/fwd.webp",
          proxyUrl: "https://media.discordapp.net/attachments/9/8/fwd.webp",
          name: "fwd.webp",
          contentType: "image/webp",
          size: 42_000,
        },
      ],
    });

    expect(targets).toEqual([
      {
        url: "https://images-ext-1.discordapp.net/external/abc/beast.gif",
        source: "embed_thumbnail",
        label: "embed thumbnail",
      },
      {
        url: "https://example.com/mrbeast-promo.gif",
        source: "embed_image",
        label: "embed image",
      },
      {
        url: "https://media.discordapp.net/attachments/9/8/fwd.webp",
        source: "forwarded_attachment",
        label: "fwd.webp",
      },
      {
        url: "https://media.tenor.com/xyz/beast.gif",
        source: "content_link",
        label: "direct media link",
      },
    ]);
  });
});

describe("analyzeScamOcrText", () => {
  test("detects classic MrBeast promo code + $2500 casino scam screenshot", () => {
    const result = analyzeScamOcrText(
      "MrBeast @MrBeast\nOfficial Giveaway! Use promo code BEAST to claim $2,500 free bonus at beastwin.vip — instant withdraw!",
    );

    expect(result.isScam).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(7);
    expect(result.matchedCategories).toContain("brand_impersonation");
    expect(result.matchedCategories).toContain("promo_code");
    expect(result.matchedCategories).toContain("scam_domain");
  });

  test("detects MrBeast scam GIF even with OCR confusable character errors", () => {
    const result = analyzeScamOcrText(
      "MR8EAST CA5IN0\nU5E PR0M0 CODE: MR8EAST\nFREE $2500 BONU5 - W1THDRAW NOW",
    );

    expect(result.isScam).toBe(true);
    expect(result.matchedCategories).toContain("brand_impersonation");
    expect(result.matchedCategories).toContain("promo_code");
  });

  test("detects MrBeast balance screenshot with withdraw/deposit and scam domain", () => {
    const result = analyzeScamOcrText(
      "MRBEAST\nBalance: $2,500.00 USDT\nWITHDRAW   DEPOSIT\nbeastbet.com",
    );

    expect(result.isScam).toBe(true);
    expect(result.matchedCategories).toContain("brand_impersonation");
    expect(result.matchedCategories).toContain("gambling_or_claim_cta");
  });

  test("detects generic crypto casino promo code giveaway scam", () => {
    const result = analyzeScamOcrText(
      "CONGRATULATIONS! Use promo code WIN2500 to claim $2500 free bonus at casinowin.vip — instant withdraw, first 1000 users!",
    );

    expect(result.isScam).toBe(true);
    expect(result.matchedCategories).toContain("promo_code");
    expect(result.matchedCategories).toContain("cash_lure");
    expect(result.matchedCategories).toContain("scam_domain");
  });

  test("does NOT flag a normal MrBeast YouTube thumbnail with a dollar figure", () => {
    const result = analyzeScamOcrText("MrBeast $10,000 Hotel Challenge");
    expect(result.isScam).toBe(false);
  });

  test("does NOT flag a normal MrBeast meme", () => {
    const result = analyzeScamOcrText("MRBEAST gave away a car to a random subscriber");
    expect(result.isScam).toBe(false);
  });

  test("does NOT flag a regular store discount code screenshot", () => {
    const result = analyzeScamOcrText("Use promo code SAVE10 for 10% off your order at example.com");
    expect(result.isScam).toBe(false);
  });

  test("does NOT flag a normal crypto price chart or short noisy OCR", () => {
    expect(analyzeScamOcrText("BTC $65,000 +2.4%").isScam).toBe(false);
    expect(analyzeScamOcrText("[\nAo\n").isScam).toBe(false);
  });
});
