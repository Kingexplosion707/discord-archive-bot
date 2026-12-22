require('dotenv').config();
const path = require('path');
const express = require('express');
const {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
} = require('discord.js');
const {
  loadData,
  saveData,
  flushData,
  isStorageHealthy,
  backend: storageBackend,
  loadSocial,
  saveSocial,
  loadStats,
  saveStats,
  migrateListsToSocial,
} = require('./storage');
const {
  getRecentActivities,
  getRecentFeed,
  runBackground,
  getMediaTags,
  getMediaById,
  getMediaRelations,
  getMediaDetails,
} = require('./catalog');
const catalog = require('./catalog');
const simkl = require('./simkl');
const { getCoverColor, DEFAULT_COLOR } = require('./imageColor');
const { buildDashboardRouter } = require('./dashboard/routes');
// Simkl sign-in is a short code entered on simkl.com (no web callback, no link).
const isOAuthConfigured = () => simkl.isConfigured();
const signInUrlFor = () => null;
const { buildMoreInfo } = require('./moreInfo');
const feedback = require('./feedback');
const { commands: slashCommands } = require('./commands');
const { LATEST_UPDATE } = require('./changelog');
// Profiles, customisation, collections, reviews, stats (see features/)
const { setup: setupFeatures } = require('./features/ctx');
const ui = require('./features/ui');
const social = require('./features/social');
const statsEngine = require('./features/statsEngine');
const globalWatchStats = require('./features/globalWatchStats');
const noticeCooldown = require('./features/noticeCooldown');
const { paletteFor, buildBannerRouter } = require('./features/themes');
const socialCommands = require('./features/commandsSocial');
const profileFeature = require('./features/profile');
const settingsFeature = require('./features/settings');
const collectionsFeature = require('./features/collections');
const reviewsFeature = require('./features/reviews');
const statsUi = require('./features/statsUi');
const picker = require('./features/picker');
const animeFeature = require('./features/anime');
const { snapshot: mediaSnapshot } = require('./features/media');
const feed = require('./features/feed');
const activityPost = require('./features/activityPost');
const flood = require('./features/flood');
const { guildConfig, peekConfig } = require('./features/guildConfig');
const categories = require('./features/categories');
const recaps = require('./features/recaps');
const nudge = require('./features/nudge');
const serverSettings = require('./features/serverSettings');
const ratings = require('./features/ratings');
const watched = require('./features/watched');
const welcome = require('./features/welcome');
const presence = require('./features/presence');
const communityStats = require('./features/communityStats');

const POLL_INTERVAL_MS = (parseInt(process.env.POLL_MINUTES, 10) || 3) * 60 * 1000;
const ANIME_ROLE_NAME = (process.env.PING_ROLE_NAME || 'tv').toLowerCase(); // server role pinged on relaunch
const RELAUNCH_NOTICE_COOLDOWN_MS = 12 * 60 * 60 * 1000; // at most one "I restarted" ping per 12h
const MAX_RECENT_POSTS = 300; // per guild, for reaction/recommend lookups
const MAX_SEASON_HOPS = 6; // safety cap on how far back we walk a prequel chain
const MAX_FRANCHISE_HOPS = 12; // safety cap walking a sequel chain for "More Info"
const MAX_CACHE_ENTRIES = 1000;
const MEDIA_DETAILS_TTL_MS = 15 * 60 * 1000;
const REACTION_DM_DEDUPE_MS = 10 * 60 * 1000;
const EPHEMERAL = MessageFlags.Ephemeral;
const TV_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA']);

// What the bot needs in its posting channel. Checked before posting and when
// a channel is chosen, so a missing permission gives a clear message instead
// of silent failures.
const REQUIRED_CHANNEL_PERMS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
  ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
];
// What the invite link asks for (set the same set in the Developer Portal ->
// Installation -> Default Install Settings).
const INVITE_PERMISSIONS = new PermissionsBitField([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseExternalEmojis,
]);

/* ---------------------------------------------------------------------------
 * Small bounded caches (the old season cache grew forever)
 * ------------------------------------------------------------------------- */
function boundedSet(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) map.delete(map.keys().next().value);
}
const seasonCache = new Map(); // mediaId -> { season, rootId, rootTitle, rootSiteUrl, popularityRank }
const franchiseCache = new Map(); // rootId -> [tv-ish media ids in order]
const mediaDetailsCache = new Map(); // mediaId -> { at, media }
const reactionDmSeen = new Map(); // `${msg}:${user}:${emoji}` -> timestamp
const warnedChannels = new Set();
// Last poll result per Simkl account — shown by the server health check.
const feedHealth = new Map(); // anilistId -> { at, ok, error, latestId, latestAt, entries }
let pollRotation = 0;

// Polling can be paused from the dashboard. Backed by data.botPaused.
let isPaused = false;
let pollRunning = false;
// Result of the last slash-command sync — shown on /health so a failed
// registration is visible without digging through logs.
let commandSync = { ok: null, count: 0, error: null, at: null, clearedGuilds: 0 };
const botStartedAt = Date.now();

/* ---------------------------------------------------------------------------
 * Crash guards
 *
 * Unhandled promise rejections terminate Node by default — and Render then
 * restarts the bot. Several code paths (un-awaited interaction replies,
 * async Express routes, expired interactions) could produce one. These
 * handlers log the problem instead of taking the whole bot down.
 * ------------------------------------------------------------------------- */
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.stack || reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.stack || err.message);
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions],
  partials: [Partials.Message, Partials.Reaction, Partials.Channel, Partials.User],
});

// An 'error' event with no listener is thrown as an exception by Node's
// EventEmitter — another way the bot used to crash on network blips.
catalog.init({ loadData, saveData });
setupFeatures({
  client,
  loadData,
  saveData,
  loadSocial,
  saveSocial,
  loadStats,
  saveStats,
  respond,
  signInUrlFor,
  isOAuthConfigured,
  announceRating: (...args) => announceRating(...args),
  setLiveActivity: (data, account, on, by) => setLiveActivity(data, account, on, by),
  applyRecommendVote: (...args) => applyRecommendVote(...args),
  buildActivityPreview: (...args) => buildActivityPreview(...args),
  buildMoreInfoPayload: (id, extra) => buildMoreInfoPayload(id, extra),
  toggleList: (interaction, mediaId, field) => handleListToggleButton(interaction, mediaId, field),
  feedHealth,
  missingChannelPerms: (channel) => missingChannelPerms(channel),
  trackInGuild: (...args) => trackInGuild(...args),
  getInviteUrl: () => getInviteUrl(),
  resolveSeasonInfo: (...args) => resolveSeasonInfo(...args),
});

client.on(Events.Error, (err) => console.error('[discord client error]', err.message));
client.on(Events.Warn, (msg) => console.warn('[discord warn]', msg));
client.on(Events.ShardDisconnect, (ev, id) => console.warn(`[discord] shard ${id} disconnected (${ev?.code}) — discord.js will reconnect`));
client.on(Events.ShardReconnecting, (id) => console.warn(`[discord] shard ${id} reconnecting…`));
client.on(Events.ShardResume, (id) => console.log(`[discord] shard ${id} resumed`));

/* ---------------------------------------------------------------------------
 * Web server: keep-alive, health, dashboard, Simkl sign-in callback
 * ------------------------------------------------------------------------- */
const PORT = process.env.PORT || 3000;
const app = express();
// Render terminates TLS at its edge proxy. Trust that single proxy hop so
// req.ip reflects the real client for dashboard login throttling.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

app.get('/', (req, res) => {
  res.type('text/plain').send('TV Tracker is running.');
});

// Lightweight JSON for UptimeRobot / debugging restarts.
app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    discordReady: client.isReady(),
    storage: isStorageHealthy() ? 'ok' : 'unavailable',
    uptimeSeconds: Math.floor((Date.now() - botStartedAt) / 1000),
    memoryMB: Math.round(mem.rss / 1024 / 1024),
    simkl: simkl.isConfigured() ? 'configured' : 'missing SIMKL_CLIENT_ID',
    commands: commandSync,
  });
});

app.use('/dashboard', express.static(path.join(__dirname, 'dashboard', 'public')));
app.use(
  '/dashboard/api',
  buildDashboardRouter(client, {
    loadData,
    saveData,
    getPaused: () => isPaused,
    setPaused: (val) => {
      isPaused = val;
    },
    botStartedAt,
    getInviteUrl,
    storageBackend,
    isStorageHealthy,
    loadSocial,
    loadStats,
    saveStats,
    announce: require('./features/announce'),
  })
);
app.use(buildBannerRouter()); // generated profile banners (fetched + cached by Discord)
app.use(require('./features/artRoutes').buildArtRouter()); // rotation cards, leaderboards, banner lists

// Last-resort Express error handler — a thrown route must never crash the process.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[express]', req.method, req.path, err.stack || err.message);
  if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
});

const server = app.listen(PORT, () => console.log(`Web server (keep-alive + dashboard) listening on port ${PORT}`));

/* ---------------------------------------------------------------------------
 * Boot / shutdown bookkeeping
 * ------------------------------------------------------------------------- */
let currentBoot = null;

async function recordBoot() {
  const data = await loadData();
  const previous = data.bootHistory[data.bootHistory.length - 1];
  if (previous && !previous.endedAt) {
    // The last run never reached our shutdown handler: it was killed hard —
    // usually Render's out-of-memory kill or a crash.
    previous.reason = 'unexpected (crash, out-of-memory, or hard kill)';
    console.warn('Previous run ended unexpectedly (no clean shutdown recorded). Check Render → Events/Logs around', previous.startedAt);
  }
  currentBoot = {
    startedAt: new Date(botStartedAt).toISOString(),
    endedAt: null,
    reason: null,
    commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
  };
  data.bootHistory.push(currentBoot);
  await saveData(data);
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down cleanly…`);
  const hardExit = setTimeout(() => process.exit(0), 8000);
  hardExit.unref();
  try {
    if (currentBoot) {
      currentBoot.endedAt = new Date().toISOString();
      currentBoot.reason = signal === 'SIGTERM' ? 'clean stop (Render deploy/restart)' : `clean stop (${signal})`;
      saveData();
    }
    await flushData();
  } catch (e) {
    console.error('Error flushing data on shutdown:', e.message);
  }
  server.close();
  client.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Memory watch: Render's free tier kills the process at 512 MB, which shows
// up as a "random" restart. Log usage, and shed caches if it gets high.
setInterval(() => {
  const rssMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
  if (rssMB > 380) {
    console.warn(`[memory] RSS ${rssMB} MB — clearing caches`);
    seasonCache.clear();
    franchiseCache.clear();
    mediaDetailsCache.clear();
  } else {
    console.log(`[memory] RSS ${rssMB} MB`);
  }
}, 15 * 60 * 1000).unref();

// Registers the global slash commands, then removes any old server-only
// copies (left over from running deploy-commands with GUILD_ID), which
// would otherwise shadow/duplicate the global ones in that server.
async function syncCommands() {
  commandSync = { ok: null, count: 0, error: null, at: new Date().toISOString(), clearedGuilds: 0 };
  try {
    const registered = await client.application.commands.set(slashCommands);
    commandSync.ok = true;
    commandSync.count = registered.size;
    console.log(`Registered ${registered.size} global slash commands: ${[...registered.values()].map((c) => c.name).join(', ')}`);
  } catch (e) {
    commandSync.ok = false;
    commandSync.error = `${e.code || ''} ${e.message}`.trim().slice(0, 500);
    console.error('Failed to register global slash commands:', e.rawError ? JSON.stringify(e.rawError) : e.message);
    return;
  }
  for (const guild of client.guilds.cache.values()) {
    try {
      const existing = await guild.commands.fetch();
      if (existing.size) {
        await guild.commands.set([]);
        commandSync.clearedGuilds += 1;
        console.log(`Cleared ${existing.size} stale server-only command(s) in ${guild.name}`);
      }
    } catch (e) {
      console.warn(`Couldn't check server commands in ${guild.name}:`, e.message);
    }
  }
}

function getInviteUrl() {
  const id = client.user?.id || process.env.CLIENT_ID;
  if (!id) return null;
  return `https://discord.com/oauth2/authorize?client_id=${id}&permissions=${INVITE_PERMISSIONS.bitfield}&integration_type=0&scope=bot+applications.commands`;
}

