import * as Schema from "effect/Schema";

export class DiscordApiError extends Schema.TaggedError<DiscordApiError>()("DiscordApiError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export class AutoModSyncError extends Schema.TaggedError<AutoModSyncError>()("AutoModSyncError", {
  guildId: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class MessageSearchError extends Schema.TaggedError<MessageSearchError>()(
  "MessageSearchError",
  {
    guildId: Schema.String,
    userId: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OcrError extends Schema.TaggedError<OcrError>()("OcrError", {
  url: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
