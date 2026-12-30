import { writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dump as stringifyYaml, load as parseYaml } from "js-yaml";
import { Logger } from "tslog";
import { type ArgsOf, Discord, On } from "discordx";
import {
  type Client,
  EmbedBuilder,
  Events,
  type Message,
  type MessageReaction,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from "discord.js";
import { getGuildConfig } from "./config";
import type { BotConfig, GuildConfig, GuildRole } from "./types";

const logger = new Logger({ name: "roleMessage" });

const CONFIG_PATH = resolve("config.yaml");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fetch a full Message from a Message<boolean> or PartialMessage. */
async function resolveMessageFromReaction(
  msg: Message<boolean> | PartialMessage,
): Promise<Message<true>> {
  return msg.partial ? ((await msg.fetch()) as Message<true>) : (msg as unknown as Message<true>);
}

/** Fetch a full Reaction from a possible partial. */
async function resolveReaction(
  react: MessageReaction | PartialMessageReaction,
): Promise<MessageReaction> {
  return react.partial ? await react.fetch() : (react as MessageReaction);
}

/**
 * Compute a canonical identity key for an emoji so that a configured emoji
 * string and a live reaction emoji can be compared reliably.
 *
 * Custom (guild) emojis are uniquely identified by their snowflake ID, which
 * appears in every common config form (`<:name:id>`, `<a:name:id>`,
 * `name:id`, `a:name:id`, or a bare ID). Unicode emojis are keyed by the
 * codepoint string itself.
 *
 * Returns `null` only for an empty string (no valid emoji).
 */
export function emojiKey(
  emoji: { id?: string | null; name?: string | null } | string,
): string | null {
  if (typeof emoji === "string") {
    const trimmed = emoji.trim();
    if (!trimmed) return null;
    // Extract the snowflake ID from any common custom-emoji string form.
    const id = trimmed.match(/(?:^|[<:])(\d{15,21})(?:>|$)/);
    return id ? id[1]! : trimmed;
  }
  // Reaction emoji: prefer the unique snowflake ID when present, otherwise
  // fall back to the (unicode) name.
  return emoji.id ?? emoji.name ?? null;
}

/**
 * Find the configured role whose emoji matches the given reaction emoji.
 * Matching is keyed by canonical emoji identity (snowflake ID for custom
 * emojis, codepoint for unicode) so custom emojis are never misread as
 * unconfigured.
 */
export function findRoleByEmoji(
  roles: GuildRole[],
  emoji: { id?: string | null; name?: string | null } | string,
): GuildRole | undefined {
  const key = emojiKey(emoji);
  if (key === null) return undefined;
  return roles.find((r) => emojiKey(r.emoji) === key);
}

/** Persist changes to config.yaml on disk. */
function writeConfig(config: BotConfig): void {
  const yaml = stringifyYaml(config, { indent: 2 });
  writeFileSync(CONFIG_PATH, yaml, "utf-8");
}

/** Build the role-assignment embed for a guild. */
export function buildEmbed(roles: GuildConfig["auto_role"]["roles"]): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("Role Assignment")
    .setDescription("React with an emoji to get the corresponding role.")
    .setColor(0x0099ff);

  for (const role of roles) {
    embed.addFields({
      name: `${role.emoji} ${role.name}`,
      value: ``,
    });
  }

  return embed;
}

// ---------------------------------------------------------------------------
// Exported API
// ---------------------------------------------------------------------------

/**
 * Ensure a role-reaction message exists for the given guild.
 *
 * - If `message_id` is already set and the message can be fetched, update it.
 * - Otherwise, send a new message and persist `message_id` + `channel_id`.
 */