client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag} — in ${client.guilds.cache.size} server(s)`);
  console.log(`Invite link: ${getInviteUrl()}`);
  if (!isOAuthConfigured()) {
    console.warn('SIMKL_CLIENT_ID is not set. /signin and tracking will say so until it is added (/archive tvtracker).');
  }
  // Keep Discord's global command list in sync with commands.js on every
  // start, so new/changed commands go live with a normal deploy.
  await syncCommands();

  const data = await loadData();
  isPaused = data.botPaused;
  if (isPaused) console.log('Polling starting in PAUSED state (resume from the dashboard to enable it).');
  presence.start(client); // status = days until the weekly recap
  pollAllGuilds();
  setInterval(pollAllGuilds, POLL_INTERVAL_MS);
  notifyRelaunch();
});

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */

// Makes sure a guild's data object has every field newer features need.
function ensureGuildData(data, guildId) {
  if (!data.guilds[guildId]) {
    data.guilds[guildId] = { channelId: null, users: [], recommendations: {}, recentPosts: {} };
  }
  const guildData = data.guilds[guildId];
  if (!Array.isArray(guildData.users)) guildData.users = [];
  if (!guildData.recommendations) guildData.recommendations = {};
  if (!guildData.recentPosts) guildData.recentPosts = {};
  return guildData;
}

function isOptedOut(data, anilistId) {
  return Boolean(data.trackingOptOut[String(anilistId)]);
}

// The Discord user who "owns" a tracked profile: whoever signed in with that
// Simkl account if anyone has, otherwise whoever ran /track.
function profileOwnerId(data, anilistId, fallbackDiscordId) {
  for (const [discordId, acct] of Object.entries(data.linkedAccounts)) {
    if (acct.anilistId === anilistId) return discordId;
  }
  return fallbackDiscordId || null;
}

function missingWith(channel, me) {
  const perms = me ? channel.permissionsFor(me) : null;
  if (!perms) return REQUIRED_CHANNEL_PERMS.map(([name]) => name);
  return REQUIRED_CHANNEL_PERMS.filter(([, flag]) => !perms.has(flag)).map(([name]) => name);
}

// The bot doesn't get updates about its own roles (that needs a privileged
// intent), so a role given after it started isn't in its cache. This quick
// check uses the cache and refreshes it in the background when something
// looks missing; missingChannelPermsFresh waits for the refresh.
function missingChannelPerms(channel) {
  if (!channel?.guild) return [];
  const missing = missingWith(channel, channel.guild.members.me);
  if (missing.length) channel.guild.members.fetchMe({ force: true }).catch(() => {});
  return missing;
}

async function missingChannelPermsFresh(channel) {
  if (!channel?.guild) return [];
  const missing = missingWith(channel, channel.guild.members.me);
  if (!missing.length) return missing;
  const fresh = await channel.guild.members.fetchMe({ force: true }).catch(() => null);
  return fresh ? missingWith(channel, fresh) : missing;
}

function prettyPerm(name) {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2');
}

// Can't post anywhere? Tell the server owner once, by DM, exactly what's
// missing and how to fix it (the bot can't speak in the server itself).
// Best-effort: owners with DMs closed are simply skipped.
async function dmOwnerMissingPerms(guild, where, missing, guildData = null) {
  const data = guildData ? null : await loadData();
  const record = guildData || ensureGuildData(data, guild.id);
  // Persist the attempt before any network call. This prevents welcome and
  // polling paths (or a failed DM) from retrying on every poll/restart.
  if (!noticeCooldown.claim(record)) return false;
  if (!guildData) await saveData();
  try {
    const owner = await guild.fetchOwner();
    const list = missing.map(prettyPerm).join(', ');
    // TV Tracker runs inside another bot, so name the role it actually has.
    const roleName = guild.members.me?.roles?.botRole?.name || client.user?.username || 'the bot';
    await owner.send({
      content: [
        `👋 Hi! I post **TV Tracker** movie and TV updates in **${guild.name}**, but I can't post ${where}.`,
        `I'm missing these permissions: **${list}**.`,
        '',
        `**To fix it:** Server Settings → Roles → **${roleName}** → turn those permissions on.`,
        `If that role already has them, check the channel itself: channel settings → Permissions → **${roleName}**.`,
        '',
        'Once that\'s done, run `/setchannel` in the channel you want updates in. Nothing else to do!',
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return true;
  } catch (e) {
    console.warn(`Couldn't DM the owner of ${guild.name} about missing permissions: ${e.message}`);
    return true; // the attempt timestamp was recorded even if delivery failed
  }
}

// Replies (or edits a deferred reply) without ever throwing — an expired
// interaction must not be able to crash anything.
async function respond(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      // Visibility is fixed when the reply/defer was created; editReply
      // doesn't accept the Ephemeral flag, so drop it here.
      const { flags, ...rest } = typeof payload === 'string' ? { content: payload } : payload;
      if (flags) {
        const keep = Number(flags) & ~Number(EPHEMERAL); // e.g. keep the Components V2 flag
        if (keep) rest.flags = keep;
      }
      return await interaction.editReply(rest);
    }
    return await interaction.reply(payload);
  } catch (e) {
    console.error(`Failed to respond to interaction (${interaction.customId || interaction.commandName || 'unknown'}):`, e.message);
    return null;
  }
}

async function safeDefer(interaction, ephemeral) {
  try {
    await interaction.deferReply(ephemeral ? { flags: EPHEMERAL } : {});
    return true;
  } catch (e) {
    console.error('Failed to defer interaction (likely expired):', e.message);
    return false;
  }
}

function titleOf(media) {
  return media?.title?.english || media?.title?.romaji || 'Unknown title';
}


async function findAnimeRole(guild) {
  try {
    const roles = await guild.roles.fetch();
    return roles.find((r) => r.name.toLowerCase() === ANIME_ROLE_NAME) || null;
  } catch (e) {
    console.error(`Failed to fetch roles for guild ${guild.id}:`, e.message);
    return null;
  }
}

// Pings the @Anime role once on startup — but at most once every 12 hours,
// so a burst of deploys/restarts doesn't spam every server.
async function notifyRelaunch() {
  const data = await loadData();
  if (Date.now() - data.lastRelaunchNoticeAt < RELAUNCH_NOTICE_COOLDOWN_MS) {
    console.log('Skipping relaunch notice (one was sent in the last 12h).');
    return;
  }
  data.lastRelaunchNoticeAt = Date.now();
  saveData(data);

  const soc = await loadSocial();
  for (const guildId of Object.keys(data.guilds)) {
    const guildData = ensureGuildData(data, guildId);
    if (!guildData.channelId) continue;
    const cfg = peekConfig(soc, guildId);
    if (!cfg.relaunchPing) continue;
    try {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      const channel = await client.channels.fetch(guildData.channelId).catch(() => null);
      if (!channel || (await missingChannelPermsFresh(channel)).length) continue;
      const animeRole = cfg.animeRoleId ? await guild.roles.fetch(cfg.animeRoleId).catch(() => null) : await findAnimeRole(guild);
      if (!animeRole) continue;
      await channel.send({
        content: `<@&${animeRole.id}> 🔄 TV Tracker just restarted. If your activity feed looks stale, re-run \`/track\` for your profile.`,
        allowedMentions: { roles: [animeRole.id] },
      });
    } catch (e) {
      console.error(`Failed to send relaunch notice for guild ${guildId}:`, e.message);
    }
  }
}

/* ---------------------------------------------------------------------------
 * New servers: say hi with a quick start
 * ------------------------------------------------------------------------- */
client.on(Events.GuildCreate, async (guild) => {
  try {
    console.log(`Joined server: ${guild.name} (${guild.id})`);
    // Three-step tutorial: system channel if I can post there, else the first
    // channel I can write in. Refresh my own member first: the bot doesn't get
    // updates about its own roles, so the cache can be missing a fresh role.
    await guild.members.fetchMe({ force: true }).catch(() => null);
    const channel = welcome.pickChannel(guild, (c) => missingWith(c, guild.members.me).length === 0);
    if (!channel) {
      console.warn(`No channel to welcome ${guild.name} in (no permission anywhere).`);
      const data = await loadData();
      await dmOwnerMissingPerms(guild, 'in any channel', REQUIRED_CHANNEL_PERMS.map(([name]) => name), ensureGuildData(data, guild.id));
      await saveData();
      return;
    }
    await channel.send(welcome.welcomePayload(client));
  } catch (e) {
    console.error('Failed to send welcome message:', e.message);
  }
});

/* ---------------------------------------------------------------------------
 * Interaction router
 * ------------------------------------------------------------------------- */
// Logs any command/button that takes over 3 seconds, so slow ones show up in
// the Render logs with their name (it only measures — nothing else changes).
client.on(Events.InteractionCreate, async (interaction) => {
  const started = Date.now();
  try {
    await dispatchInteraction(interaction);
  } finally {
    const ms = Date.now() - started;
    if (ms > 3000) {
      const what = interaction.commandName ? `/${interaction.commandName}` : interaction.customId || interaction.type;
      console.warn(`[slow] ${what} took ${(ms / 1000).toFixed(1)}s`);
    }
  }
});

async function dispatchInteraction(interaction) {
  try {
    if (interaction.isAutocomplete()) return await socialCommands.autocomplete(interaction);
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
      return await nudge.maybeNudge(interaction);
    }
    // Profile / settings / collections / reviews / stats components use "ns:..." ids.
    if ((interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) && interaction.customId.includes(':')) {
      return await routeFeatureInteraction(interaction);
    }
    if (interaction.isButton()) {
      await handleButton(interaction);
      return await nudge.maybeNudge(interaction);
    }
    if (interaction.isStringSelectMenu()) await handleSelectMenu(interaction);
    else if (interaction.isModalSubmit()) await handleModalSubmit(interaction);
  } catch (err) {
    console.error('Unhandled error in interaction handler:', err);
    if (!interaction.isAutocomplete()) await respond(interaction, { content: 'Something went wrong. Try again in a bit.', flags: EPHEMERAL });
  }
}

async function routeFeatureInteraction(interaction) {
  const ns = interaction.customId.split(':')[0];
  if (interaction.guildId) {
    // remember which servers people use TV Tracker in (for server leaderboards)
    const s = await loadSocial();
    if (s.users[interaction.user.id]) social.markGuild(s.users[interaction.user.id], interaction.guildId);
  }
  if (interaction.isModalSubmit()) {
    if (ns === 's') return settingsFeature.onModal(interaction);
    if (ns === 'c') return collectionsFeature.onModal(interaction);
    if (ns === 'rv') return reviewsFeature.onModal(interaction);
    if (ns === 'q') return picker.onModal(interaction);
    if (ns === 'sv') return serverSettings.onModal(interaction);
    if (ns === 'rt') return ratings.onModal(interaction);
    return;
  }
  switch (ns) {
    case 'nudge':
      return nudge.onComponent(interaction);
    case 'sv':
      return serverSettings.onComponent(interaction);
    case 'rx':
      return recaps.onComponent(interaction);
    case 'rt':
      return ratings.onComponent(interaction);
    case 'wt':
      return watched.onComponent(interaction);
    case 'p':
      return profileFeature.onComponent(interaction);
    case 's':
      return settingsFeature.onComponent(interaction);
    case 'c':
      return collectionsFeature.onComponent(interaction);
    case 'rv':
      return reviewsFeature.onComponent(interaction);
    case 'st':
    case 'rc':
    case 'lb':
      return statsUi.onComponent(interaction);
    case 'a':
      return animeFeature.onComponent(interaction);
    case 'q':
    case 'qs':
    case 'qx':
    case 'qr':
      return picker.onComponent(interaction);
    default:
      return undefined;
  }
}

/* ---------------------------------------------------------------------------
 * Reaction → private DM alerts
 * ------------------------------------------------------------------------- */
client.on(Events.MessageReactionAdd, async (reaction, reactingUser) => {
  try {
    if (reactingUser.partial) reactingUser = await reactingUser.fetch().catch(() => reactingUser);
    if (reactingUser.bot) return;
    if (reaction.partial) {
      const fetched = await reaction.fetch().catch(() => null);
      if (!fetched) return;
      reaction = fetched;
    }
    const message = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
    if (!message || !message.guild || message.author?.id !== client.user.id) return;

    const data = await loadData();
    const guildData = ensureGuildData(data, message.guild.id);
    const postInfo = guildData.recentPosts[message.id];
    if (!postInfo) return;

    const ownerId = profileOwnerId(data, postInfo.anilistId, postInfo.addedBy);
    if (!ownerId || reactingUser.id === ownerId) return; // no owner, or reacting to your own post

    const emojiStr = reaction.emoji.toString();

    // Toggling the same reaction on/off shouldn't spam DMs.
    const dedupeKey = `${message.id}:${reactingUser.id}:${reaction.emoji.id || reaction.emoji.name}`;
    const now = Date.now();
    if (now - (reactionDmSeen.get(dedupeKey) || 0) < REACTION_DM_DEDUPE_MS) return;
    reactionDmSeen.set(dedupeKey, now);
    if (reactionDmSeen.size > 2000) reactionDmSeen.delete(reactionDmSeen.keys().next().value);

    const cover = postInfo.cover || message.embeds[0]?.image?.url || null;
    const animeTitle = postInfo.animeTitle || 'your activity';
    const titleLink = postInfo.siteUrl ? `[${ui.esc(animeTitle)}](${postInfo.siteUrl})` : `**${ui.esc(animeTitle)}**`;
    const color = postInfo.color ?? message.embeds[0]?.color ?? DEFAULT_COLOR;
    const where = `-# 🏠 ${ui.esc(message.guild.name)} · <#${message.channelId}> · ${ui.relTime(Date.now())}`;
    const jump = ui.linkButton(message.url, 'Jump to post', '↗️');
    const who = reactingUser.displayName || reactingUser.username;

    const owner = await client.users.fetch(ownerId).catch(() => null);
    // DM to the profile owner: who reacted, to what, and where.
    if (owner) {
      await owner
        .send(ui.notice({ accent: color, label: `${emojiStr} new reaction`, title: `${ui.esc(who)} reacted ${emojiStr}`, body: `<@${reactingUser.id}> reacted to you watching ${titleLink}\n${where}`, thumbnail: cover, buttons: [jump] }))
        .catch((e) => console.error(`Failed to DM profile owner ${ownerId}:`, e.message));
    }
    // DM to the reactor: private confirmation the alert went out.
    await reactingUser
      .send(ui.notice({ accent: color, label: 'sent', title: `✅ Alert sent`, body: `<@${ownerId}> was told about your ${emojiStr} on ${titleLink}\n${where}`, thumbnail: cover, buttons: [jump] }))
      .catch((e) => console.error(`Failed to DM reactor ${reactingUser.id}:`, e.message));
  } catch (e) {
    console.error('Error handling reaction notification:', e.message);
  }
});

