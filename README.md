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

## Commands

| Command | Permission | Description |
| --- | --- | --- |
| `/trust check [user]` | Everyone | Show eligibility and grant the trusted role if qualified |
| `/trust grant <user> [reason]` | Moderate Members | Grant the trusted role and clear the revoked role |
| `/trust revoke <user> [reason]` | Moderate Members | Remove the trusted role and assign the revoked role |
| `/trust reset <user>` | Moderate Members | Clear the revoked role and re-evaluate |
| `/suscord status` | Manage Server | Show active environment policy |
| `/suscord automod-sync` | Manage Server | Sync the managed Discord AutoMod rule |
| `/suscord panel` | Manage Server | Post a "Check / Claim Trusted Role" button in the current channel |
| `Whitelist Link` *(Message menu)* | Manage Server | Add a link/domain from a message to the AutoMod allow list |
| `Blacklist Link` *(Message menu)* | Manage Server | Remove a link/domain from the AutoMod allow list and block it in the keyword filter |

## Discord setup

1. Enable **Server Members Intent** in the Discord Developer Portal.
2. Enable **Message Content Intent** if `MIN_MESSAGES > 0` (required by Discord's Guild Message Search endpoint; set `MIN_MESSAGES=0` to skip).
3. Invite the bot with `bot` and `applications.commands` scopes and these permissions:
   - `Manage Roles` (bot role must sit above the trusted and revoked roles)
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