export async function ensureRoleMessage(
  client: Client<true>,
  guildConfig: GuildConfig,
): Promise<void> {
  const guild = client.guilds.cache.get(guildConfig.guild_id);
  if (!guild) {
    logger.warn(`[ensureRoleMessage] Guild ${guildConfig.guild_id} not found in cache`);
    return;
  }

  const { channel_id, message_id, roles } = guildConfig.auto_role;

  // Try to fetch existing message
  let message: Message<true> | null = null;

  if (message_id && channel_id) {
    try {
      const channel = await guild.channels.fetch(channel_id);
      if (channel?.isTextBased()) {
        const fetched = await channel.messages.fetch(message_id);
        message = fetched as Message<true>;
      }
    } catch {
      // Message not found or channel inaccessible — send a new one
      message = null;
    }
  }

  if (message) {
    // Update existing message
    await updateRoleMessageForMessage(message, guildConfig);
    return;
  }

  // Send a new message
  const targetChannel = channel_id ? await guild.channels.fetch(channel_id) : guild.systemChannel;

  if (!targetChannel?.isTextBased()) {
    logger.warn(`[ensureRoleMessage] No suitable channel for guild ${guildConfig.guild_id}`);
    return;
  }

  const embed = buildEmbed(roles);
  message = (await targetChannel.send({ embeds: [embed] })) as Message<true>;

  // Add reactions for each configured role
  for (const role of roles) {
    await message.react(role.emoji);
  }

  // Persist the new message and channel IDs
  try {
    const config = parseYaml(readFileSync(CONFIG_PATH, "utf-8")) as BotConfig;
    const stored = config.bot.guilds.find((g) => g.guild_id === guildConfig.guild_id);
    if (stored) {
      stored.auto_role.channel_id = targetChannel.id;
      stored.auto_role.message_id = message.id;
      writeConfig(config);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EROFS" || code === "EACCES") {
      logger.warn(
        `[ensureRoleMessage] Could not persist message_id ${message.id} to ${CONFIG_PATH} (${code}); update config.yaml manually.`,
      );
    } else {
      logger.error(`[ensureRoleMessage] Failed to persist message_id ${message.id}:`, err);
    }
  }
}

/**
 * Update an existing role-reaction message for a guild.
 * Rebuilds the embed and syncs reactions.
 */
export async function updateRoleMessage(
  client: Client<true>,
  guildConfig: GuildConfig,
): Promise<void> {
  const guild = client.guilds.cache.get(guildConfig.guild_id);
  if (!guild) return;

  const { channel_id, message_id } = guildConfig.auto_role;
  if (!message_id || !channel_id) {
    // No message exists yet — delegate to ensure
    return ensureRoleMessage(client, guildConfig);
  }

  try {
    const channel = await guild.channels.fetch(channel_id);
    if (!channel?.isTextBased()) return;
    const message = (await channel.messages.fetch(message_id)) as Message<true>;
    await updateRoleMessageForMessage(message, guildConfig);
  } catch {
    // Message gone — create a new one
    await ensureRoleMessage(client, guildConfig);
  }
}

/** Internal: update embed + sync reactions on an existing message. */
async function updateRoleMessageForMessage(
  message: Message<true>,
  guildConfig: GuildConfig,
): Promise<void> {
  const { roles } = guildConfig.auto_role;

  // Rebuild and edit embed
  const embed = buildEmbed(roles);
  await message.edit({ embeds: [embed] });

  // Sync reactions: add missing, remove stale.
  // Compare emojis by canonical key (snowflake ID for custom emojis) so that
  // configured custom emojis are neither dropped nor duplicated.
  const currentReactions = message.reactions.cache;
  const configuredEmojis = new Set(roles.map((r) => emojiKey(r.emoji)));
  const existingKeys = new Set(
    [...currentReactions.values()]
      .map((r) => emojiKey(r.emoji))
      .filter((k): k is string => k !== null),
  );

  // Add missing reactions
  for (const role of roles) {
    const key = emojiKey(role.emoji);
    if (key !== null && !existingKeys.has(key)) {
      await message.react(role.emoji);
    }
  }

  // Remove stale reactions
  for (const reaction of currentReactions.values()) {
    const key = emojiKey(reaction.emoji);
    if (key !== null && !configuredEmojis.has(key)) {
      await reaction.remove();
    }
  }
}