/* ---------------------------------------------------------------------------
 * Slash commands
 * ------------------------------------------------------------------------- */
async function handleSlashCommand(interaction) {
  const { commandName } = interaction;

  if (!interaction.inGuild()) {
    await respond(interaction, { content: 'TV Tracker commands only work inside a server.', flags: EPHEMERAL });
    return;
  }

  // Modals must be shown as the very first response — do it before anything else.
  if (commandName === 'feedback') {
    await handleFeedbackCommand(interaction);
    return;
  }

  // Remember which servers each person uses TV Tracker in (server leaderboards,
  // "share my recap to a server"). Cheap: in-memory, batched save.
  loadSocial()
    .then((s) => {
      const u = social.getUser(s, interaction.user.id);
      const before = u.guilds.length;
      social.markGuild(u, interaction.guildId);
      if (u.guilds.length !== before) saveSocial();
    })
    .catch(() => {});

  if (commandName === 'serversettings') return serverSettings.handleCommand(interaction);

  // Profiles, settings, collections, reviews, stats, recaps, leaderboards.
  if (socialCommands.HANDLED.has(commandName)) {
    try {
      await socialCommands.handle(interaction);
    } catch (err) {
      console.error(`Error handling /${commandName}:`, err);
      await respond(interaction, { content: 'Something went wrong. Try again in a bit.', flags: EPHEMERAL });
    }
    return;
  }

  const data = await loadData(); // in-memory, instant
  const guildData = ensureGuildData(data, interaction.guildId);

  try {
    switch (commandName) {
      case 'track':
        return await handleTrack(interaction, data, guildData);
      case 'untrack':
        return await handleUntrack(interaction, data, guildData);
      case 'list':
        return await handleList(interaction, data, guildData);
      case 'whostracking':
        return await handleWhosTracking(interaction, data, guildData);
      case 'setchannel':
        return await handleSetChannel(interaction, data, guildData);
      case 'mute':
        return await handleMute(interaction);
      case 'mostrecommended':
        return await handleRecommendAnimes(interaction, guildData, data);
      case 'signin':
        return await handleSignIn(interaction, data);
      case 'signout':
        return await handleSignOut(interaction, data);
      case 'tracking':
        return await handleTracking(interaction, data);
      case 'help':
        return await handleHelp(interaction);
      case 'update':
        return await handleUpdate(interaction, guildData);
      default:
        return await respond(interaction, { content: 'Unknown command — try `/help`.', flags: EPHEMERAL });
    }
  } catch (err) {
    console.error(`Error handling /${commandName}:`, err);
    await respond(interaction, { content: 'Something went wrong. Try again in a bit.', flags: EPHEMERAL });
  }
}

async function handleTrack(interaction, data, guildData) {
  const target = interaction.options.getUser('user');
  const soc = await loadSocial();
  const cfg = peekConfig(soc, interaction.guildId);
  const isManager = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
  const tracksSelf = target.id === interaction.user.id;
  if (cfg.trackPerm === 'managers' && !isManager && !tracksSelf) {
    await respond(interaction, {
      ...ui.notice({ accent: 0xfb7185, label: 'Server setting', title: '🔒 Only managers can track profiles here', body: 'This server’s admins limited `/track` to people with **Manage Server**. You can still track **yourself**: `/signin`, then `/track` your own Simkl name.' }),
      flags: ui.V2 | EPHEMERAL,
    });
    return;
  }
  if (!(await safeDefer(interaction, false))) return;

  // Simkl only shares a watch history with its owner's sign-in, so only
  // people who ran /signin can be tracked.
  const linkedTarget = target.bot ? null : data.linkedAccounts[target.id];
  if (!linkedTarget?.token) {
    await respond(interaction, {
      content: `**${ui.esc(target.displayName || target.username)}** hasn’t linked Simkl yet. They can run \`/signin\` (they’ll be tracked here automatically), or you can run \`/track\` again after.`,
      allowedMentions: { parse: [] },
    });
    return;
  }
  const user = { id: linkedTarget.anilistId, name: linkedTarget.anilistName, siteUrl: linkedTarget.siteUrl || 'https://simkl.com', avatar: { medium: linkedTarget.avatar } };
  // The exact-name check above can miss (different casing typed); check by id too.
  if (guildData.users.some((u) => u.id === user.id)) {
    await respond(interaction, { content: `Already tracking **${user.name}** in this server.`, allowedMentions: { parse: [] } });
    return;
  }

  // Record the current latest activity id so we don't dump their whole history on first track.
  const activities = await getRecentActivities(user.id, 1).catch(() => []);
  const lastActivityId = activities.length ? activities[0].id : 0;

  guildData.users.push({
    username: user.name,
    id: user.id,
    lastActivityId,
    addedBy: interaction.user.id,
    avatar: user.avatar?.medium || null,
  });
  if (!guildData.channelId) guildData.channelId = interaction.channelId;
  await saveData(data);

  const lines = [`✅ Now tracking **[${user.name}](${user.siteUrl})**. New updates will post in <#${guildData.channelId}> and quietly ping <@${interaction.user.id}>.`];
  const channel = await client.channels.fetch(guildData.channelId).catch(() => null);
  const missing = await missingChannelPermsFresh(channel);
  if (missing.length) {
    lines.push(`\n⚠️ I can't post in <#${guildData.channelId}> yet — I'm missing **${missing.map(prettyPerm).join(', ')}** there. Fix my permissions or use \`/setchannel\`.`);
  }
  if (isOptedOut(data, user.id)) {
    lines.push('\n⏸️ This profile’s owner has turned their live activity **off** (`/tracking`), so nothing will post until they turn it back on.');
  }
  await respond(interaction, { content: lines.join('\n'), allowedMentions: { parse: [] } });
}

async function handleUntrack(interaction, data, guildData) {
  const username = interaction.options.getString('username').trim();
  const entry = guildData.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!entry) {
    await respond(interaction, { content: `Wasn't tracking anyone named **${username}** here.`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
    return;
  }

  // Who may untrack: whoever started tracking it, the Simkl account's real
  // (signed-in) owner, or a server manager.
  const linked = data.linkedAccounts[interaction.user.id];
  const allowed =
    entry.addedBy === interaction.user.id ||
    (linked && linked.anilistId === entry.id) ||
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
  if (!allowed) {
    await respond(interaction, {
      content: `Only <@${entry.addedBy}> (who started tracking **${entry.username}**), the profile's owner, or someone with **Manage Server** can untrack it.`,
      flags: EPHEMERAL,
      allowedMentions: { parse: [] },
    });
    return;
  }

  guildData.users = guildData.users.filter((u) => u !== entry);
  await saveData(data);
  await respond(interaction, { content: `🗑️ Stopped tracking **${entry.username}**.`, allowedMentions: { parse: [] } });
}

function trackedLine(data, u, trackerLabel) {
  const paused = isOptedOut(data, u.id) ? ' ⏸️' : '';
  const streak = u.streak > 1 ? ` · 🔥 ${u.streak}` : '';
  return `• **[${u.username}](https://simkl.com)**${paused}${streak}${trackerLabel ? ` — ${trackerLabel}` : ''}`;
}

async function handleList(interaction, data, guildData) {
  if (!guildData.users.length) {
    await respond(interaction, { content: 'Not tracking anyone yet. Use `/track user:@someone` for a signed-in person.' });
    return;
  }
  const lines = guildData.users.map((u) => trackedLine(data, u, u.addedBy ? `<@${u.addedBy}>` : null));
  // Mentions render as names but never ping.
  await respond(interaction, trackedCard(`📋 Tracked profiles · ${guildData.users.length}`, guildData, lines));
}

// Same info as /list, but with plain display names (no mentions at all).
async function handleWhosTracking(interaction, data, guildData) {
  if (!guildData.users.length) {
    await respond(interaction, { content: 'Not tracking any Simkl profiles yet.' });
    return;
  }
  if (!(await safeDefer(interaction, false))) return;
  const lines = await Promise.all(
    guildData.users.map(async (u) => {
      let trackerName = 'unknown';
      if (u.addedBy) {
        const member = await interaction.guild.members.fetch(u.addedBy).catch(() => null);
        trackerName = member ? member.displayName : 'someone who left';
      }
      return trackedLine(data, u, `tracked by ${trackerName}`);
    })
  );
  await respond(interaction, trackedCard('📋 Who’s tracking what', guildData, lines));
}

function trackedCard(title, guildData, lines) {
  const chunks = [];
  let cur = '';
  for (const l of lines) {
    if ((cur + l).length > 1800) {
      chunks.push(cur);
      cur = '';
    }
    cur += `${l}\n`;
  }
  if (cur) chunks.push(cur);
  const children = [
    ui.text(`### ${title}\n-# ${guildData.channelId ? `Posting in <#${guildData.channelId}>` : 'No channel picked yet — `/serversettings`'}  ·  ⏸️ = owner turned live activity off`),
    ui.divider(),
    ...chunks.slice(0, 2).map((c) => ui.text(c.trim())),
  ];
  if (chunks.length > 2) children.push(ui.text(`-# …and ${lines.length - chunks.slice(0, 2).join('').split('\n').filter(Boolean).length} more`));
  return ui.fit([ui.card(ui.ANILIST_BLUE, children)]);
}

async function handleSetChannel(interaction, data, guildData) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await respond(interaction, { content: 'You need the **Manage Server** permission to do that.', flags: EPHEMERAL });
    return;
  }
  const channel = interaction.options.getChannel('channel');
  if (!channel?.isTextBased?.() || channel.isVoiceBased?.()) {
    await respond(interaction, { content: 'Pick a regular text channel.', flags: EPHEMERAL });
    return;
  }
  const missing = await missingChannelPermsFresh(channel);
  if (missing.length) {
    await respond(interaction, {
      content: `⚠️ I can't post in <#${channel.id}> — I'm missing **${missing.map(prettyPerm).join(', ')}** there. Give me those in the channel's permissions and run this again.`,
      flags: EPHEMERAL,
    });
    return;
  }
  guildData.channelId = channel.id;
  await saveData(data);
  await respond(interaction, { content: `✅ Simkl updates will now post in <#${channel.id}>.` });
}

/* ----- /mute: stop posts or tracking for a category ----- */
function muteSummary(u, cfg, guildName) {
  const list = (keys) => (keys.length ? keys.map((k) => categories.label(k)).join(', ') : '*nothing*');
  return [
    `**Not posted (still counted):** ${list(u.mutes.posts)}`,
    `**Not tracked at all:** ${list(u.mutes.track)}`,
    `**Never posted in ${ui.esc(guildName || 'this server')}:** ${list(cfg.blockedCats || [])}`,
  ].join('\n');
}

async function handleMute(interaction) {
  const sub = interaction.options.getSubcommand();
  const soc = await loadSocial();
  const u = social.getUser(soc, interaction.user.id);
  const cfg = guildConfig(soc, interaction.guildId);
  if (!Array.isArray(cfg.blockedCats)) cfg.blockedCats = [];
  let title = '🔕 Muted categories';
  if (sub !== 'list') {
    const key = interaction.options.getString('category');
    const where = interaction.options.getString('where');
    if (!categories.isCategory(key)) {
      await respond(interaction, { content: 'Pick a category from the list.', flags: EPHEMERAL });
      return;
    }
    if (where === 'server' && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await respond(interaction, { content: 'Only people with **Manage Server** can mute a category for the whole server.', flags: EPHEMERAL });
      return;
    }
    const target = where === 'server' ? cfg.blockedCats : where === 'track' ? u.mutes.track : u.mutes.posts;
    const has = target.includes(key);
    if (sub === 'add' && !has) target.push(key);
    if (sub === 'remove' && has) target.splice(target.indexOf(key), 1);
    saveSocial();
    const what = categories.label(key);
    const scopeText = where === 'server' ? 'in this server' : where === 'track' ? 'from your tracking (no posts, no stats)' : 'from your posts';
    title = sub === 'add' ? `🔕 Muted ${what} ${scopeText}` : `🔔 Unmuted ${what} ${scopeText}`;
  }
  await respond(interaction, {
    ...ui.notice({
      label: 'Muted categories',
      title,
      body: `${muteSummary(u, cfg, interaction.guild?.name)}\n\n-# Muting starts with the next update. A title counts as a category when Simkl lists that genre for it.`,
      footer: 'Only you can see this',
    }),
    flags: ui.V2 | EPHEMERAL,
  });
}

/* ----- /mostrecommended ----- */
const RECOMMEND_EMBED_COLOR = 0xff9800;

