export type MediaSourceKind =
  | "attachment"
  | "embed_image"
  | "embed_thumbnail"
  | "content_link"
  | "forwarded_attachment"
  | "forwarded_embed";

export interface ScannableMediaTarget {
  readonly url: string;
  readonly source: MediaSourceKind;
  readonly label: string;
}

export interface AttachmentMediaInput {
  readonly url: string;
  readonly proxyUrl: string | null;
  readonly name: string | null;
  readonly contentType: string | null;
  readonly size: number;
}

export interface EmbedMediaInput {
  readonly imageUrl: string | null;
  readonly imageProxyUrl: string | null;
  readonly thumbnailUrl: string | null;
  readonly thumbnailProxyUrl: string | null;
}

export interface MessageMediaInput {
  readonly content: string;
  readonly attachments: ReadonlyArray<AttachmentMediaInput>;
  readonly embeds: ReadonlyArray<EmbedMediaInput>;
  readonly forwardedAttachments?: ReadonlyArray<AttachmentMediaInput>;
  readonly forwardedEmbeds?: ReadonlyArray<EmbedMediaInput>;
}

export interface ScamOcrAnalysis {
  readonly isScam: boolean;
  readonly score: number;
  readonly matchedCategories: ReadonlyArray<string>;
  readonly signals: ReadonlyArray<string>;
  readonly excerpt: string;
}

export const MAX_OCR_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TARGETS_PER_MESSAGE = 6;
const SCAM_SCORE_THRESHOLD = 7;

const IMAGE_EXTENSION_REGEX = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;
const URL_IN_TEXT_REGEX = /https?:\/\/[^\s<>()]+/gi;
const TRAILING_PUNCTUATION_REGEX = /[.,!?;:)\]>'"`]+$/;

const DIRECT_MEDIA_HOSTS = new Set<string>([
  "cdn.discordapp.com",
  "media.discordapp.net",
  "images-ext-1.discordapp.net",
  "images-ext-2.discordapp.net",
  "media.tenor.com",
  "c.tenor.com",
  "media.giphy.com",
  "i.giphy.com",
  "media0.giphy.com",
  "media1.giphy.com",
  "media2.giphy.com",
  "media3.giphy.com",
  "media4.giphy.com",
  "i.imgur.com",
  "i.redd.it",
  "pbs.twimg.com",
]);

const PRIVATE_IPV4_REGEX =
  /^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

export const isSafeFetchUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host.length === 0 ||
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "[::1]" ||
      host === "::1" ||
      host.startsWith("[fc") ||
      host.startsWith("[fd") ||
      host.startsWith("[fe80:") ||
      PRIVATE_IPV4_REGEX.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

const hasImageExtension = (rawUrlOrName: string): boolean => {
  try {
    const parsed = new URL(rawUrlOrName);
    return IMAGE_EXTENSION_REGEX.test(parsed.pathname);
  } catch {
    return IMAGE_EXTENSION_REGEX.test(rawUrlOrName);
  }
};

const isDirectMediaContentUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (IMAGE_EXTENSION_REGEX.test(parsed.pathname)) {
      return true;
    }
    return DIRECT_MEDIA_HOSTS.has(host);
  } catch {
    return false;
  }
};

const isImageAttachment = (attachment: AttachmentMediaInput): boolean => {
  if (attachment.size > MAX_OCR_IMAGE_BYTES) {
    return false;
  }
  if (attachment.contentType !== null) {
    return attachment.contentType.toLowerCase().startsWith("image/");
  }
  if (attachment.name !== null && hasImageExtension(attachment.name)) {
    return true;
  }
  return hasImageExtension(attachment.url);
};

