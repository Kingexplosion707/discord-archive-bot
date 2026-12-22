const { ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } = require('discord.js');
const ui = require('./ui');
const social = require('./social');
const { pickTags, searchUrl } = require('./tags');
const { paletteFor } = require('./themes');

/* ---------------------------------------------------------------------------
 * Activity posts: the classic embed look (author avatar, big cover), plus the
 * newer details: profile status (above the card), a progress bar under the
 * title, specific tags, and what the TV Tracker community has done with the
 * show (watching / watched / reviews / likes / rating) under the cover.
 * The owner's /settings still decide the style (full/compact/minimal), the
 * colour, and which details show.
 * ------------------------------------------------------------------------- */

const NEW_FIELDS = ['progress', 'status']; // added after people had saved settings

function statusEmoji(status) {
  const s = (status || '').toLowerCase();
  if (s.includes('complet')) return '✅';
  if (s.includes('drop')) return '🗑️';
  if (s.includes('paus')) return '⏸️';
  if (s.includes('plan')) return '📌';
  if (s.includes('rewatch') || s.includes('reread')) return '🔁';
  if (s.includes('watch')) return '▶️';
  if (s.includes('read')) return '📖';
  return '📺';
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function statusVerb(status) {
  const s = (status || '').toLowerCase();
  if (s.includes('complet')) return 'Completed';
  if (s.includes('drop')) return 'Dropped';
  if (s.includes('paus')) return 'Paused';
  if (s.includes('plan')) return s.includes('read') ? 'Plans to read' : 'Plans to watch';
  if (s.includes('rewatch')) return 'Rewatched';
  if (s.includes('reread')) return 'Reread';
  if (s.includes('watch')) return 'Watched';
  if (s.includes('read')) return 'Read';
  return capitalize(s) || 'Updated';
}

// "episode 5" / "episodes 3 - 5" / "chapter 120"
function progressWords(activity) {
  if (!activity.progress) return '';
  const manga = activity.media?.type === 'MANGA';
  const range = String(activity.progress).includes('-');
  const unit = manga ? (range ? 'chapters' : 'chapter') : range ? 'episodes' : 'episode';
  return `${unit} ${activity.progress}`;
}

// How many episodes/chapters an update covers: "5" → 1, "3 - 5" → 3.
function progressCount(progress) {
  const nums = String(progress || '')
    .split('-')
    .map((x) => parseInt(x.trim(), 10))
    .filter(Number.isFinite);
  if (!nums.length) return 0;
  return nums.length === 1 ? 1 : Math.max(1, Math.max(...nums) - Math.min(...nums) + 1);
}

// The sentence that leads into the title (which sits on the next line):
//   "Watched an episode of" · "Watched 3 episodes of" · "Finished watching" …
// The exact episode number lives in the progress bar under the title.
function fluentCaption(activity) {
  const s = (activity.status || '').toLowerCase();
  // A movie has no episodes: it's simply watched (or rewatched).
  if (activity.media?.format === 'MOVIE') {
    if (s.includes('rewatch')) return 'Rewatched';
    if (s.includes('complet') || (s.includes('watch') && !/plan|paus/.test(s))) return 'Watched';
  }
  const manga = activity.media?.type === 'MANGA';
  const n = progressCount(activity.progress);
  const noun = manga ? 'chapter' : 'episode';
  const amount = n > 1 ? `${n} ${noun}s` : `a${noun === 'episode' ? 'n' : ''} ${noun}`; // "an episode" / "a chapter"
  if (s.includes('complet')) return manga ? 'Finished reading' : 'Finished watching';
  if (s.includes('drop')) return 'Dropped';
  if (s.includes('paus')) return manga ? 'Paused reading' : 'Paused watching';
  if (s.includes('plan')) return manga ? 'Plans to read' : 'Plans to watch';
  if (s.includes('rewatch') || s.includes('reread')) {
    const verb = s.includes('reread') ? 'Reread' : 'Rewatched';
    return n ? `${verb} ${amount} of` : manga ? 'Finished rereading' : 'Finished rewatching';
  }
  if (s.includes('watch') || s.includes('read')) {
    const verb = manga || s.includes('read') ? 'Read' : 'Watched';
    return n ? `${verb} ${amount} of` : verb;
  }
  return capitalize(s) || 'Updated';
}

// Plain "watched an episode" updates lead with ▶️ on the left; every other
// kind (finished, dropped, paused, plans…) keeps its emoji on the right.
function captionLine(activity) {
  const s = (activity.status || '').toLowerCase();
  const text = fluentCaption(activity);
  const plainWatch = activity.media?.type !== 'MANGA' && s.includes('watch') && !/rewatch|complet|drop|paus|plan/.test(s);
  return plainWatch ? `▶️ ${text}` : `${text} ${statusEmoji(activity.status)}`;
}

// "Ecpro10 watched 2 episodes of Re:Zero!" — the line that leads each post
// (and shows up in notifications, where embeds don't).
function notificationLine(username, activity, rootTitle) {
  const who = ui.esc(ui.clip(username || 'Someone', 40));
  if (activity.__typename === 'TextActivity') return `${who} posted a status update.`;
  if (activity.__typename === 'MessageActivity') return `${who} sent a message.`;
  if (activity.__typename !== 'ListActivity' || !activity.media) return `${who} has new Simkl activity.`;
  const title = ui.esc(ui.clip(rootTitle || 'something', 80));
  const manga = activity.media.type === 'MANGA';
  const s = (activity.status || '').toLowerCase();
  if (activity.media.format === 'MOVIE') {
    if (s.includes('rewatch')) return `${who} rewatched ${title}!`;
    if (s.includes('complet') || (s.includes('watch') && !/plan|paus/.test(s))) return `${who} watched ${title}!`;
  }
  const n = progressCount(activity.progress);
  const unit = manga ? 'chapter' : 'episode';
  const amount = n > 1 ? `${n} ${unit}s` : `${manga ? 'a' : 'an'} ${unit}`;
  if (s.includes('complet')) return `${who} completed ${title}!`;
  if (s.includes('drop')) return `${who} dropped ${title}.`;
  if (s.includes('paus')) return `${who} paused ${title}.`;
  if (s.includes('plan')) return `${who} added ${title} to their ${manga ? 'reading list' : 'watchlist'}!`;
  if (s.includes('rewatch') || s.includes('reread')) {
    return n ? `${who} ${s.includes('reread') ? 'reread' : 'rewatched'} ${amount} of ${title}!` : `${who} rewatched ${title}!`;
  }
  if (s.includes('watch') || s.includes('read')) {
    const reading = manga || s.includes('read');
    if (!reading && String(activity.progress).trim() === '1') return `${who} just started watching ${title}!`;
    if (reading && String(activity.progress).trim() === '1') return `${who} just started reading ${title}!`;
    return n ? `${who} ${reading ? 'read' : 'watched'} ${amount} of ${title}!` : `${who} ${reading ? 'read' : 'watched'} ${title}!`;
  }
  return `${who} updated ${title}.`;
}

function lastNumber(progress) {
  const nums = String(progress || '')
    .split('-')
    .map((x) => parseInt(x.trim(), 10))
    .filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : null;
}

// Where they are in THIS season: { done, total, pct, next }
function seasonProgress(activity) {
  const m = activity.media || {};
  if (m.format === 'MOVIE') return null; // a movie has no episodes to count
  const s = (activity.status || '').toLowerCase();
  const manga = m.type === 'MANGA';
  const total = manga ? m.chapters || null : m.episodes || null;
  let done = null;
  if (s.includes('complet')) done = total;
  else if (s.includes('watch') || s.includes('read') || s.includes('paus') || s.includes('drop')) done = lastNumber(activity.progress);
  if (done === null || done === undefined) return null;
  const shown = total ? Math.min(done, total) : done;
  return {
    done: shown,
    total,
    pct: total ? Math.round((shown / total) * 1000) / 10 : null,
    next: !manga && m.nextAiringEpisode?.airingAt ? m.nextAiringEpisode : null,
    unit: manga ? 'chapter' : 'episode',
  };
}

function showSet(a) {
  const show = new Set(a?.show || social.DEFAULT_ACTIVITY_FIELDS);
  // People who saved settings before a field existed get it switched on.
  if (!a?.v) for (const f of NEW_FIELDS) show.add(f);
  return show;
}

function likeButton(rootId, likeCount) {
  return new ButtonBuilder()
    .setCustomId(`like_${rootId}`)
    .setLabel(likeCount ? `Like · ${likeCount}` : 'Like')
    .setEmoji('🤍')
    .setStyle(ButtonStyle.Danger);
}

// The button row under every post. `extraButtons` lets later features add one.
// (No Rate button any more: ratings still work through reviews and /rate.
// Old posts that still carry one keep working.)
function postButtons(rootId, infoMediaId, { likeCount = 0 } = {}) {
  const target = infoMediaId || rootId;
  return ui.actionRow([
    likeButton(rootId, likeCount),
    new ButtonBuilder().setCustomId(`rvw_${target}`).setLabel('Review').setEmoji('✍️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`col_${rootId}`).setLabel('Save').setEmoji('🗂️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`info_${target}`).setLabel('Info').setEmoji('📊').setStyle(ButtonStyle.Secondary),
  ]);
}

function stripDescription(text) {
  if (!text) return '';
  return text
    .replace(/~!.*?!~/gs, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripMarkup(text) {
  return (text || '')
    .replace(/img\d*\(.*?\)/g, '')
    .replace(/webm\(.*?\)/g, '')
    .replace(/youtube\(.*?\)/g, '')
    .replace(/~!.*?!~/gs, '')
    .replace(/[_*~`]/g, '')
    .trim();
}

/**
 * Classic activity post (an embed), with the newer details folded in.
 *
 *   Sep watched an episode of Re:ZERO!             ← message text (this is what notifications show)
 *   @Sep                                           ← the quiet ping
 *  ┌──────────────────────────────────────────────┐
 *  │ (avatar) Sep 🔥 5                             │  author line, links to Simkl
 *  │ ▶️ Watched an episode of                      │
 *  │ # Title                                       │
 *  │ -# Season 2                                   │
 *  │ ▰▰▰▰▰▰▰▱▱▱▱▱  7 / 12 · 58% · ep 8 in 3 days  │  progress, right under the title
 *  │ ⭐ 8.4/10 • ❤️ #12 • 🔞 • 🏷️ tags              │
 *  │ short synopsis…                               │
 *  │ [ big cover ]                                 │  full style (thumbnail otherwise)
 *  │ -# 🕒 Sep 21, 2026 4:12 PM · 3 minutes ago    │  when they watched it
 *  │ 💬 “status” | Binge Watcher | TV Tracker · 👥 4 watching … • Today at 4:12 │  one line; Discord adds the date
 *  └──────────────────────────────────────────────┘
 *  [🤍 Like] [✍️ Review] [🗂️ Save] [📊 More info]
 *
 * @param o.username      Simkl name
 * @param o.avatarUrl     Simkl avatar (author icon)
 * @param o.activity      Simkl activity (or a feed.js event shaped like one)
 * @param o.streak        current streak (days)
 * @param o.seasonInfo    { season, rootId, rootTitle, rootSiteUrl, popularityRank }
 * @param o.look          owner's social user (settings) or null
 * @param o.ownerId       Discord id of the profile owner (for badges)
 * @param o.mentionId     Discord id to quietly mention, or null
 * @param o.color         accent colour already worked out (cover colour)
 * @param o.cfg           server config (mature handling)
 * @param o.likeCount     current likes
 * @param o.communityLine what TV Tracker users did with this title (string, optional)
 * @param o.preview       disable buttons (settings preview)
 *
 * Returns the message payload plus `accent` and `spoilerUrl` (an 18+ cover
 * the caller attaches as a SPOILER_ file); strip both before sending.
 */
function buildActivityPost(o) {
  const { username, activity, streak = 0, seasonInfo, look, ownerId, mentionId, cfg = {} } = o;
  const a = look?.activity || { style: 'full', color: 'cover', show: social.DEFAULT_ACTIVITY_FIELDS };
  const show = showSet(a);
  const style = a.style || 'full';
  const profileUrl = `https://simkl.com`;

  let accent = typeof o.color === 'number' ? o.color : ui.ANILIST_BLUE;
  if (a.color === 'theme') accent = paletteFor(look?.profile).accent;
  else if (a.color === 'anilist') accent = ui.ANILIST_BLUE;

  const embed = new EmbedBuilder().setColor(accent);
  if (activity.createdAt) embed.setTimestamp(new Date(activity.createdAt * 1000));

  // Author line: avatar, name, streak. (Their Discord @handle isn't repeated
  // here — the quiet ping above the card already says who it is.)
  const streakBit = show.has('streak') && streak > 0 ? ` 🔥 ${streak}` : '';
  const author = { name: ui.clip(`${username}${streakBit}`, 250), url: profileUrl };
  if (ui.isHttpUrl(o.avatarUrl)) author.iconURL = o.avatarUrl;
  embed.setAuthor(author);

  // Keep a user's own status compact in the footer. Don't invent a fallback
  // status when they haven't set one.
  const custom = look?.profile?.tagline ? ui.clip(String(look.profile.tagline).replace(/\s+/g, ' ').trim(), 60) : null;
  const statusText = show.has('status') ? custom : null;
  const statusFooter = statusText ? `💬 “${statusText}”` : null;

  // Keep the footer short: status, identity labels and community counts.
  const badges = ownerId ? social.badgesFor(ownerId).map((b) => b.label) : [];
  const tagNames = require('./profileTags').namesOf(look);
  const footerParts = [];
  if (statusFooter) footerParts.push(statusFooter);
  const identity = [...badges, ...tagNames].join(' · ');
  if (identity) footerParts.push(identity);
  if (o.communityLine) footerParts.push(o.communityLine);
  const footerText = footerParts.join('  |  ');
  const setFooter = () => {
    if (footerText) embed.setFooter({ text: ui.clip(footerText, 2000) });
  };
  let components = [];
  let spoilerUrl = null;

  if (activity.__typename === 'ListActivity' && activity.media) {
    const m = activity.media;
    const si = seasonInfo || { rootId: m.id, rootTitle: m.title?.english || m.title?.romaji, rootSiteUrl: m.siteUrl };
    const mature = Boolean(m.isAdult);
    // 18+ covers: 'blur' (default) sends the cover as a Discord spoiler
    // (click to reveal) — embeds can't spoiler their own image, so it rides
    // along as an attachment instead of sitting inside the card.
    const spoilerCover = mature && cfg.mature === 'blur';
    const hideCover = mature && cfg.mature === 'hide';
    const caption = captionLine(activity);
    const heading = style === 'minimal' ? '##' : '#';
    const title = `${heading} [${ui.esc(ui.clip(si.rootTitle || 'Unknown title', 90))}](${si.rootSiteUrl || m.siteUrl})`;
    const parts = [`${caption}\n${title}`];

    // Right under the title: which season, then how far through it they are.
    const under = [];
    if (si.season && m.type !== 'MANGA') under.push(`-# Season ${si.season}`);
    const prog = show.has('progress') && style !== 'minimal' ? seasonProgress(activity) : null;
    if (prog) {
      const next = prog.next ? ` · ep ${prog.next.episode} <t:${prog.next.airingAt}:R>` : '';
      if (prog.total) under.push(`\`${ui.bar(prog.done, prog.total, 14)}\`  **${prog.done}** / ${prog.total} · ${Math.round(prog.pct)}%${next}`);
      else if (prog.done) under.push(`${prog.unit === 'chapter' ? 'Chapter' : 'Episode'} **${prog.done}** · still airing${next}`);
    }
    if (under.length) parts[0] += `\n${under.join('\n')}`;
    // When they watched it: full date and "x minutes ago", in each reader's own time zone.
    if (activity.createdAt) parts.push(`-# 🕒 <t:${activity.createdAt}:f> · <t:${activity.createdAt}:R>`);

    if (style !== 'minimal') {
      // rating · popularity · mature · tags (tags last)
      const info = [];
      if (show.has('rating') && typeof m.averageScore === 'number') info.push(`⭐ ${(m.averageScore / 10).toFixed(1)}/10`);
      if (show.has('popularity') && si.popularityRank) info.push(`❤️ #${si.popularityRank} Most Popular`);
      if (mature) info.push(spoilerCover ? '🔞 Mature · cover in spoiler' : hideCover ? '🔞 Mature · cover hidden' : '🔞 Mature');
      const tags = show.has('genres') ? pickTags(m.tags, m.genres, 3) : [];
      if (tags.length) info.push(`🏷️ ${tags.map((t) => `[${ui.esc(t)}](${searchUrl(t)})`).join(', ')}`);
      if (info.length) parts.push(info.join('  •  '));
      // Keep the synopsis visible in activity posts. Older posts
      // included it by default; don't let a stale per-user field setting hide it.
      const syn = ui.clip(stripDescription(m.description), style === 'compact' ? 100 : 160);
      if (syn) parts.push(ui.softEsc(syn));
    }
    embed.setDescription(ui.clip(parts.join('\n\n'), 4000));

    const cover = m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || null;
    if (show.has('cover') && !hideCover && !spoilerCover && ui.isHttpUrl(cover)) {
      if (style === 'full') embed.setImage(cover);
      else embed.setThumbnail(cover);
    }
    if (show.has('cover') && spoilerCover && ui.isHttpUrl(cover)) spoilerUrl = cover;
    setFooter();

    const row = postButtons(si.rootId, m.id, { likeCount: o.likeCount || 0 });
    if (o.preview) row.components.forEach((b) => b.setDisabled(true));
    components = [row];
  } else if (activity.__typename === 'TextActivity' || activity.__typename === 'MessageActivity') {
    embed
      .setTitle(activity.__typename === 'TextActivity' ? '💬 Posted a status update' : '💬 Posted a message')
      .setDescription(ui.clip(stripMarkup(activity.text || activity.message) || '*(image or media post)*', 700));
    setFooter();
    if (ui.isHttpUrl(activity.siteUrl)) embed.setURL(activity.siteUrl);
    embed.setColor(ui.ANILIST_BLUE);
  } else {
    embed.setTitle('📺 New Simkl activity').setURL(profileUrl).setColor(ui.ANILIST_BLUE);
    setFooter();
  }

  // Message text above the card — this is what shows in notifications:
  // a plain sentence about what happened, then the quiet ping.
  const rootTitle = seasonInfo?.rootTitle || activity.media?.title?.english || activity.media?.title?.romaji;
  const lines = [notificationLine(username, activity, rootTitle), mentionId ? `<@${mentionId}>` : null].filter(Boolean);
  const payload = { embeds: [embed], components, allowedMentions: mentionId ? { users: [mentionId] } : { parse: [] }, accent, spoilerUrl };
  if (lines.length) payload.content = lines.join('\n');
  if (mentionId) payload.flags = MessageFlags.SuppressNotifications; // quiet ping: no sound/push
  return payload;
}

// A short "caught up" post when someone had a pile of updates waiting
// (bot was down, Simkl was slow…): one embed instead of a flood.
function buildCatchUpPost({ username, avatarUrl, items, mentionId, color }) {
  const profileUrl = `https://simkl.com`;
  const author = { name: username, url: profileUrl };
  if (ui.isHttpUrl(avatarUrl)) author.iconURL = avatarUrl;
  const lines = items.slice(0, 12).map((it) => `${statusEmoji(it.status)} **${ui.esc(ui.clip(it.title, 60))}** — ${it.text}`);
  if (items.length > 12) lines.push(`-# +${items.length - 12} more`);
  const embed = new EmbedBuilder()
    .setColor(typeof color === 'number' ? color : ui.ANILIST_BLUE)
    .setAuthor(author)
    .setTitle(`📦 Caught up on ${items.length} update${items.length === 1 ? '' : 's'}`)
    .setDescription(ui.clip(lines.join('\n'), 4000))
    .setFooter({ text: 'Bundled so the channel isn’t flooded • Simkl' })
    .setTimestamp(new Date());
  const cover = items.find((it) => ui.isHttpUrl(it.cover))?.cover;
  if (cover) embed.setThumbnail(cover);
  const payload = { embeds: [embed], components: [], allowedMentions: mentionId ? { users: [mentionId] } : { parse: [] } };
  payload.content = [`${ui.esc(ui.clip(username || 'Someone', 40))} caught up on ${items.length} update${items.length === 1 ? '' : 's'}!`, mentionId ? `<@${mentionId}>` : null].filter(Boolean).join('\n');
  if (mentionId) payload.flags = MessageFlags.SuppressNotifications;
  return payload;
}

// Rewrites the Like button label on an already-sent post (V2 or classic).
function withLikeCount(componentsJson, likeCount) {
  const walk = (c) => {
    if (!c || typeof c !== 'object') return c;
    const out = Array.isArray(c) ? c.map(walk) : { ...c };
    if (!Array.isArray(c)) {
      if (out.custom_id && out.custom_id.startsWith('like_')) out.label = likeCount ? `Like · ${likeCount}` : 'Like';
      if (out.components) out.components = walk(out.components);
      if (out.accessory) out.accessory = walk(out.accessory);
    }
    return out;
  };
  return walk(componentsJson);
}

// First "<prefix>_<id>" button id found on a message (any layout).
function findButtonId(componentsJson, prefix) {
  let found = null;
  const walk = (c) => {
    if (found || !c || typeof c !== 'object') return;
    if (Array.isArray(c)) return c.forEach(walk);
    if (typeof c.custom_id === 'string' && c.custom_id.startsWith(`${prefix}_`)) found = parseInt(c.custom_id.split('_')[1], 10) || null;
    walk(c.components);
    walk(c.accessory);
  };
  walk(componentsJson);
  return found;
}

module.exports = { buildActivityPost, buildCatchUpPost, progressWords, postButtons, withLikeCount, findButtonId, seasonProgress, statusVerb, statusEmoji, fluentCaption, notificationLine, NEW_FIELDS };