function buildRecommendEntries(recsObj) {
  return Object.entries(recsObj || {})
    .filter(([, r]) => r.title && r.recommendedBy && r.recommendedBy.length > 0)
    .map(([mediaId, r]) => ({ mediaId, title: r.title, siteUrl: r.siteUrl, count: r.recommendedBy.length, by: r.recommendedBy }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
}

// Who voted, as mentions (never pings). For the global board only people who
// voted from THIS server are named — other servers' members stay anonymous.
function votersLine(e, guildData, isGlobal) {
  const local = isGlobal ? (e.by || []).filter((id) => guildData.recommendations?.[e.mediaId]?.recommendedBy?.includes(id)) : e.by || [];
  if (!local.length) return isGlobal ? '-# nobody from this server yet' : '';
  const shown = local.slice(0, 6).map((id) => `<@${id}>`).join(' ');
  return `-# 💜 ${isGlobal ? 'from here: ' : ''}${shown}${local.length > 6 ? ` +${local.length - 6}` : ''}`;
}

function buildRecommendPayload(scope, guildData, data) {
  const isGlobal = scope === 'global';
  const entries = buildRecommendEntries(isGlobal ? data.globalRecommendations : guildData.recommendations);
  const scopeLabel = isGlobal ? '🌍 Global' : '🏠 This server';
  const children = [ui.text(`-# ✦ TV TRACKER · ${isGlobal ? 'EVERY SERVER' : 'THIS SERVER'}\n## ⭐ Most recommended movies & shows`)];

  if (!entries.length) {
    children.push(ui.text(`*No recommendations ${isGlobal ? 'anywhere' : 'in this server'} yet — use \`/recommend\` to start the board!*`));
  } else {
    const totalVotes = entries.reduce((sum, e) => sum + e.count, 0);
    children.push(ui.text(`-# ${scopeLabel} · ${totalVotes} ${totalVotes === 1 ? 'vote' : 'votes'} across ${entries.length} title${entries.length === 1 ? '' : 's'} · one vote per person`));
    children.push(ui.divider());
    const medals = ['🥇', '🥈', '🥉'];
    const max = entries[0].count;
    entries.slice(0, 3).forEach((e, i) => {
      const cover = data.watchStats?.[e.mediaId]?.cover || null;
      children.push(ui.row([`${medals[i]} **[${ui.esc(ui.clip(e.title, 70))}](${e.siteUrl})**`, `\`${ui.bar(e.count, max, 12)}\`  **${e.count}** ${e.count === 1 ? 'vote' : 'votes'}`, votersLine(e, guildData, isGlobal) || null].filter(Boolean), cover));
    });
    if (entries.length > 3) {
      children.push(
        ui.text(
          entries
            .slice(3)
            .map((e, i) => `\`#${i + 4}\` [${ui.esc(ui.clip(e.title, 60))}](${e.siteUrl}) · **${e.count}**${votersLine(e, guildData, isGlobal) ? `\n${votersLine(e, guildData, isGlobal)}` : ''}`)
            .join('\n')
        )
      );
    }
  }
  children.push(ui.divider());
  if (entries.length) {
    children.push(
      ui.select(
        `recwho_${scope}`,
        '👥 See who voted for…',
        entries.map((e) => ({ label: ui.clip(e.title, 100), value: String(e.mediaId), description: `${e.count} ${e.count === 1 ? 'vote' : 'votes'}`, emoji: '💜' }))
      )
    );
  }
  children.push(buildRecommendScopeRow(scope));
  return ui.fit([ui.card(RECOMMEND_EMBED_COLOR, children)]);
}

// Everyone (from this server) who recommended one anime, with their messages.
async function buildVotersPayload(scope, guildData, data, mediaId) {
  const local = guildData.recommendations?.[mediaId] || {};
  const global = data.globalRecommendations?.[mediaId] || {};
  const rec = scope === 'global' ? global : local;
  const voters = local.recommendedBy || [];
  const soc = await loadSocial();
  const lines = voters.map((id) => {
    const note = soc.users[id]?.recommendations?.find((x) => String(x.mediaId) === String(mediaId))?.message;
    return `💜 <@${id}>${note ? `\n-# “${ui.softEsc(ui.clip(note, 120))}”` : ''}`;
  });
  const cover = data.watchStats?.[mediaId]?.cover || null;
  const others = (global.recommendedBy || []).filter((id) => !voters.includes(id)).length;
  const children = [
    ui.row(
      [
        '-# 💜 WHO RECOMMENDED IT',
        `## ${rec.siteUrl ? `[${ui.esc(ui.clip(rec.title || 'this title', 80))}](${rec.siteUrl})` : ui.esc(rec.title || 'this title')}`,
        `-# **${voters.length}** from this server${others ? ` · ${others} more in other servers` : ''}`,
      ],
      cover
    ),
    ui.divider(),
    ui.text(lines.length ? lines.join('\n').slice(0, 3500) : '*Nobody in this server has recommended it — only people in other servers.*'),
  ];
  return ui.fit([ui.card(RECOMMEND_EMBED_COLOR, children)]);
}

function buildRecommendScopeRow(scope) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('recscope')
    .setPlaceholder('Choose a scope to view')
    .addOptions(
      { label: 'This Server', description: 'Recommendations made in this server', value: 'guild', emoji: '🏠', default: scope !== 'global' },
      { label: 'Global', description: 'Recommendations from every server (one vote per person)', value: 'global', emoji: '🌍', default: scope === 'global' }
    );
  return new ActionRowBuilder().addComponents(menu);
}

async function handleRecommendAnimes(interaction, guildData, data) {
  await respond(interaction, buildRecommendPayload('guild', guildData, data));
}

async function handleSelectMenu(interaction) {
  if (interaction.customId.startsWith('recwho_') && interaction.guildId) {
    const data = await loadData();
    const guildData = ensureGuildData(data, interaction.guildId);
    const scope = interaction.customId.split('_')[1] === 'global' ? 'global' : 'guild';
    await respond(interaction, { ...(await buildVotersPayload(scope, guildData, data, interaction.values[0])), flags: ui.V2 | EPHEMERAL });
    return;
  }
  if (interaction.customId !== 'recscope' || !interaction.guildId) return;
  const data = await loadData();
  const guildData = ensureGuildData(data, interaction.guildId);
  const scope = interaction.values[0] === 'global' ? 'global' : 'guild';
  const payload = buildRecommendPayload(scope, guildData, data);

  // Only the person who ran the command switches the shared message; anyone
  // else gets their own private copy instead of changing it for everybody.
  const ownerId = interaction.message.interactionMetadata?.user?.id;
  if (ownerId && ownerId !== interaction.user.id) {
    await respond(interaction, { ...payload, flags: ui.V2 | EPHEMERAL });
    return;
  }
  try {
    // An old classic-embed board can't switch layouts in place: reply fresh.
    if (!interaction.message.flags?.has?.(MessageFlags.IsComponentsV2)) await interaction.reply({ ...payload, flags: ui.V2 | EPHEMERAL });
    else await interaction.update(payload);
  } catch (e) {
    console.error('Failed to update recommend scope:', e.message);
  }
}

/* ----- /signin, /signout ----- */
function trackHereButton(data, guildId, anilistId) {
  if (!guildId) return null;
  const g = data.guilds[guildId];
  if (!g?.channelId || (g.users || []).some((u) => u.id === anilistId)) return null;
  return ui.button('trk_here', 'Post my activity in this server', { emoji: '📡', style: ButtonStyle.Success });
}

const pendingLogins = new Map(); // discord user id -> timer for an open /signin

async function handleSignIn(interaction, data) {
  if (!isOAuthConfigured()) {
    await respond(interaction, {
      content: '🔧 Simkl sign-in isn’t switched on for this bot yet. The owner needs to add a Simkl Client ID (`/archive tvtracker`).',
      flags: EPHEMERAL,
    });
    return;
  }
  const linked = data.linkedAccounts[interaction.user.id];
  if (linked?.token) {
    await respond(interaction, {
      ...ui.notice({
        label: 'Simkl account',
        title: `🔐 You’re signed in as [${ui.esc(linked.anilistName)}](${linked.siteUrl || 'https://simkl.com'})`,
        body: 'To switch accounts, run `/signout` first, then `/signin` again.',
        thumbnail: linked.avatar,
        buttons: [trackHereButton(data, interaction.guildId, linked.anilistId)],
        footer: 'Only you can see this',
      }),
      flags: ui.V2 | EPHEMERAL,
    });
    return;
  }

  if (!(await safeDefer(interaction, true))) return;
  let login;
  try {
    login = await simkl.startDeviceLogin();
  } catch (e) {
    console.error('Simkl sign-in start failed:', e.message);
    await respond(interaction, { content: '⚠️ Simkl isn’t responding right now (this is on Simkl’s side). Try again in a few minutes.' });
    return;
  }
  const minutes = Math.max(1, Math.round(login.expiresIn / 60));
  await respond(interaction, {
    ...ui.notice({
      label: 'Simkl account',
      title: '🔐 Sign in to Simkl',
      body: [
        `1. Open **${login.verificationUrl}**`,
        `2. Enter this code: **\`${login.userCode}\`**`,
        '3. Approve TV Tracker. I’ll notice and finish here.',
        '',
        '• TV Tracker reads your watch history to post and count it',
        '• It never changes your Simkl lists',
        `• You’ll be tracked in this server automatically (if its admins allow it)`,
        `• The code expires in about ${minutes} minutes`,
      ].join('\n'),
      buttons: [ui.linkButton(login.verificationUrl, 'Open Simkl', '🔐')],
      footer: 'Only you can see this',
    }),
    flags: ui.V2 | EPHEMERAL,
  });
  watchDeviceLogin(interaction, login);
}

// Polls Simkl until the person approves, the code expires, or they say no.
function watchDeviceLogin(interaction, login) {
  const discordId = interaction.user.id;
  const guildId = interaction.guildId;
  const deadline = Date.now() + login.expiresIn * 1000;
  let waitMs = login.interval * 1000;
  if (pendingLogins.has(discordId)) clearTimeout(pendingLogins.get(discordId));

  const finish = async (payload) => {
    pendingLogins.delete(discordId);
    try {
      await interaction.editReply({ ...payload, flags: ui.V2 });
    } catch {
      await interaction.user.send({ ...payload, flags: ui.V2 }).catch(() => {});
    }
  };
  const fail = (title, body) => finish(ui.notice({ accent: 0xfb7185, label: 'Simkl account', title, body }));
  const schedule = (ms) => {
    const timer = setTimeout(tick, ms);
    timer.unref?.();
    pendingLogins.set(discordId, timer);
  };

  async function tick() {
    pendingLogins.delete(discordId);
    if (Date.now() > deadline) return fail('⌛ Code expired', 'Run `/signin` again to get a new code.');
    let result;
    try {
      result = await simkl.pollDeviceLogin(login.deviceCode);
    } catch (e) {
      console.error('Simkl sign-in check failed:', e.message);
      return Date.now() < deadline ? schedule(waitMs) : fail('Sign-in didn’t finish', 'Simkl didn’t answer in time. Run `/signin` again.');
    }
    if (result.state === 'pending') return schedule(waitMs);
    if (result.state === 'slow_down') {
      waitMs += 5000;
      return schedule(waitMs);
    }
    if (result.state === 'denied') return fail('Sign-in cancelled', 'You said no on Simkl, so nothing was linked.');
    if (result.state === 'expired') return fail('⌛ Code expired', 'Run `/signin` again to get a new code.');

    // Approved. Save it first: a failed name lookup must never lose a sign-in.
    let who;
    try {
      who = await simkl.getAccount(result.token);
    } catch (e) {
      console.error('Simkl account lookup failed after sign-in:', e.message);
      who = { id: null, name: interaction.user.username, avatar: null, siteUrl: 'https://simkl.com' };
    }
    const data = await loadData();
    // The Simkl account number identifies this person everywhere (stats,
    // tracking). If Simkl didn't say, derive a stable number from Discord's.
    const simklId = Number(who.id) > 0 ? Number(who.id) : 1e12 + Number(BigInt(discordId) % 1000000000n);
    const account = {
      anilistId: simklId,
      anilistName: who.name,
      avatar: who.avatar || interaction.user.displayAvatarURL({ size: 128, extension: 'png' }),
      siteUrl: who.siteUrl || 'https://simkl.com',
      linkedAt: new Date().toISOString(),
      token: result.token,
      refreshToken: result.refreshToken || null,
      expiresAt: result.expiresIn ? Date.now() + result.expiresIn * 1000 : null,
    };
    data.linkedAccounts[discordId] = account;
    await saveData(data);
    await finish(
      ui.notice({
        accent: 0x34d399,
        label: 'Simkl account',
        title: `✅ Linked to [${ui.esc(account.anilistName)}](${account.siteUrl})`,
        body: 'Use `/tracking` in any server to turn your live posts on or off.',
        thumbnail: account.avatar,
      })
    );
    await sendLinkedConfirmation(discordId, account, guildId).catch((e) => console.error('Linked confirmation failed:', e.message));
  }

  schedule(waitMs);
}

async function handleSignOut(interaction, data) {
  const linked = data.linkedAccounts[interaction.user.id];
  if (!linked) {
    await respond(interaction, { content: 'You’re not signed in. Use `/signin` to link your Simkl account.', flags: EPHEMERAL });
    return;
  }
  delete data.linkedAccounts[interaction.user.id];
  await saveData(data);
  const stillOff = isOptedOut(data, linked.anilistId);
  await respond(interaction, {
    content: `👋 Unlinked **${linked.anilistName}** from your Discord account.${
      stillOff ? '\nYour live activity stays **off** — sign in again any time to turn it back on.' : ''
    }`,
    flags: EPHEMERAL,
  });
}

// Adds an Simkl account to a server's tracked list (no backlog dump).
async function trackInGuild(data, guildId, account, addedBy) {
  const guildData = ensureGuildData(data, guildId);
  if (guildData.users.some((u) => u.id === account.anilistId)) return { ok: false, reason: 'exists' };
  const latest = await getRecentActivities(account.anilistId, 1).catch(() => []);
  guildData.users.push({
    username: account.anilistName,
    id: account.anilistId,
    lastActivityId: latest[0]?.id || 0,
    addedBy,
    avatar: account.avatar || null,
    autoTracked: true,
  });
  await saveData(data);
  return { ok: true, channelId: guildData.channelId };
}

async function sendLinkedConfirmation(discordUserId, account, guildId) {
  const user = await client.users.fetch(discordUserId).catch(() => null);
  let trackedLine = '';
  // Signing in from a server tracks you there too (unless its admins turned that off).
  if (guildId && client.guilds.cache.has(guildId)) {
    const data = await loadData();
    const soc = await loadSocial();
    const g = data.guilds[guildId];
    if (g?.channelId && peekConfig(soc, guildId).autoTrack) {
      const res = await trackInGuild(data, guildId, account, discordUserId).catch(() => ({ ok: false }));
      if (res.ok) trackedLine = `\n\n📡 Your activity will now post in <#${res.channelId}> (**${ui.esc(client.guilds.cache.get(guildId)?.name || 'the server')}**).`;
    }
  }
  if (!user) return;
  await user
    .send(
      ui.notice({
        label: 'Simkl linked',
        title: `✅ Linked to [${ui.esc(account.anilistName)}](${account.siteUrl})`,
        body: `Use \`/tracking\` in any server to turn your live activity posts on or off.${trackedLine}`,
        thumbnail: account.avatar,
      })
    )
    .catch(() => {});
}

/* ----- /tracking (live activity on/off, owner only) ----- */
function trackedInGuilds(data, anilistId) {
  const names = [];
  for (const [guildId, g] of Object.entries(data.guilds)) {
    if ((g.users || []).some((u) => u.id === anilistId)) names.push(client.guilds.cache.get(guildId)?.name || 'a server');
  }
  return names;
}

function buildTrackingPanel(data, account, guildId) {
  const off = isOptedOut(data, account.anilistId);
  const servers = trackedInGuilds(data, account.anilistId);
  const serverLine = servers.length
    ? `Tracked in **${servers.length}** server${servers.length === 1 ? '' : 's'}: ${servers.slice(0, 10).map((n) => ui.esc(n)).join(', ')}${servers.length > 10 ? '…' : ''}`
    : 'Nobody is tracking your profile right now.';
  const here = guildId ? data.guilds[guildId] : null;
  const trackedHere = here && (here.users || []).some((u) => u.id === account.anilistId);
  const hereLine = !guildId
    ? null
    : !here?.channelId
      ? '-# This server hasn’t picked an activity channel yet (admins: `/serversettings`).'
      : trackedHere
        ? `-# ✅ Tracked here · posts go to <#${here.channelId}>`
        : '-# ⚠️ You’re **not tracked in this server** yet — that’s why nothing posts here.';
  return ui.notice({
    accent: off ? 0xfb7185 : 0x34d399,
    label: `Live activity · ${account.anilistName}`,
    title: off ? '🔴 Live activity is OFF' : '🟢 Live activity is ON',
    thumbnail: account.avatar,
    body: [
      off
        ? 'Your Simkl updates are **not** posted anywhere (your stats and streak still update privately). Turning it back on starts from your *next* update — nothing you did while it was off gets posted.'
        : 'Your Simkl updates are posted in every server tracking you.',
      '',
      serverLine,
      hereLine,
    ]
      .filter((x) => x !== null)
      .join('\n'),
    buttons: [
      off ? ui.button('trk_on', 'Turn on', { emoji: '🟢', style: ButtonStyle.Success }) : ui.button('trk_off', 'Turn off', { emoji: '🔴', style: ButtonStyle.Danger }),
      trackHereButton(data, guildId, account.anilistId),
    ],
    footer: 'Only you can change this — it applies everywhere',
  });
}

async function setLiveActivity(data, account, on, byUserId) {
  const key = String(account.anilistId);
  if (on) {
    if (!data.trackingOptOut[key]) return;
    delete data.trackingOptOut[key];
    // Skip anything they did while it was off: fast-forward every tracked
    // entry for this profile to their latest activity.
    const latest = await getRecentActivities(account.anilistId, 1).catch(() => []);
    const latestId = latest[0]?.id;
    if (latestId) {
      for (const g of Object.values(data.guilds)) {
        for (const u of g.users || []) if (u.id === account.anilistId) u.lastActivityId = Math.max(u.lastActivityId || 0, latestId);
      }
    }
  } else {
    data.trackingOptOut[key] = { since: new Date().toISOString(), by: byUserId };
  }
  await saveData(data);
}

async function handleTracking(interaction, data) {
  const account = data.linkedAccounts[interaction.user.id];
  if (!account) {
    await respond(interaction, {
      ...ui.notice({
        label: 'Live activity',
        title: '🔐 Sign in first',
        body: 'To make sure only the **real owner** of an Simkl profile can turn its live activity on or off, link your Simkl account first with `/signin` — then run `/tracking` again.',
      }),
      flags: ui.V2 | EPHEMERAL,
    });
    return;
  }

  const status = interaction.options.getString('status');
  if (status === 'on' || status === 'off') {
    if (!(await safeDefer(interaction, true))) return;
    await setLiveActivity(data, account, status === 'on', interaction.user.id);
  }
  await respond(interaction, { ...buildTrackingPanel(data, account, interaction.guildId), flags: ui.V2 | EPHEMERAL });
}

async function handleTrackingButton(interaction, on) {
  const data = await loadData();
  const account = data.linkedAccounts[interaction.user.id];
  if (!account) {
    await respond(interaction, { content: 'You need to `/signin` first.', flags: EPHEMERAL });
    return;
  }
  try {
    await interaction.deferUpdate();
  } catch {
    return;
  }
  await setLiveActivity(data, account, on, interaction.user.id);
  await interaction.editReply(buildTrackingPanel(data, account, interaction.guildId)).catch((e) => console.error('Failed to refresh tracking panel:', e.message));
}

// "Post my activity in this server" (from /signin and /tracking).
async function handleTrackHereButton(interaction) {
  const data = await loadData();
  const account = data.linkedAccounts[interaction.user.id];
  if (!account || !interaction.guildId) return respond(interaction, { content: 'Sign in with `/signin` first.', flags: EPHEMERAL });
  try {
    await interaction.deferUpdate();
  } catch {
    return;
  }
  const res = await trackInGuild(data, interaction.guildId, account, interaction.user.id);
  const note = res.ok ? `✅ Done — your next Simkl update posts in <#${res.channelId}>.` : 'You’re already tracked here.';
  await interaction.editReply(buildTrackingPanel(data, account, interaction.guildId)).catch(() => {});
  await interaction.followUp({ content: note, flags: EPHEMERAL }).catch(() => {});
}

/* ----- /help ----- */
async function handleHelp(interaction) {
  const sections = [
    ['📡 Tracking', ['`/track` — post someone’s Simkl activity here', '`/untrack` — stop tracking a profile', '`/list` · `/whostracking` — who’s tracked in this server', '`/serversettings` — channel, recaps, boards & more *(admins)*']],
    ['🪪 Your profile', ['`/profile` — your movie & TV page (or `/profile user:@someone`)', '`/settings` — theme, banner, showcase, activity style, privacy', '`/signin` · `/signout` — link your Simkl · `/tracking` — posts on/off']],
    [
      '📚 Lists & reviews',
      ['`/find info · search · trending · random` — look anything up', '`/watchlater` · `/myfavorites` · `/rotation` — view, add, remove', '`/collection` — custom lists like “Comfort Anime”', '`/recommend` — recommend an anime with a message', '`/review write · read · browse` — write and discover reviews', '`/favorites` — anyone’s Simkl favourites'],
    ],
    ['⭐ Ratings & search', ['`/rate` — score any movie or show 1-10 · `/ratings` — server top rated, someone’s page, or one title', '`/watched` — who here watched a title, what someone watched, or search the server’s history']],
    ['📊 Stats & community', ['`/stats` — month, lifetime, streaks · `/recap` — monthly recap', '`/leaderboard` — server boards · `/mostrecommended` — most recommended (and who voted)', '-# Weekly + monthly server recaps post automatically; your personal recap arrives by DM on the 1st']],
    ['💬 Other', ['`/feedback` — rate TV Tracker & tell the developer anything', '`/update` — post an update notice silently *(Manage Server)*']],
    ['🔘 On activity posts', ['🤍 Like · ✍️ Review · 🗂️ Save to a list · 📊 Info — replies only you can see', 'React to a post and its owner gets a private DM']],
  ];
  const children = [ui.row(['-# ✦ TV TRACKER', '## Commands & buttons', '-# Everything TV Tracker can do'], client.user.displayAvatarURL({ size: 256, extension: 'png' }))];
  for (const [title, lines] of sections) {
    children.push(ui.divider());
    children.push(ui.text(`**${title}**\n${lines.join('\n')}`));
  }
  const invite = getInviteUrl();
  const links = [invite ? ui.linkButton(invite, 'Add to a server', '➕') : null, ui.linkButton(nudge.TOPGG_URL, 'Review on Top.gg', '⭐')];
  children.push(ui.divider());
  children.push(ui.actionRow(links));
  await respond(interaction, { ...ui.fit([ui.card(DEFAULT_COLOR, children)]), flags: ui.V2 | EPHEMERAL });
}

/* ----- /update (silent announcement in this server) ----- */
async function handleUpdate(interaction, guildData) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await respond(interaction, { content: 'You need the **Manage Server** permission to do that.', flags: EPHEMERAL });
    return;
  }
  const custom = interaction.options.getString('message')?.trim();
  const picked = interaction.options.getChannel('channel');
  const channel =
    picked ||
    (guildData.channelId ? await client.channels.fetch(guildData.channelId).catch(() => null) : null) ||
    interaction.channel;
  if (!channel?.isTextBased?.()) {
    await respond(interaction, { content: 'Pick a text channel to post in.', flags: EPHEMERAL });
    return;
  }
  const missing = await missingChannelPermsFresh(channel);
  if (missing.length) {
    await respond(interaction, { content: `I can't post in <#${channel.id}> — missing **${missing.map(prettyPerm).join(', ')}**.`, flags: EPHEMERAL });
    return;
  }

  const avatar = client.user.displayAvatarURL({ size: 256, extension: 'png' });
  const payload = custom
    ? ui.notice({ label: 'TV Tracker update', title: null, body: ui.softEsc(custom.replace(/\\n/g, '\n')), thumbnail: avatar, footer: `Posted by ${ui.esc(interaction.member?.displayName || interaction.user.username)}` })
    : ui.notice({ label: 'What’s new', title: LATEST_UPDATE.title, body: LATEST_UPDATE.items.map((i) => `• ${i}`).join('\n'), thumbnail: avatar, footer: LATEST_UPDATE.footer });

  try {
    // @silent: shows normally, but no push notification or sound for anyone.
    await channel.send({ ...payload, flags: ui.V2 | MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
  } catch (e) {
    await respond(interaction, { content: `Couldn't post: ${e.message}`, flags: EPHEMERAL });
    return;
  }
  await respond(interaction, { content: `🔕 Posted ${custom ? 'your update' : 'the latest changelog'} silently in <#${channel.id}>.`, flags: EPHEMERAL });
}

/* ----- /feedback ----- */
async function handleFeedbackCommand(interaction) {
  const data = await loadData();
  const last = data.feedback.find((f) => f.userId === interaction.user.id);
  if (last && Date.now() - new Date(last.createdAt).getTime() < feedback.COOLDOWN_MS) {
    await respond(interaction, { content: '⏳ You just sent feedback — give it a minute before sending more.', flags: EPHEMERAL });
    return;
  }
  try {
    await interaction.showModal(feedback.buildFeedbackModal());
  } catch (e) {
    console.error('Failed to show feedback modal:', e.message);
    await respond(interaction, { content: 'Couldn’t open the feedback form — please try again.', flags: EPHEMERAL });
  }
}

async function handleModalSubmit(interaction) {
  if (interaction.customId !== feedback.MODAL_ID) return;
  const submission = feedback.readFeedbackSubmission(interaction);
  if (!submission) {
    await respond(interaction, { content: 'Please fill in the rating, title and message.', flags: EPHEMERAL });
    return;
  }
  const data = await loadData();
  const entry = {
    id: `cmd-${interaction.id}`,
    source: 'discord',
    ...submission,
    userId: interaction.user.id,
    userName: interaction.user.username,
    userAvatar: interaction.user.displayAvatarURL({ size: 64 }),
    guildId: interaction.guildId || null,
    guildName: interaction.guild?.name || null,
    createdAt: new Date().toISOString(),
  };
  data.feedback.unshift(entry);
  await saveData(data);
  console.log(`New feedback (${submission.rating}/5) from ${interaction.user.username}: ${submission.title}`);
  await respond(interaction, { ...feedback.buildThanksCard(entry), flags: ui.V2 | EPHEMERAL });
}

/* ---------------------------------------------------------------------------
 * Buttons
 * ------------------------------------------------------------------------- */
async function handleButton(interaction) {
  const { customId } = interaction;
  if (customId === 'trk_on' || customId === 'trk_off') return handleTrackingButton(interaction, customId === 'trk_on');
  if (customId === 'trk_here') return handleTrackHereButton(interaction);

  if (!interaction.guildId) return;
  const [action, idStr] = customId.split('_');
  const mediaId = parseInt(idStr, 10);
  if (!mediaId || !['wl', 'rec', 'fav', 'info', 'like', 'rvw', 'col', 'rate'].includes(action)) return;

  // Forms must be the very first response (no defer before a modal).
  if (action === 'rate') {
    const data = await loadData();
    const post = data.guilds[interaction.guildId]?.recentPosts?.[interaction.message?.id];
    return ratings.openRateForm(interaction, mediaId, post?.mediaTitle || post?.animeTitle);
  }
  if (action === 'rvw') {
    const data = await loadData();
    const post = data.guilds[interaction.guildId]?.recentPosts?.[interaction.message?.id];
    const knownTitle = post?.mediaTitle || post?.animeTitle || interaction.message?.embeds?.[0]?.description?.match(/^# \[(.+?)\]\(/m)?.[1];
    return reviewsFeature.openWriteForm(interaction, mediaId, knownTitle);
  }

  // Ack Discord's 3s window first. If that fails the interaction is gone.
  if (!(await safeDefer(interaction, true))) return;

  const data = await loadData();
  const guildData = ensureGuildData(data, interaction.guildId);

  try {
    if (action === 'wl') await handleListToggleButton(interaction, mediaId, 'watchlist');
    else if (action === 'fav') await handleListToggleButton(interaction, mediaId, 'favorites');
    else if (action === 'rec') await handleRecommendButton(interaction, data, guildData, mediaId);
    else if (action === 'info') await handleMoreInfoButton(interaction, mediaId);
    else if (action === 'like') await handleLikeButton(interaction, data, guildData, mediaId);
    else if (action === 'col') {
      const media = await getMediaById(mediaId).catch(() => null);
      if (!media) return respond(interaction, { content: '⚠️ Simkl isn’t responding right now (their side). Try again in a bit.' });
      const s = await loadSocial();
      await respond(interaction, collectionsFeature.saveToPayload(social.getUser(s, interaction.user.id), media));
    }
  } catch (err) {
    console.error(`Error handling button ${customId}:`, err);
    await respond(interaction, { content: 'Something went wrong. Try again in a bit.' });
  }
}

// Small private confirmation card with the cover, used by the post buttons.
function confirmCard(media, heading, sub, buttons = []) {
  const snap = mediaSnapshot(media);
  return ui.fit([ui.card(ui.ANILIST_BLUE, [ui.row([`-# ${heading}`, `### ${ui.esc(snap.title)}`, sub], snap.cover), ui.actionRow(buttons)].filter(Boolean))]);
}

// Watch later + Favorite: one list per person (stored with their profile).
async function handleListToggleButton(interaction, mediaId, field) {
  const s = await loadSocial();
  const u = social.getUser(s, interaction.user.id);
  social.markGuild(u, interaction.guildId);
  const list = u[field];
  const isWatch = field === 'watchlist';
  const media = await getMediaById(mediaId).catch(() => null);
  const existing = list.find((e) => e.mediaId === mediaId);

  if (existing) {
    social.removeItem(list, mediaId);
    await saveSocial();
    const fallback = { id: mediaId, title: { english: existing.title }, siteUrl: existing.siteUrl, coverImage: { large: existing.cover } };
    await respond(
      interaction,
      confirmCard(media || fallback, isWatch ? '📌 REMOVED FROM WATCH LATER' : '⭐ REMOVED FROM FAVORITES', `-# ${list.length} left`, [
        ui.button(`col_${mediaId}`, 'Save to other lists', { emoji: '🗂️' }),
      ])
    );
    return;
  }

  if (!media) {
    await respond(interaction, { content: "⚠️ Couldn't reach Simkl to save that (Simkl-side hiccup). Try again in a bit." });
    return;
  }
  const res = social.addItem(list, mediaSnapshot(media), field);
  if (!res.ok) {
    await respond(interaction, { content: `Your ${isWatch ? 'Watch Later' : 'Favorites'} list is full — make room with \`/${isWatch ? 'watchlater' : 'myfavorites'}\`.` });
    return;
  }
  await saveSocial();
  await respond(
    interaction,
    confirmCard(media, isWatch ? '📌 ADDED TO WATCH LATER' : '⭐ ADDED TO FAVORITES', `-# #${list.length} on your list · tap the button again on the post to remove`, [
      ui.button(`c:v:me:${field}:1:${Math.floor((list.length - 1) / collectionsFeature.PAGE)}`, isWatch ? 'Open Watch Later' : 'Open Favorites', { emoji: isWatch ? '📌' : '⭐' }),
      ui.button(`col_${mediaId}`, 'More lists', { emoji: '🗂️' }),
    ])
  );
}

// Adds/removes one person's recommend vote in this server's + the global tally.
async function applyRecommendVote(guildId, userId, media, add) {
  const data = await loadData();
  const mediaId = media.id;
  const title = titleOf(media);
  if (guildId) {
    const guildData = ensureGuildData(data, guildId);
    const rec = (guildData.recommendations[mediaId] ||= { title: null, siteUrl: null, recommendedBy: [] });
    rec.title = title;
    rec.siteUrl = media.siteUrl;
    if (add && !rec.recommendedBy.includes(userId)) rec.recommendedBy.push(userId);
    if (!add) rec.recommendedBy = rec.recommendedBy.filter((id) => id !== userId);
  }
  const globalRec = (data.globalRecommendations[mediaId] ||= { title, siteUrl: media.siteUrl, recommendedBy: [] });
  globalRec.title = title;
  globalRec.siteUrl = media.siteUrl;
  if (add && !globalRec.recommendedBy.includes(userId)) globalRec.recommendedBy.push(userId);
  if (!add) {
    const stillElsewhere = Object.values(data.guilds).some((g) => g.recommendations?.[mediaId]?.recommendedBy?.includes(userId));
    if (!stillElsewhere) globalRec.recommendedBy = globalRec.recommendedBy.filter((id) => id !== userId);
  }
  await saveData(data);
}

// Updates the counts on a post after a Like (or an old Recommend) click.
// Posts from the short-lived modern layout only get their Like label
// rewritten; classic embed posts get the current button row.
async function refreshPostButtons(interaction, guildData, rootId) {
  try {
    const msg = interaction.message;
    const likeCount = guildData.recentPosts[msg.id]?.likes?.length || 0;
    const json = (msg.components || []).map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
    if (msg.flags?.has?.(MessageFlags.IsComponentsV2)) {
      await msg.edit({ components: activityPost.withLikeCount(json, likeCount) });
      return;
    }
    // Classic embed posts: swap in the current button row with the new count.
    const infoId = activityPost.findButtonId(json, 'info') || rootId;
    await msg.edit({ components: [postRow(rootId, infoId, likeCount)] });
  } catch (e) {
    console.error('Failed to refresh post buttons:', e.message);
  }
}

async function handleRecommendButton(interaction, data, guildData, mediaId) {
  const userId = interaction.user.id;
  const alreadyRecommended = Boolean(guildData.recommendations[mediaId]?.recommendedBy?.includes(userId));
  const media = await getMediaById(mediaId).catch(() => null);
  const fallback = { id: mediaId, title: { english: guildData.recommendations[mediaId]?.title || 'this title' }, siteUrl: guildData.recommendations[mediaId]?.siteUrl || `https://simkl.com` };
  await applyRecommendVote(interaction.guildId, userId, media || fallback, !alreadyRecommended);

  // Mirror it in the person's own Recommendations list (shown on their profile).
  const s = await loadSocial();
  const u = social.getUser(s, userId);
  social.markGuild(u, interaction.guildId);
  if (alreadyRecommended) social.removeItem(u.recommendations, mediaId);
  else if (media) social.addItem(u.recommendations, mediaSnapshot(media), 'recommendations');
  await saveSocial();

  await refreshPostButtons(interaction, guildData, mediaId);

  // DM the post's owner on a fresh recommend (not a removal).
  const rec = guildData.recommendations[mediaId] || {};
  if (!alreadyRecommended) {
    const postInfo = guildData.recentPosts[interaction.message.id];
    const ownerId = postInfo ? profileOwnerId(data, postInfo.anilistId, postInfo.addedBy) : null;
    if (ownerId && ownerId !== userId) {
      const owner = await client.users.fetch(ownerId).catch(() => null);
      if (owner) {
        const animeName = rec.title || postInfo.animeTitle || 'a title';
        const cover = postInfo?.cover || interaction.message.embeds[0]?.image?.url || interaction.message.embeds[0]?.thumbnail?.url;
        await owner
          .send(
            ui.notice({
              accent: postInfo?.color ?? interaction.message.embeds[0]?.color ?? RECOMMEND_EMBED_COLOR,
              label: '💜 New recommendation',
              title: `${ui.esc(interaction.user.displayName || interaction.user.username)} recommended it`,
              body: `<@${userId}> recommended **${rec.siteUrl ? `[${ui.esc(animeName)}](${rec.siteUrl})` : ui.esc(animeName)}** that you were watching!\n-# 🏠 ${ui.esc(interaction.guild.name)}`,
              thumbnail: cover,
              buttons: [ui.linkButton(interaction.message.url, 'Jump to post', '↗️')],
            })
          )
          .catch((e) => console.error('Failed to DM recommend notification:', e.message));
      }
    }
  }

  if (alreadyRecommended) {
    await respond(interaction, confirmCard(media || fallback, '💜 RECOMMENDATION REMOVED', '-# Removed from your profile’s recommendations too'));
    return;
  }
  await respond(
    interaction,
    confirmCard(media || fallback, '💜 YOU RECOMMENDED', '-# It’s on your profile now — add a message so people know why', [
      ui.button(`c:note:recommendations:${mediaId}`, 'Add a message', { emoji: '✏️', style: ui.ButtonStyle.Primary }),
      ui.button(`p:t:${userId}:recs:0`, 'My recommendations', { emoji: '💜' }),
    ])
  );
}

// ❤️ Like on an activity post: count on the button + a quiet DM to the owner.
async function handleLikeButton(interaction, data, guildData, rootId) {
  const userId = interaction.user.id;
  const post = (guildData.recentPosts[interaction.message.id] ||= { addedBy: null, anilistId: null, animeTitle: null });
  post.likes = post.likes || [];
  const had = post.likes.includes(userId);
  post.likes = had ? post.likes.filter((x) => x !== userId) : [...post.likes, userId];
  await saveData(data);
  await refreshPostButtons(interaction, guildData, rootId);
  await respond(interaction, { content: had ? '🤍 Unliked.' : '❤️ Liked! They’ll get a quiet DM.' });

  const ownerId = profileOwnerId(data, post.anilistId, post.addedBy);
  if (had || !ownerId || ownerId === userId) return;
  const key = `like:${interaction.message.id}:${userId}`;
  if (Date.now() - (reactionDmSeen.get(key) || 0) < REACTION_DM_DEDUPE_MS) return;
  reactionDmSeen.set(key, Date.now());
  const owner = await client.users.fetch(ownerId).catch(() => null);
  if (!owner) return;
  const cover = post.cover || interaction.message.embeds[0]?.image?.url || interaction.message.embeds[0]?.thumbnail?.url;
  await owner
    .send(
      ui.notice({
        accent: post.color ?? interaction.message.embeds[0]?.color ?? DEFAULT_COLOR,
        label: '❤️ New like',
        title: `${ui.esc(interaction.user.displayName || interaction.user.username)} liked your activity`,
        body: `<@${userId}> liked you watching **${ui.esc(post.animeTitle || 'a title')}**\n-# 🏠 ${ui.esc(interaction.guild.name)}`,
        thumbnail: cover,
        buttons: [ui.linkButton(interaction.message.url, 'Jump to post', '↗️')],
      })
    )
    .catch(() => {});
}

/* ----- More Info ----- */
async function getMediaDetailsCached(mediaId) {
  const hit = mediaDetailsCache.get(mediaId);
  if (hit && Date.now() - hit.at < MEDIA_DETAILS_TTL_MS) return hit.media;
  const media = await getMediaDetails(mediaId);
  if (media) boundedSet(mediaDetailsCache, mediaId, { at: Date.now(), media });
  return media;
}

// Walks the franchise forward from its root along SEQUEL links and returns
// the ordered list of TV-style entries (TV / TV Short / ONA) — i.e. "seasons".
// Movies/OVAs between seasons are passed through but not counted.
async function getFranchiseSeasonIds(rootId) {
  if (franchiseCache.has(rootId)) return franchiseCache.get(rootId);
  const ids = [];
  const visited = new Set();
  let cursor = rootId;
  for (let hop = 0; hop < MAX_FRANCHISE_HOPS && cursor && !visited.has(cursor); hop++) {
    visited.add(cursor);
    const media = await getMediaRelations(cursor).catch(() => null);
    if (!media) break;
    if (media.type === 'ANIME' && TV_FORMATS.has(media.format)) ids.push(media.id);
    const sequels = (media.relations?.edges || []).filter((e) => e.relationType === 'SEQUEL' && e.node?.type === 'ANIME');
    const next = sequels.find((e) => TV_FORMATS.has(e.node.format)) || sequels[0];
    cursor = next?.node?.id;
  }
  boundedSet(franchiseCache, rootId, ids);
  return ids;
}

// The "More Info" panel for any anime (used by the post button and /find).
async function buildMoreInfoPayload(mediaId, extra = {}) {
  let media;
  try {
    media = await getMediaDetailsCached(mediaId);
  } catch (e) {
    console.error('More Info lookup failed:', e.message);
  }
  if (!media) return null;

  let seasonNumber = null;
  let totalSeasons = null;
  if (media.type === 'ANIME') {
    try {
      const { rootId } = await resolveSeasonInfo(mediaId, titleOf(media), media.siteUrl, media.type);
      const seasonIds = await getFranchiseSeasonIds(rootId);
      if (seasonIds.length) {
        totalSeasons = seasonIds.length;
        const idx = seasonIds.indexOf(mediaId);
        seasonNumber = idx === -1 ? null : idx + 1;
      }
    } catch (e) {
      console.error('Season count failed:', e.message);
    }
  }
  return buildMoreInfo(media, { seasonNumber, totalSeasons, ...extra });
}

async function handleMoreInfoButton(interaction, mediaId) {
  const payload = await buildMoreInfoPayload(mediaId);
  if (!payload) {
    await respond(interaction, { content: '⚠️ Simkl isn’t responding right now (this is on Simkl’s side). Try again in a bit.' });
    return;
  }
  await respond(interaction, payload);
}

/* ---------------------------------------------------------------------------
 * Activity post building (layout lives in features/activityPost.js)
 * ------------------------------------------------------------------------- */
function postRow(rootId, infoMediaId, likeCount = 0) {
  return activityPost.postButtons(rootId, infoMediaId, { likeCount });
}

function getPopularityRank(rankings) {
  if (!rankings) return null;
  const entry = rankings.find((r) => r.type === 'POPULAR' && r.allTime);
  if (!entry || entry.rank > 100) return null;
  return entry.rank;
}

// Walks Simkl's PREQUEL chain to the franchise root (e.g. Season 1).
// Everything downstream (title link, Watch Later, Recommend) keys on the
// root, so seasons consolidate. Season number counts TV-style entries only,
// so a movie between seasons doesn't shift "season 2" to "season 3".
async function resolveSeasonInfo(mediaId, fallbackTitle, fallbackSiteUrl, mediaType) {
  if (seasonCache.has(mediaId)) return seasonCache.get(mediaId);

  let tvCount = 0;
  let currentIsTv = false;
  let rootId = mediaId;
  let rootTitle = fallbackTitle;
  let rootSiteUrl = fallbackSiteUrl;
  let rootRankings = null;
  let lookupFailed = false;

  let cursorId = mediaId;
  for (let hop = 0; hop < MAX_SEASON_HOPS; hop++) {
    const media = await getMediaRelations(cursorId).catch(() => null);
    if (!media) {
      lookupFailed = hop === 0;
      break;
    }
    if (hop === 0) {
      rootRankings = media.rankings || null;
      currentIsTv = media.type === 'ANIME' && TV_FORMATS.has(media.format);
      if (currentIsTv) tvCount = 1;
    }
    const type = media.type || mediaType;
    const prequel = (media.relations?.edges || []).find((e) => e.relationType === 'PREQUEL' && (!type || e.node?.type === type));
    if (!prequel) break;

    if (TV_FORMATS.has(prequel.node.format)) tvCount += 1;
    rootId = prequel.node.id;
    rootTitle = prequel.node.title?.english || prequel.node.title?.romaji || rootTitle;
    rootSiteUrl = prequel.node.siteUrl || rootSiteUrl;
    rootRankings = prequel.node.rankings || null;
    cursorId = prequel.node.id;
  }

  const result = {
    season: currentIsTv && tvCount > 1 ? tvCount : null,
    rootId,
    rootTitle,
    rootSiteUrl,
    popularityRank: getPopularityRank(rootRankings),
  };
  // Don't cache a result that only exists because Simkl was down.
  if (!lookupFailed) boundedSet(seasonCache, mediaId, result);
  return result;
}

// The side-bar colour: worked out from the poster itself (what covers most of
// the picture — see imageColor.js). A colour stored on the media is only the
// fallback for when the image can't be read.
async function coverColor(media) {
  const cover = media?.coverImage || {};
  const picked = await getCoverColor(cover.medium || cover.large || cover.extraLarge).catch(() => null);
  if (typeof picked === 'number') return picked;
  const hex = cover.color;
  if (typeof hex === 'string' && /^#?[0-9a-f]{6}$/i.test(hex)) return parseInt(hex.replace('#', ''), 16);
  return DEFAULT_COLOR;
}

// "Sep rated Orange 9/10." — a short, quiet line in the server's feed channel
// when someone rates something for the first time (not on edits). Skipped for
// private profiles and for people hiding their recent activity.
async function announceRating({ userId, guildId, title, score }) {
  try {
    if (!guildId || !title) return;
    const [data, soc] = await Promise.all([loadData(), loadSocial()]);
    const channelId = data.guilds?.[guildId]?.channelId;
    if (!channelId) return;
    const u = social.peekUser(soc, userId);
    if (u.privacy.profile === 'private' || u.privacy.hide.includes('activity')) return;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || missingChannelPerms(channel).length) return;
    const name = social.anilistFor(data, userId)?.name || (await client.users.fetch(userId).catch(() => null))?.username || 'Someone';
    await channel.send({
      content: `⭐ ${ui.esc(ui.clip(name, 40))} rated ${ui.esc(ui.clip(title, 80))} ${score}/10.`,
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressNotifications,
    });
  } catch (e) {
    console.warn('Rating announcement failed:', e.message);
  }
}

async function buildPostPayload({ username, avatarUrl = null, activity, seasonInfo, look, ownerId, mentionId, streak, cfg, guildId = null, likeCount = 0, preview = false, discordId = null }) {
  const color = activity.media ? await coverColor(activity.media).catch(() => DEFAULT_COLOR) : DEFAULT_COLOR;
  const communityLine = await communityLineFor(activity, seasonInfo).catch((e) => {
    console.warn('Community stats failed:', e.message);
    return '';
  });
  const { spoilerUrl, ...payload } = activityPost.buildActivityPost({ username, avatarUrl, activity, streak, seasonInfo, look, ownerId, mentionId, color, cfg, likeCount, preview, communityLine });
  // 18+ cover as a Discord spoiler (click to reveal), attached to the message.
  if (spoilerUrl) {
    try {
      const res = await fetch(spoilerUrl, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const ext = (spoilerUrl.match(/\.(png|jpe?g|gif|webp)(?:$|\?)/i)?.[1] || 'jpg').toLowerCase();
        payload.files = [{ attachment: Buffer.from(await res.arrayBuffer()), name: `SPOILER_cover.${ext}` }];
      }
    } catch (e) {
      console.warn('Spoiler cover download failed:', e.message);
    }
  }
  return payload;
}
// What TV Tracker users did with this title (watching / watched / reviews /
// likes / rating) for the line under the poster. Counts every season.
async function communityLineFor(activity, seasonInfo) {
  if (activity?.__typename !== 'ListActivity' || !activity.media) return '';
  const rootId = seasonInfo?.rootId || activity.media.id;
  const ids = new Set([activity.media.id, rootId]);
  if (activity.media.type === 'ANIME') {
    for (const id of await getFranchiseSeasonIds(rootId).catch(() => [])) ids.add(id);
  }
  const [core, soc, st] = await Promise.all([loadData(), loadSocial(), loadStats()]);
  return communityStats.lineFor({ core, soc, st, ids, rootId });
}

/* ---------------------------------------------------------------------------
 * Poller
 * ------------------------------------------------------------------------- */
async function pollAllGuilds() {
  if (isPaused || !client.isReady()) return;
  // If a poll is still running (slow Simkl), don't start a second one on
  // top of it — overlapping polls used to double-post the same activity.
  if (pollRunning) {
    console.warn('Previous poll still running — skipping this tick.');
    return;
  }
  pollRunning = true;
  const started = Date.now();
  try {
    await runBackground(pollOnce); // background: leaves Simkl headroom for commands
  } catch (e) {
    console.error('Poll failed:', e.stack || e.message);
  } finally {
    pollRunning = false;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (Date.now() - started > 60000) console.warn(`Poll took ${secs}s`);
  }
}

function sortEvents(list) {
  return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id || 0) - (b.id || 0));
}