export const extractScannableMedia = (
  input: MessageMediaInput,
): ReadonlyArray<ScannableMediaTarget> => {
  const seen = new Set<string>();
  const targets: Array<ScannableMediaTarget> = [];

  const pushTarget = (url: string | null, source: MediaSourceKind, label: string) => {
    if (url === null || targets.length >= MAX_TARGETS_PER_MESSAGE) return;
    const cleaned = url.trim().replace(TRAILING_PUNCTUATION_REGEX, "");
    if (cleaned.length === 0 || seen.has(cleaned) || !isSafeFetchUrl(cleaned)) return;
    seen.add(cleaned);
    targets.push({ url: cleaned, source, label });
  };

  for (const attachment of input.attachments) {
    if (!isImageAttachment(attachment)) continue;
    const preferredUrl = attachment.proxyUrl ?? attachment.url;
    pushTarget(preferredUrl, "attachment", attachment.name ?? "attachment");
  }

  for (const embed of input.embeds) {
    const imageUrl = embed.imageProxyUrl ?? embed.imageUrl;
    if (imageUrl !== null) {
      pushTarget(imageUrl, "embed_image", "embed image");
    }
    const thumbUrl = embed.thumbnailProxyUrl ?? embed.thumbnailUrl;
    if (thumbUrl !== null) {
      pushTarget(thumbUrl, "embed_thumbnail", "embed thumbnail");
    }
  }

  if (input.forwardedAttachments) {
    for (const attachment of input.forwardedAttachments) {
      if (!isImageAttachment(attachment)) continue;
      const preferredUrl = attachment.proxyUrl ?? attachment.url;
      pushTarget(preferredUrl, "forwarded_attachment", attachment.name ?? "forwarded attachment");
    }
  }

  if (input.forwardedEmbeds) {
    for (const embed of input.forwardedEmbeds) {
      const imageUrl = embed.imageProxyUrl ?? embed.imageUrl;
      if (imageUrl !== null) {
        pushTarget(imageUrl, "forwarded_embed", "forwarded embed image");
      }
      const thumbUrl = embed.thumbnailProxyUrl ?? embed.thumbnailUrl;
      if (thumbUrl !== null) {
        pushTarget(thumbUrl, "forwarded_embed", "forwarded embed thumbnail");
      }
    }
  }

  for (const match of input.content.matchAll(URL_IN_TEXT_REGEX)) {
    const candidate = match[0]?.replace(TRAILING_PUNCTUATION_REGEX, "");
    if (!candidate) continue;
    if (!isDirectMediaContentUrl(candidate)) continue;
    pushTarget(candidate, "content_link", "direct media link");
  }

  return targets;
};

const foldOcrConfusables = (text: string): string =>
  text
    .replaceAll("0", "o")
    .replaceAll("1", "i")
    .replaceAll("3", "e")
    .replaceAll("4", "a")
    .replaceAll("5", "s")
    .replaceAll("8", "b");

const BRAND_IMPERSONATION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bmr\.?\s*beast\b/,
  /@mr\.?\s*beast\b/,
  /\bjimmy\s+donaldson\b/,
  /\bbeast\s*(?:casino|bet|win|drop|bonus|giveaway|promo|code)\b/,
  /\bmrbeast(?:bet|win|casino|drop|bonus|vip|gift)\b/,
];

const PROMO_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:promo|bonus|gift|redeem|voucher|activation)\s*code\b/,
  /\b(?:use|enter|apply|activate)\s+(?:the\s+)?(?:promo\s+)?code\b/,
  /\bcode\s*[:-]?\s*(?:mrbeast|beast[a-z0-9]*|free\d+|win\d+|bonus\d+|vip\d+|cash\d+)\b/,
];

const CASH_LURE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:\$|usd\s*|usdt\s*)(?:[1-9]\d{2,4}(?:[.,]\d{2,3})?)\b/,
  /\b(?:500|1000|1500|2000|2500|3000|5000|10000|1,000|1,500|2,000|2,500|5,000|10,000)\s*(?:\$|usd|usdt|dollars?)\b/,
  /\b0\.[1-9]\d*\s*(?:btc|eth)\b/,
  /\b[1-9]\d*(?:\.\d+)?\s*(?:btc|eth|usdt)\b/,
  /\b(?:free\s+(?:bonus|balance|money|cash|spins?)|instant\s+withdraw(?:al)?|no\s+deposit(?:\s+bonus)?|win\s+up\s+to)\b/,
];

