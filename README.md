<img src="assets/icon.png" width="64" height="64" alt="Suscord">

# suscord

Stateless Discord role-gating bot for embeds, links, and file attachments.

## How it works

Keep **Embed Links** and **Attach Files** disabled on `@everyone`, and enable them on a dedicated Trusted role. Suscord grants and revokes that role using Discord's own member metadata—no database required.

- **Disqualifiers:** holds the configured revoked role, pending membership screening, active timeout, or Discord AutoMod profile quarantine.
- **Qualification:**
  - Account age ≥ `MIN_ACCOUNT_AGE_DAYS` and server tenure ≥ `MIN_SERVER_TENURE_DAYS` (plus `REJOIN_EXTRA_TENURE_DAYS` if `DidRejoin` is set)
  - Historical server message count ≥ `MIN_MESSAGES`, fetched on demand via Discord's Guild Message Search endpoint (`GET /guilds/{id}/messages/search?author_id=...&limit=1`) only after account age and tenure pass
  - Server booster with account age ≥ `MIN_BOOSTER_ACCOUNT_AGE_DAYS` (optional)
  - Holds any role in `BYPASS_ROLE_IDS`
- **Just-in-time evaluation:** checks members on activity (`MessageCreate`, `VoiceStateUpdate`), `GuildMemberAdd`, `GuildMemberUpdate`, `/trust check`, or a claim button posted via `/suscord panel`. Does not bulk-fetch guild members.
- **Optional AutoMod rule:** when `AUTOMOD_ENABLED=true`, syncs a Discord AutoMod keyword rule blocking unapproved links while exempting the trusted and bypass roles.
- **Scam Image OCR:** when `OCR_ENABLED=true`, scans image/GIF attachments, embed images/thumbnails, direct media links, forwarded attachments, and message edits (`MessageCreate` + `MessageUpdate`) with offline Tesseract OCR to detect MrBeast/crypto-casino giveaway scam images, deleting the message, revoking trust, optionally timing out the account, and logging to `LOG_CHANNEL_ID`.
- **Risky Link/Attachment Auto-Delete:** when `RISKY_MESSAGE_DELETE_ENABLED=true`, deletes messages (including forwarded content/attachments) on `MessageCreate` and `MessageUpdate` whenever a member with the `risky` role (case-insensitive, or pinned via `RISKY_ROLE_ID`) sends any link or attachment, logging to `LOG_CHANNEL_ID`. Use `/risky add <user> [duration] [reason]` to assign the role permanently or for a specified duration (persisted in `RISKY_EXPIRATIONS_PATH`, defaulting to `data/risky-expirations.json`, and mounted on a Docker volume in `alchemy.run.ts`).

## Commands

| Command | Permission | Description |
| --- | --- | --- |
| `/trust check [user]` | Everyone | Show eligibility and grant the trusted role if qualified |
| `/trust grant <user> [reason]` | Moderate Members | Grant the trusted role and clear the revoked role |
| `/trust revoke <user> [reason]` | Moderate Members | Remove the trusted role and assign the revoked role |
| `/trust reset <user>` | Moderate Members | Clear the revoked role and re-evaluate |
| `/risky add <user> [duration] [reason]` | Moderate Members | Assign the risky role permanently or temporarily (e.g. `30m`, `6h`, `7d`, `1d12h`) |
| `/risky remove <user> [reason]` | Moderate Members | Remove the risky role and cancel any pending expiration |
| `/risky status <user>` | Moderate Members | Show whether a member has the risky role and when it expires |
| `/suscord status` | Manage Server | Show active environment policy |
| `/suscord automod-sync` | Manage Server | Sync the managed Discord AutoMod rule |
| `/suscord panel` | Manage Server | Post a "Check / Claim Trusted Role" button in the current channel |
| `Whitelist Link` *(Message menu)* | Manage Server | Add a link/domain from a message to the AutoMod allow list |
| `Blacklist Link` *(Message menu)* | Manage Server | Remove a link/domain from the AutoMod allow list and block it in the keyword filter |

## Discord setup

1. Enable **Server Members Intent** in the Discord Developer Portal.
2. Enable **Message Content Intent** if `OCR_ENABLED=true`, `RISKY_MESSAGE_DELETE_ENABLED=true`, or `MIN_MESSAGES > 0` (required for reading message attachments/embeds/links and Discord's Guild Message Search endpoint).
3. Invite the bot with `bot` and `applications.commands` scopes and these permissions:
   - `Manage Roles` (bot role must sit above the trusted and revoked roles)
   - `Manage Messages` (to delete risky or OCR-detected scam messages)
   - `Moderate Members` (optional, for `OCR_TIMEOUT_MINUTES > 0`)
   - `Read Message History` (if `MIN_MESSAGES > 0`)
   - `Manage Guild` (only if `AUTOMOD_ENABLED=true`)
   - `View Channels`, `Send Messages`

## Configuration

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Required variables: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `TRUSTED_ROLE_ID`. See [`.env.example`](./.env.example) for optional thresholds, role IDs, log channel, and AutoMod settings.

## Running

```bash
bun install
bun run dev
```

## Docker deployment (Alchemy)

```bash
bun run alchemy:plan
bun run alchemy:deploy
bun run alchemy:destroy
```

## Development

```bash
bun run lint
bun run typecheck
bun test
```