async function pollOnce() {
  const data = await loadData();
  const soc = await loadSocial();
  const st = await loadStats();
  const tzFor = (anilistId) => {
    const ownerId = social.discordFor(data, anilistId);
    return (ownerId && soc.users[ownerId]?.prefs?.timezone) || social.DEFAULT_TZ;
  };

  // Every Simkl account we know: tracked in a server OR signed in.
  const accounts = new Set();
  for (const [guildId, g] of Object.entries(data.guilds)) {
    if (!client.guilds.cache.has(guildId)) continue;
    for (const u of g.users || []) accounts.add(u.id);
  }
  for (const acct of Object.values(data.linkedAccounts)) accounts.add(acct.anilistId);
  // Start somewhere different each poll, so if Simkl rate-limits us part
  // way through, it's not always the same people who miss out.
  const order = [...accounts];
  if (order.length) {
    const k = pollRotation++ % order.length;
    order.push(...order.splice(0, k));
  }

  // 1) Fetch each account once: activities + recent list entries. Work out
  //    merged / no-activity updates (features/feed.js).
  const feeds = new Map(); // anilistId -> { activities, entries, merged, synthetic }
  let coreChanged = false;
  for (const anilistId of order) {
    if (isPaused) break;
    try {
      const f = await getRecentFeed(anilistId, 25);
      const ev = feed.expand(feed.stateFor(data, anilistId), f.activities, f.entries);
      feeds.set(anilistId, { ...f, ...ev });
      coreChanged = true;
      const latest = f.activities[0];
      feedHealth.set(anilistId, { at: Date.now(), ok: true, error: null, latestId: latest?.id || null, latestAt: latest?.createdAt || null, entries: f.entries ? f.entries.length : null, merged: ev.merged.length, synthetic: ev.synthetic.length });
      if (ev.merged.length || ev.synthetic.length) console.log(`[feed] Simkl ${anilistId}: ${ev.merged.length} merged + ${ev.synthetic.length} list-only update(s)`);
    } catch (e) {
      feedHealth.set(anilistId, { ...(feedHealth.get(anilistId) || {}), at: Date.now(), ok: false, error: e.message.slice(0, 300) });
      console.error(`Failed fetching Simkl user ${anilistId}:`, e.message);
    }
    if (feedHealth.size > 2000) feedHealth.delete(feedHealth.keys().next().value);
  }

  // 2) Specific tags (Isekai, Satire…) for the shows in this poll's new
  //    updates — one request for all of them.
  const dayAgo = Date.now() / 1000 - 86400;
  const needTags = new Set();
  for (const f of feeds.values()) {
    for (const a of [...f.activities, ...f.merged, ...f.synthetic]) if (a.media && (a.createdAt || 0) > dayAgo) needTags.add(a.media.id);
  }
  if (needTags.size) {
    try {
      const tags = await getMediaTags([...needTags]);
      for (const f of feeds.values()) for (const a of [...f.activities, ...f.merged, ...f.synthetic]) if (a.media && tags.has(a.media.id)) a.media.tags = tags.get(a.media.id);
    } catch (e) {
      console.warn('Tag lookup failed (posts fall back to genres):', e.message);
    }
  }

  // 2b) "Don't track" mutes: updates in a category someone muted completely are
  //     dropped here, so they're neither posted nor counted in stats.
  const ownerOf = new Map(Object.entries(data.linkedAccounts || {}).map(([discordId, a]) => [String(a.anilistId), discordId]));
  for (const [anilistId, f] of feeds) {
    const owner = ownerOf.get(String(anilistId));
    const muted = owner && soc.users[owner] ? social.getUser(soc, owner).mutes.track : [];
    if (!muted.length) continue;
    const keep = (a) => !categories.mutedBy(a.media, muted);
    f.activities = f.activities.filter(keep);
    f.merged = f.merged.filter(keep);
    f.synthetic = f.synthetic.filter(keep);
  }

  // 3) Stats & streaks — recorded even when posting is off.
  // Global All-Time Watches counts each observed update once per Simkl
  // account. The per-account high-water mark avoids cross-server duplicates
  // without an ever-growing event ledger, and is independent of Discord sends.
  globalWatchStats.seed(data);
  let watchesChanged = false;
  for (const [anilistId, f] of feeds) {
    const { baseline, events } = globalWatchStats.pending(data, anilistId, f.activities);
    if (baseline) watchesChanged = true;
    let processedThrough = Number(data.watchStatLastActivityId[String(anilistId)]) || 0;
    for (const activity of events) {
      if (activity.__typename === 'ListActivity' && activity.media?.type === 'ANIME') {
        try {
          const seasonInfo = await resolveSeasonInfo(activity.media.id, titleOf(activity.media), activity.media.siteUrl, activity.media.type);
          globalWatchStats.add(data, seasonInfo.rootId, {
            title: seasonInfo.rootTitle,
            siteUrl: seasonInfo.rootSiteUrl,
            cover: activity.media.coverImage?.large,
          });
          watchesChanged = true;
        } catch (e) {
          console.warn(`Failed counting activity ${activity.id} for ${anilistId}:`, e.message);
          break; // retry this activity next poll; don't move past the gap
        }
      }
      processedThrough = Number(activity.id) || processedThrough;
    }
    if (processedThrough > (Number(data.watchStatLastActivityId[String(anilistId)]) || 0)) {
      globalWatchStats.advance(data, anilistId, processedThrough);
      watchesChanged = true;
    }
    // Simkl has no activity stream: every watch arrives as a list change
    // (features/feed.js), worked out once per account per poll. Count each
    // one here, so the total is the same however many servers post it.
    for (const activity of f.synthetic || []) {
      if (activity.__typename !== 'ListActivity' || !activity.media) continue;
      try {
        const seasonInfo = await resolveSeasonInfo(activity.media.id, titleOf(activity.media), activity.media.siteUrl, activity.media.type);
        globalWatchStats.add(data, seasonInfo.rootId, {
          title: seasonInfo.rootTitle,
          siteUrl: seasonInfo.rootSiteUrl,
          cover: activity.media.coverImage?.large,
        });
        watchesChanged = true;
      } catch (e) {
        console.warn(`Failed counting a Simkl update for ${anilistId}:`, e.message);
      }
    }
  }
  if (watchesChanged) coreChanged = true;
  let statsChanged = false;
  for (const [anilistId, f] of feeds) {
    try {
      if (statsEngine.record(st, anilistId, f.activities, tzFor(anilistId), [...f.merged, ...f.synthetic])) statsChanged = true;
    } catch (e) {
      console.error(`Failed recording stats for Simkl user ${anilistId}:`, e.message);
    }
  }
  if (statsChanged) saveStats();

  // 4) Post new activity in each server.
  let changed = coreChanged;
  for (const guildId of Object.keys(data.guilds)) {
    if (isPaused) break;
    const guildData = ensureGuildData(data, guildId);
    if (!guildData.channelId || !guildData.users.length) continue;
    if (!client.guilds.cache.has(guildId)) continue; // bot was removed from this server
    const cfg = peekConfig(soc, guildId);

    const channel = await client.channels.fetch(guildData.channelId).catch(() => null);
    if (!channel) continue;
    const missing = await missingChannelPermsFresh(channel);
    if (missing.length) {
      if (!warnedChannels.has(channel.id)) {
        warnedChannels.add(channel.id);
        console.warn(`Can't post in #${channel.name} (${guildId}) — missing ${missing.join(', ')}. Skipping until fixed.`);
      }
      // DM the owner about it, at most once a week per server (saved, so restarts don't repeat it).
      const guild = client.guilds.cache.get(guildId);
      if (guild && await dmOwnerMissingPerms(guild, `in #${channel.name}`, missing, guildData)) changed = true;
      continue;
    }
    warnedChannels.delete(channel.id);
    if (!guildData.postKeys) guildData.postKeys = {}; // flood protection: what was posted here lately
    let sentThisCheck = 0;

    for (const user of [...guildData.users]) {
      const f = feeds.get(user.id);
      if (!f) continue; // fetch failed this poll — try again next time
      try {
        const last = user.lastActivityId || 0;
        const fresh = f.activities.filter((a) => a.id > last);
        // Merged updates only for activities this server already posted;
        // list-only updates always (the feed memory prevents backlogs).
        const extra = [...f.merged.filter((a) => a.id <= last), ...f.synthetic];
        const events = sortEvents([...fresh, ...extra]);
        if (!events.length) continue;
        const advance = () => {
          const maxId = Math.max(last, ...fresh.map((a) => a.id));
          if (maxId > (user.lastActivityId || 0)) user.lastActivityId = maxId;
          changed = true;
        };
        if (isOptedOut(data, user.id)) {
          // Owner turned live activity off: skip posting, but don't build a backlog either.
          advance();
          continue;
        }

        const ownerId = profileOwnerId(data, user.id, user.addedBy);
        const look = ownerId && soc.users[ownerId] ? social.getUser(soc, ownerId) : null;
        const streak = statsEngine.streakOf(st.users[String(user.id)], tzFor(user.id)).current;

        // Server settings first (status posts, manga, 18+), then flood protection.
        const postable = [];
        for (const activity of events) {
          const isText = activity.__typename === 'TextActivity' || activity.__typename === 'MessageActivity';
          const skip =
            (isText && !cfg.postText) ||
            (activity.media?.type === 'MANGA' && !cfg.postManga) ||
            (activity.media?.isAdult && cfg.mature === 'skip') ||
            // Categories this server blocks, or the person muted for posts.
            Boolean(categories.mutedBy(activity.media, [...(cfg.blockedCats || []), ...(look?.mutes?.posts || [])]));
          if (skip) {
            if (activity.id > (user.lastActivityId || 0)) user.lastActivityId = activity.id;
            changed = true;
          } else postable.push(activity);
        }
        if (!postable.length) {
          advance();
          continue;
        }
        const plan = flood.plan(postable, { anilistId: user.id, burst: cfg.burst, recent: guildData.postKeys, capLeft: flood.GUILD_CAP - sentThisCheck });
        if (plan.duplicates.length) console.log(`[flood] ${user.username} in ${guildId}: skipped ${plan.duplicates.length} repeat(s)`);
        const mentionId = cfg.ping === 'off' ? null : user.addedBy || null;

        // The pile that built up → one "caught up" post.
        if (plan.bundled.length) {
          const items = plan.bundled.map((ev) => ({
            title: ev.media ? titleOf(ev.media) : 'Status post',
            status: ev.status || 'posted',
            text: ev.media ? `${activityPost.statusVerb(ev.status)}${activityPost.progressWords(ev) ? ` ${activityPost.progressWords(ev)}` : ''}${ev.createdAt ? ` · <t:${Math.floor(ev.createdAt)}:R>` : ''}` : 'posted on Simkl',
            cover: ev.media?.coverImage?.large || ev.media?.coverImage?.medium || null,
          }));
          const lastMedia = [...plan.bundled].reverse().find((e) => e.media)?.media;
          const color = lastMedia ? await coverColor(lastMedia).catch(() => DEFAULT_COLOR) : DEFAULT_COLOR;
          await channel.send(activityPost.buildCatchUpPost({ username: user.username, avatarUrl: user.avatar, items, mentionId, color }));
          console.log(`[flood] ${user.username} in ${guildId}: bundled ${plan.bundled.length} update(s) into one post`);
          sentThisCheck++;
          flood.remember(guildData.postKeys, user.id, plan.bundled);
          for (const ev of plan.bundled) if (ev.id > (user.lastActivityId || 0) && !ev.synthetic) user.lastActivityId = ev.id;
          changed = true;
        }

        for (const activity of plan.individual) {
          let seasonInfo = null;
          if (activity.__typename === 'ListActivity' && activity.media) {
            seasonInfo = await resolveSeasonInfo(activity.media.id, titleOf(activity.media), activity.media.siteUrl, activity.media.type);
          }

          const { accent, ...payload } = await buildPostPayload({ username: user.username, avatarUrl: user.avatar, activity, seasonInfo, look, ownerId, mentionId, streak, cfg, guildId, discordId: ownerId || user.addedBy || null });
          const sentMessage = await channel.send(payload);
          sentThisCheck++;
          flood.remember(guildData.postKeys, user.id, [activity]);

          guildData.recentPosts[sentMessage.id] = {
            addedBy: user.addedBy || null,
            anilistId: user.id,
            animeTitle: seasonInfo ? seasonInfo.rootTitle : null,
            mediaTitle: activity.media ? titleOf(activity.media) : null,
            siteUrl: seasonInfo ? seasonInfo.rootSiteUrl : null,
            rootId: seasonInfo ? seasonInfo.rootId : null,
            mediaId: activity.media?.id || null,
            cover: activity.media?.coverImage?.large || activity.media?.coverImage?.medium || null,
            color: typeof accent === 'number' ? accent : null,
            postedAt: new Date().toISOString(),
            likes: [],
          };
          // Advance per activity, so a failure halfway never re-posts the earlier ones.
          if (activity.id > (user.lastActivityId || 0) && !activity.synthetic) user.lastActivityId = activity.id;
          changed = true;
        }
        advance();
      } catch (e) {
        console.error(`Failed polling ${user.username}:`, e.message);
      }
    }

    // Keep recentPosts bounded (insertion order is chronological).
    const postKeys = Object.keys(guildData.recentPosts);
    if (postKeys.length > MAX_RECENT_POSTS) {
      for (const k of postKeys.slice(0, postKeys.length - MAX_RECENT_POSTS)) delete guildData.recentPosts[k];
      changed = true;
    }
  }

  if (changed) await saveData(data);
  await recaps.runScheduled().catch((e) => console.error('Scheduled recaps failed:', e.stack || e.message));
}