const GAMBLING_OR_CLAIM_PATTERNS: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["casino/gambling term", /\b(?:casino|roulette|slots|wager|jackpot|betting)\b/],
  ["withdraw/deposit prompt", /\b(?:withdraw(?:al)?|deposit)\b/],
  ["crypto casino brand", /\b(?:roobet|rollbit|bc\.?game|stake\.com)\b/],
  [
    "claim/signup CTA",
    /\b(?:claim\s+(?:now|your|here|bonus|reward|prize)|register\s+(?:now|and\s+claim)|sign\s+up\s+(?:now|and\s+(?:get|claim|receive)))\b/,
  ],
  [
    "giveaway urgency lure",
    /\b(?:first\s+(?:100|500|1000|1,000|2000|5000)\s+(?:people|users|players)|congratulations|you(?:'ve|\s+have)?\s+won|verified\s+giveaway|official\s+giveaway|sponsored\s+giveaway)\b/,
  ],
];

const DOMAIN_REGEX =
  /\b([a-z0-9][a-z0-9-]{1,30}\.(?:vip|bet|win|casino|xyz|top|club|cc|pro|io|gg|com|net|org))\b/g;

const HIGH_RISK_DOMAIN_TLD_REGEX = /\.(?:vip|bet|win|casino|xyz|top|club|cc|pro)$/;
const HIGH_RISK_DOMAIN_KEYWORD_REGEX =
  /(?:beast|win|bet|casino|spin|drop|bonus|claim|gift|cash|crypto|promo|stake|roobet)/;

export const analyzeScamOcrText = (rawText: string): ScamOcrAnalysis => {
  const collapsed = rawText.replace(/\s+/g, " ").trim();
  const excerpt = collapsed.length > 240 ? `${collapsed.slice(0, 237)}...` : collapsed;

  if (collapsed.length < 6) {
    return {
      isScam: false,
      score: 0,
      matchedCategories: [],
      signals: [],
      excerpt,
    };
  }

  const lower = collapsed.toLowerCase();
  const folded = foldOcrConfusables(lower);

  const matchedCategories: Array<string> = [];
  const signals: Array<string> = [];
  let score = 0;
  let hasScamActionSignal = false;

  if (BRAND_IMPERSONATION_PATTERNS.some((pattern) => pattern.test(lower) || pattern.test(folded))) {
    matchedCategories.push("brand_impersonation");
    signals.push("MrBeast giveaway/casino impersonation keyword");
    score += 4;
  }

  if (PROMO_CODE_PATTERNS.some((pattern) => pattern.test(lower) || pattern.test(folded))) {
    matchedCategories.push("promo_code");
    signals.push("Promo/bonus code redemption prompt");
    score += 3;
    hasScamActionSignal = true;
  }

  if (CASH_LURE_PATTERNS.some((pattern) => pattern.test(lower))) {
    matchedCategories.push("cash_lure");
    signals.push("Large cash/crypto bonus or instant payout lure");
    score += 2;
  }

  const matchedCtaLabels: Array<string> = [];
  for (const [label, pattern] of GAMBLING_OR_CLAIM_PATTERNS) {
    if (pattern.test(lower) || pattern.test(folded)) {
      matchedCtaLabels.push(label);
    }
  }
  if (matchedCtaLabels.length > 0) {
    matchedCategories.push("gambling_or_claim_cta");
    signals.push(`Scam CTA / gambling cues (${matchedCtaLabels.join(", ")})`);
    score += matchedCtaLabels.length >= 2 ? 3 : 2;
    hasScamActionSignal = true;
  }

  let highRiskDomain: string | null = null;
  let genericDomain: string | null = null;
  for (const match of lower.matchAll(DOMAIN_REGEX)) {
    const domain = match[1];
    if (!domain) continue;
    if (HIGH_RISK_DOMAIN_TLD_REGEX.test(domain) || HIGH_RISK_DOMAIN_KEYWORD_REGEX.test(domain)) {
      highRiskDomain = domain;
      break;
    }
    if (genericDomain === null) {
      genericDomain = domain;
    }
  }

  if (highRiskDomain !== null) {
    matchedCategories.push("scam_domain");
    signals.push(`Suspicious domain in image (\`${highRiskDomain}\`)`);
    score += 2;
    hasScamActionSignal = true;
  } else if (genericDomain !== null) {
    signals.push(`Domain in image (\`${genericDomain}\`)`);
    score += 1;
  }

  const isScam =
    score >= SCAM_SCORE_THRESHOLD && matchedCategories.length >= 2 && hasScamActionSignal;

  return {
    isScam,
    score,
    matchedCategories,
    signals,
    excerpt,
  };
};