/**
 * Handle a `messageReactionAdd` event.
 * Assigns the corresponding role if the reaction is on a tracked message.
 */
export async function handleReactionAdd(
  rawReaction: MessageReaction | PartialMessageReaction,
  rawUser: User | PartialUser,
): Promise<void> {
  if (rawUser.bot) return;

  const guildId = rawReaction.message.guildId;
  if (!guildId) return;

  const guildConfig = getGuildConfig(guildId);
  if (!guildConfig || rawReaction.message.id !== guildConfig.auto_role.message_id) return;

  let reaction: MessageReaction;
  let message: Message<true>;
  let user: User;
  try {
    reaction = await resolveReaction(rawReaction);
    message = await resolveMessageFromReaction(reaction.message);
    user = rawUser.partial ? await rawUser.fetch() : rawUser;
  } catch (err) {
    logger.error("[handleReactionAdd] Failed to resolve reaction partials:", err);
    return;
  }

  const roleEntry = findRoleByEmoji(guildConfig.auto_role.roles, reaction.emoji);
  if (!roleEntry) {
    // Unconfigured emoji — remove the reaction
    try {
      await reaction.remove();
    } catch (err) {
      logger.error(`[handleReactionAdd] Failed to remove unconfigured reaction:`, err);
    }
    return;
  }

  const guild = message.guild;
  const role = guild.roles.cache.find((r) => r.name.toLowerCase() === roleEntry.name.toLowerCase());
  if (!role) {
    logger.warn(`[handleReactionAdd] Role "${roleEntry.name}" not found in guild ${guild.id}`);
    return;
  }

  try {
    const member = await guild.members.fetch(user.id);
    await member.roles.add(role);
  } catch (err) {
    logger.error(`[handleReactionAdd] Failed to add role to ${user.id}:`, err);
  }
}

/**
 * Handle a `messageReactionRemove` event.
 * Removes the corresponding role if the reaction is on a tracked message.
 */
export async function handleReactionRemove(
  rawReaction: MessageReaction | PartialMessageReaction,
  rawUser: User | PartialUser,
): Promise<void> {
  if (rawUser.bot) return;

  const guildId = rawReaction.message.guildId;
  if (!guildId) return;

  const guildConfig = getGuildConfig(guildId);
  if (!guildConfig || rawReaction.message.id !== guildConfig.auto_role.message_id) return;

  let reaction: MessageReaction;
  let message: Message<true>;
  let user: User;
  try {
    reaction = await resolveReaction(rawReaction);
    message = await resolveMessageFromReaction(reaction.message);
    user = rawUser.partial ? await rawUser.fetch() : rawUser;
  } catch (err) {
    logger.error("[handleReactionRemove] Failed to resolve reaction partials:", err);
    return;
  }

  const roleEntry = findRoleByEmoji(guildConfig.auto_role.roles, reaction.emoji);
  if (!roleEntry) return;

  const guild = message.guild;
  const role = guild.roles.cache.find((r) => r.name.toLowerCase() === roleEntry.name.toLowerCase());
  if (!role) return;

  try {
    const member = await guild.members.fetch(user.id);
    await member.roles.remove(role);
  } catch (err) {
    logger.error(`[handleReactionRemove] Failed to remove role from ${user.id}:`, err);
  }
}

// ---------------------------------------------------------------------------
// Discordx decorator-based reaction handlers
// ---------------------------------------------------------------------------

/**
 * discordx event class that routes reaction events through `@On` decorators.
 * Discovered automatically by `importx()` during bot startup.
 */
@Discord()
export class RoleReactionHandler {
  @On({ event: Events.MessageReactionAdd })
  async onReactionAdd([reaction, user]: ArgsOf<Events.MessageReactionAdd>): Promise<void> {
    await handleReactionAdd(reaction, user);
  }

  @On({ event: Events.MessageReactionRemove })
  async onReactionRemove([reaction, user]: ArgsOf<Events.MessageReactionRemove>): Promise<void> {
    await handleReactionRemove(reaction, user);
  }
}