// Settings → Activity posts → "Preview a post": the person's latest real
// activity (or a sample) rendered with their unsaved draft settings.
async function buildActivityPreview(userId, draftUser) {
  const data = await loadData();
  const st = await loadStats();
  const al = social.anilistFor(data, userId);
  let activity = null;
  if (al) {
    const acts = await getRecentActivities(al.id, 10).catch(() => []);
    activity = acts.find((a) => a.__typename === 'ListActivity' && a.media?.type === 'ANIME') || null;
  }
  if (!activity) {
    // A sample: whatever is trending on Simkl right now.
    const sample = (await catalog.getTrendingMedia(1).catch(() => []))[0];
    const m = sample ? await getMediaDetailsCached(sample.id).catch(() => null) : null;
    if (!m) return null;
    activity = {
      __typename: 'ListActivity',
      id: 0,
      status: m.format === 'MOVIE' ? 'completed' : 'watched episode',
      progress: m.format === 'MOVIE' ? null : '5',
      createdAt: Math.floor(Date.now() / 1000),
      media: { ...m, coverImage: { extraLarge: m.coverImage?.extraLarge, large: m.coverImage?.large, medium: m.coverImage?.large, color: m.coverImage?.color } },
    };
  }
  if (!activity.media.tags) {
    const tags = await getMediaTags([activity.media.id]).catch(() => null);
    if (tags) activity.media.tags = tags.get(activity.media.id);
  }
  const seasonInfo = await resolveSeasonInfo(activity.media.id, titleOf(activity.media), activity.media.siteUrl, activity.media.type);
  const tz = draftUser?.prefs?.timezone || social.DEFAULT_TZ;
  const streak = al ? statsEngine.streakOf(st.users[String(al.id)], tz).current : 3;
  const avatarUrl = al ? data.linkedAccounts[userId]?.avatar || null : null;
  const { accent, ...payload } = await buildPostPayload({ username: al?.name || 'you', avatarUrl, activity, seasonInfo, look: draftUser, ownerId: userId, mentionId: null, streak, cfg: {}, preview: true, discordId: userId });
  return payload;
}


// One-time move from the first TV Tracker data format (tracked people keyed by
// Discord id, "movie_123" keys) to this one (Simkl account ids, number ids).
async function migrateTvTracker() {
  const data = await loadData();
  if (data.tvFormat >= 2) return;
  for (const [discordId, a] of Object.entries(data.linkedAccounts || {})) {
    if (a.anilistId) continue;
    if (!a.token) {
      delete data.linkedAccounts[discordId];
      continue;
    }
    let id = Number(a.simklId) > 0 ? Number(a.simklId) : null;
    let name = a.name;
    if (!id) {
      const who = await simkl.getAccount(a.token).catch(() => null);
      if (who && Number(who.id) > 0) id = Number(who.id);
      if (who?.name) name = who.name;
    }
    if (!id) id = 1e12 + Number(BigInt(discordId) % 1000000000n);
    data.linkedAccounts[discordId] = {
      anilistId: id,
      anilistName: name || 'Simkl user',
      avatar: a.avatar || null,
      siteUrl: a.siteUrl || 'https://simkl.com',
      linkedAt: a.linkedAt || new Date().toISOString(),
      token: a.token,
      refreshToken: a.refreshToken || null,
      expiresAt: a.expiresAt || null,
    };
  }
  const optOut = {};
  for (const [k, v] of Object.entries(data.trackingOptOut || {})) {
    const acct = data.linkedAccounts[k];
    optOut[acct ? String(acct.anilistId) : k] = v;
  }
  data.trackingOptOut = optOut;
  const byKey = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      const id = catalog.idFromKey(k) || (Number(k) > 1 ? Number(k) : null);
      if (id) out[id] = v;
    }
    return out;
  };
  for (const g of Object.values(data.guilds || {})) {
    g.users = (g.users || [])
      .map((u) => {
        if (u.id) return u;
        const acct = data.linkedAccounts[u.discordId];
        return acct ? { username: acct.anilistName, id: acct.anilistId, lastActivityId: 0, addedBy: u.addedBy || null, avatar: acct.avatar } : null;
      })
      .filter(Boolean);
    g.recommendations = byKey(g.recommendations);
    g.recentPosts = {};
  }
  data.globalRecommendations = byKey(data.globalRecommendations);
  for (const lists of Object.values(data.userLists || {})) {
    for (const field of ['watchlist', 'favorites']) {
      lists[field] = (lists[field] || []).map((e) => (e.mediaId ? e : { ...e, mediaId: catalog.idFromKey(e.key) })).filter((e) => e.mediaId);
    }
  }
  data.tvFormat = 2;
  await saveData(data);
  console.log('Moved TV Tracker data to the new format.');
}

/* ---------------------------------------------------------------------------
 * Start
 * ------------------------------------------------------------------------- */
(async () => {
  if (!process.env.DISCORD_TOKEN) {
    console.error('DISCORD_TOKEN is not set — cannot log in.');
    return;
  }
  // Warm every storage document before anything can touch it.
  await Promise.all([loadData(), loadSocial(), loadStats()]);
  await migrateTvTracker().catch((e) => console.error('TV Tracker data move failed:', e.message));
  await migrateListsToSocial().catch((e) => console.error('List migration failed:', e.message));
  await recordBoot();
  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (e) {
    console.error('Discord login failed:', e.message);
    // Exit so Render restarts us instead of sitting there half-alive.
    await flushData();
    process.exit(1);
  }
})();

// Exposed only so the handlers can be exercised in isolation; unused at runtime.
module.exports = {
  _internals: { client, app, migrateTvTracker, dispatchInteraction, buildActivityPreview, buildPostPayload, handleSlashCommand, handleButton, handleModalSubmit, handleSelectMenu, pollOnce, resolveSeasonInfo, getFranchiseSeasonIds, feedHealth },
};
