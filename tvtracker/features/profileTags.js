const { ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder } = require('discord.js');
const ui = require('./ui');
const social = require('./social');
const engine = require('./statsEngine');
const { ctx } = require('./ctx');
const { getProfileSnapshot, getTasteProfile } = require('./media');

/* ---------------------------------------------------------------------------
 * Profile tags — little labels people earn and show on their profile and
 * under their activity posts. Pick up to MAX_TAGS.
 *
 *  • Every tag has a rule (a number to reach), so each one is EARNED by
 *    watching, reviewing, rating, customising… Earned tags stay earned.
 *  • Rules read data we already have: Simkl (the person's library: genres,
 *    TV networks, release years), TV Tracker's own stats, and what the
 *    person has done in the bot (reviews, ratings, likes, favourites…).
 *  • Picked tags live in  profile.tags  (a list of keys, so they ride along
 *    with the rest of the profile draft + Save).
 *  • Earned tags live in  user.earnedTags  { key: ISO date | 'grant' }.
 *
 * Adding tags later: append to CATALOG (rule-based) or SPECIAL (exclusive /
 * achievement tags granted by hand with grant()). Nothing else changes.
 * ------------------------------------------------------------------------- */

const MAX_TAGS = 5;

const CATEGORIES = {
  taste: { label: 'Movie & TV Taste', emoji: '🎭' },
  habits: { label: 'Watching Habits', emoji: '⏱️' },
  personality: { label: 'Personality & Fandom', emoji: '💫' },
  community: { label: 'Community & References', emoji: '📣' },
  identity: { label: 'Viewer Identity', emoji: '🪪' },
  special: { label: 'Exclusive', emoji: '✨' },
};

const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const CATALOG = [];
const BY_KEY = new Map();

// T(category, name, "how to earn it", (c) => progress number, goal)
function T(cat, name, how, metric, goal = 1) {
  const tag = { key: slug(name), name, cat, how, metric, goal };
  CATALOG.push(tag);
  BY_KEY.set(tag.key, tag);
}

/* ---------------------------- 1. Movie & TV Taste ---------------------------- */
// Counts are "movies and shows you've watched (or started) on Simkl with that genre".
T('taste', 'Action Junkie', 'Watch 15 action movies or shows', (c) => c.g('action'), 15);
T('taste', 'Comedy Enjoyer', 'Watch 15 comedies', (c) => c.g('comedy'), 15);
T('taste', 'Drama Lover', 'Watch 20 dramas', (c) => c.g('drama'), 20);
T('taste', 'Horror Enthusiast', 'Watch 8 horror movies or shows', (c) => c.g('horror'), 8);
T('taste', 'Sci-Fi Fan', 'Watch 10 science fiction movies or shows', (c) => c.g('science fiction', 'sci-fi', 'sci-fi & fantasy'), 10);
T('taste', 'Fantasy Dreamer', 'Watch 8 fantasy movies or shows', (c) => c.g('fantasy'), 8);
T('taste', 'Romance Enthusiast', 'Watch 10 romance movies or shows', (c) => c.g('romance'), 10);
T('taste', 'Mystery Lover', 'Watch 8 mystery movies or shows', (c) => c.g('mystery'), 8);
T('taste', 'Thriller Seeker', 'Watch 10 thrillers', (c) => c.g('thriller', 'suspense'), 10);
T('taste', 'True Crime Buff', 'Watch 10 crime movies or shows', (c) => c.g('crime'), 10);
T('taste', 'Documentary Nerd', 'Watch 5 documentaries', (c) => c.g('documentary'), 5);
T('taste', 'Animation Fan', 'Watch 8 animated movies or shows', (c) => c.g('animation'), 8);
T('taste', 'Family Movie Night', 'Watch 8 family movies or shows', (c) => c.g('family', 'children', 'kids'), 8);
T('taste', 'Reality TV Addict', 'Watch 4 reality shows', (c) => c.g('reality'), 4);
T('taste', 'War Story Buff', 'Watch 4 war movies or shows', (c) => c.g('war', 'war & politics'), 4);
T('taste', 'Western Rider', 'Watch 3 westerns', (c) => c.g('western'), 3);
T('taste', 'History Buff', 'Watch 5 history movies or shows', (c) => c.g('history'), 5);
T('taste', 'Music Lover', 'Watch 4 music movies, musicals or concerts', (c) => c.g('music', 'musical'), 4);

/* ---------------------------- 2. Watching Habits ---------------------------- */
T('habits', 'Binge Watcher', 'Watch 10 episodes or movies in one day (tracked by TV Tracker)', (c) => c.maxDayEps, 10);
T('habits', 'Currently Watching', 'Have 3 shows in your Watching list', (c) => c.watching, 3);
T('habits', 'Movie Buff', 'Watch 50 movies', (c) => c.movies, 50);
T('habits', 'Series Hopper', 'Watch 25 different shows', (c) => c.shows, 25);
T('habits', 'Screen Veteran', 'Watch 3,000 episodes and movies', (c) => c.eps, 3000);
T('habits', 'Fresh Viewer', 'Sign in with Simkl while under 300 episodes and movies', (c) => (c.hasSimkl && c.eps < 300 ? 1 : 0));
T('habits', 'Weekend Watcher', 'Do 60%+ of your tracked watching on weekends (20+ episodes or movies)', (c) => (c.trackedEps >= 20 && c.weekendEps / c.trackedEps >= 0.6 ? 1 : 0));
T('habits', 'One-a-Day', 'Reach a 7-day watching streak', (c) => c.longestStreak, 7);
T('habits', 'Completionist', 'Complete 50 movies or shows', (c) => c.completed, 50);
T('habits', 'Rewatch Addict', 'Rewatch 12 episodes or movies (tracked by TV Tracker)', (c) => c.rewatchEps, 12);
T('habits', 'Dropped Show Collector', 'Drop 10 shows', (c) => c.dropped, 10);
T('habits', '3AM Watcher', 'Watch 5 episodes or movies between midnight and 5am', (c) => c.nightEps, 5);
T('habits', 'Trailer Skipper', 'Watch 25 tracked episodes or movies without picking a favorite trailer', (c) => (c.trackedEps >= 25 && c.openings === 0 ? 1 : 0));
T('habits', 'Trailer Watcher', 'Pick a favorite trailer on your profile', (c) => c.openings, 1);
T('habits', 'Subtitles On', 'Save your profile settings once', (c) => c.setup);
T('habits', 'Popcorn Ready', 'Save your profile settings once', (c) => c.setup);

/* -------------------------- 3. Personality & Fandom -------------------------- */
T('personality', 'Certified Couch Potato', 'Watch 1,500 episodes and movies', (c) => c.eps, 1500);
T('personality', 'Touch Grass', 'Watch 20 episodes or movies in one day (tracked)', (c) => c.maxDayEps, 20);
T('personality', 'Film Historian', 'Watch titles from 5 different decades', (c) => c.decades, 5);
T('personality', 'Lore Enthusiast', 'Write a review over 500 characters', (c) => c.longReviews, 1);
T('personality', 'Meme Enjoyer', 'Like 10 activity posts', (c) => c.likesGiven, 10);
T('personality', 'Nostalgia Merchant', 'Watch 10 movies or shows from before 2000', (c) => c.before2000, 10);
T('personality', 'Hopeless Romantic', 'Watch 25 romance movies or shows', (c) => c.g('romance'), 25);
T('personality', 'Professional Crybaby', 'Watch 30 dramas', (c) => c.g('drama'), 30);
T('personality', 'Scream Queen', 'Watch 20 horror movies or shows', (c) => c.g('horror'), 20);
T('personality', 'Plot Twist Survivor', 'Write a review marked as containing spoilers', (c) => c.spoilerReviews, 1);
T('personality', 'Armchair Detective', 'Watch 20 mystery or crime titles', (c) => c.g('mystery') + c.g('crime'), 20);
T('personality', 'Genre Hopper', 'Watch titles from 12 different genres', (c) => c.genreCount, 12);

/* ------------------------ 4. Community & References ------------------------ */
T('community', 'Peak Fiction Enjoyer', 'Give three 9/10 or higher ratings', (c) => c.nineUps, 3);
T('community', 'Long Runner', 'Reach episode 100 of a single show', (c) => c.longRun, 100);
T('community', 'Network Surfer', 'Watch shows from 10 different TV networks', (c) => c.networkCount, 10);
T('community', 'HBO Regular', 'Watch 3 HBO shows', (c) => c.network('hbo', 'hbo max', 'max'), 3);
T('community', 'Netflix and Chill', 'Watch 5 Netflix shows', (c) => c.network('netflix'), 5);
T('community', 'Apple TV+ Insider', 'Watch 2 Apple TV+ shows', (c) => c.network('apple tv+', 'apple tv'), 2);
T('community', 'Breaking Bad Graduate', 'Watch Breaking Bad', (c) => (c.hasTitle('breaking bad') ? 1 : 0));
T('community', 'Winter Is Coming', 'Watch Game of Thrones', (c) => (c.hasTitle('game of thrones') ? 1 : 0));
T('community', 'Upside Down Explorer', 'Watch Stranger Things', (c) => (c.hasTitle('stranger things') ? 1 : 0));
T('community', 'Office Regular', 'Watch The Office', (c) => (c.hasTitle('the office') ? 1 : 0));
T('community', 'Literally Me', 'Feature a title on your profile', (c) => c.featured);
T('community', 'Main Character Energy', 'Get 10 likes on your activity posts', (c) => c.likesReceived, 10);
T('community', 'Side Character Energy', 'Get your first like on an activity post', (c) => c.likesReceived, 1);

/* ----------------------------- 5. Viewer Identity ----------------------------- */
T('identity', 'Screen Addict', 'Reach a 30-day watching streak', (c) => c.longestStreak, 30);
T('identity', 'Cinephile', 'Watch 200 movies', (c) => c.movies, 200);
T('identity', 'Serial Watcher', 'Watch 1,000 episodes and movies', (c) => c.eps, 1000);
T('identity', 'Signed In', 'Sign in with Simkl', (c) => (c.hasSimkl ? 1 : 0));
T('identity', 'Casual Viewer', 'Watch an episode or movie with TV Tracker watching', (c) => c.trackedEps, 1);
T('identity', 'Hardcore Fan', 'Watch 1,000 hours of movies and TV', (c) => c.hours, 1000);
T('identity', 'Juggler', 'Have 5 shows in your Watching list', (c) => c.watching, 5);
T('identity', 'Classic Film Fan', 'Watch 5 movies or shows from before 1980', (c) => c.before1980, 5);
T('identity', 'Hidden Gem Hunter', 'Recommend 3 titles on your profile', (c) => c.recs, 3);
T('identity', 'Cult Classic Enjoyer', 'Watch 5 movies or shows from before 1990', (c) => c.before1990, 5);
T('identity', 'Critic', 'Write 3 reviews', (c) => c.reviews, 3);
T('identity', 'Trailer Collector', 'Pick 4 favorite trailers', (c) => c.songs, 4);

/* --------------------------- Exclusive (handed out) --------------------------- */
// Achievement / event / supporter tags. Not rule-based: give one with
//   grant(soc, discordId, 'founding-member')
// and it shows up in the "Exclusive" category for that person only.
const SPECIAL = [
  // { key: 'founding-member', name: 'Founding Member', how: 'Was here for the first week' },
];
for (const t of SPECIAL) {
  const tag = { key: t.key, name: t.name, cat: 'special', how: t.how, metric: () => 0, goal: 1, special: true };
  CATALOG.push(tag);
  BY_KEY.set(tag.key, tag);
}

function grant(soc, userId, key) {
  if (!BY_KEY.get(key)?.special) return false;
  const u = social.getUser(soc, userId);
  u.earnedTags[key] = 'grant';
  return true;
}

/* ------------------------------- evaluation ------------------------------- */

const MAX_CACHE = 500;
const evalCache = new Map(); // userId -> { at, result }
const EVAL_TTL = 2 * 60 * 1000;

// Everything the rules can look at, gathered once per evaluation.
async function gather(userId, core, soc, st) {
  const u = social.peekUser(soc, userId);
  const al = social.anilistFor(core, userId);
  const su = al ? st.users?.[String(al.id)] : null;
  const tz = u.prefs?.timezone || social.DEFAULT_TZ;

  const [snap, taste] = al ? await Promise.all([getProfileSnapshot(al.id).catch(() => null), getTasteProfile(al.id).catch(() => null)]) : [null, null];
  const L = snap?.lifetime || {};

  // TV Tracker's own recorded history
  let trackedEps = 0;
  let weekendEps = 0;
  for (const m of Object.values(su?.months || {})) {
    trackedEps += m.e || 0;
    if (Array.isArray(m.w)) weekendEps += (m.w[0] || 0) + (m.w[6] || 0);
  }
  let maxDayEps = 0;
  for (const d of Object.values(su?.days || {})) maxDayEps = Math.max(maxDayEps, d?.[0] || 0);
  const longestStreak = su ? engine.streakOf(su, tz).longest : 0;
  const longRun = Math.max(0, ...Object.values(su?.media || {}).map((m) => m?.p || 0));

  // Things done inside the bot
  const reviews = social.reviewsBy(soc, userId);
  let likesGiven = 0;
  let likesReceived = 0;
  for (const g of Object.values(core.guilds || {})) {
    for (const post of Object.values(g.recentPosts || {})) {
      const likes = post?.likes || [];
      if (likes.includes(userId)) likesGiven++;
      if (post?.addedBy === userId) likesReceived += likes.filter((id) => id !== userId).length;
    }
  }
  let nineUps = 0;
  const rated = new Set();
  for (const r of Object.values(soc.reviews || {})) if (r.authorId === userId && r.rating) rated.add(Number(r.mediaId)) && r.rating >= 9 && nineUps++;
  for (const [id, r] of Object.entries(soc.ratings?.[userId] || {})) if (!rated.has(Number(id)) && r.s >= 9) nineUps++;

  // Titles they've favourited or watched (for "Breaking Bad Graduate" and friends)
  const titles = [...(taste?.favTitles || []), ...(taste?.titles || []), ...u.favorites.map((f) => f.title)];
  for (const [id, m] of Object.entries(su?.media || {})) if (m?.p && st.media?.[id]?.t) titles.push(st.media[id].t);
  for (const e of snap?.current || []) titles.push(`${e.media?.title?.english || ''} ${e.media?.title?.romaji || ''}`);
  const haystack = titles.join(' | ').toLowerCase();

  // c.g('science fiction', 'sci-fi') adds up every name given.
  const lookup = (map) => (...names) => names.reduce((n, name) => n + (map?.get(String(name).toLowerCase()) || 0), 0);
  return {
    hasSimkl: Boolean(al),
    eps: Math.max(L.episodes || 0, trackedEps),
    hours: Math.max((L.minutes || 0) / 60, (su ? Object.values(su.months || {}).reduce((n, m) => n + (m.m || 0), 0) : 0) / 60),
    completed: L.completed || 0,
    dropped: L.dropped || 0,
    watching: L.watching || 0,
    trackedEps,
    weekendEps,
    maxDayEps,
    longestStreak,
    longRun,
    nightEps: su?.night || 0,
    rewatchEps: su?.rewatch || 0,
    g: lookup(taste?.genres),
    genreCount: taste?.genres?.size || 0,
    network: lookup(taste?.networks),
    networkCount: taste?.networkCount || 0,
    decades: taste?.decades || 0,
    before1980: taste?.before1980 || 0,
    before1990: taste?.before1990 || 0,
    before2000: taste?.before2000 || 0,
    movies: taste?.movies || 0,
    shows: taste?.shows || 0,
    hasTitle: (needle) => haystack.includes(needle),
    reviews: reviews.length,
    spoilerReviews: reviews.filter((r) => r.spoiler).length,
    longReviews: reviews.filter((r) => (r.content || '').length > 500).length,
    nineUps,
    recs: u.recommendations.length,
    likesGiven,
    likesReceived,
    setup: social.isCustomized(u) ? 1 : 0,
    featured: u.profile.featured ? 1 : 0,
    openings: social.songsOf(u.profile, 'OP').length,
    songs: social.songsOf(u.profile, 'OP').length + social.songsOf(u.profile, 'ED').length,
    _live: Boolean(taste && snap), // false = Simkl didn't answer; Simkl-based tags may look locked
  };
}

/**
 * Works out progress for every tag, records newly earned ones (they stay
 * earned), and returns { progress: Map(key → {have, goal, done}), earned:
 * Set(key), fresh: [tags earned just now], live }.
 */
async function evaluate(userId, { force = false } = {}) {
  const hit = evalCache.get(userId);
  if (!force && hit && Date.now() - hit.at < EVAL_TTL) return hit.result;

  const [core, soc, st] = await Promise.all([ctx.loadData(), ctx.loadSocial(), ctx.loadStats()]);
  const c = await gather(userId, core, soc, st);
  const u = social.getUser(soc, userId);
  const progress = new Map();
  const fresh = [];
  for (const tag of CATALOG) {
    if (tag.special) {
      progress.set(tag.key, { have: u.earnedTags[tag.key] ? 1 : 0, goal: 1, done: Boolean(u.earnedTags[tag.key]) });
      continue;
    }
    let have = 0;
    try {
      have = Number(tag.metric(c)) || 0;
    } catch {
      have = 0;
    }
    const done = have >= tag.goal;
    progress.set(tag.key, { have: Math.min(have, tag.goal), goal: tag.goal, done });
    if (done && !u.earnedTags[tag.key]) {
      u.earnedTags[tag.key] = new Date().toISOString();
      fresh.push(tag);
    }
  }
  if (fresh.length) await ctx.saveSocial();

  const earned = new Set(Object.keys(u.earnedTags).filter((k) => BY_KEY.has(k)));
  const result = { progress, earned, fresh, live: c._live };
  evalCache.set(userId, { at: Date.now(), result });
  if (evalCache.size > MAX_CACHE) evalCache.delete(evalCache.keys().next().value);
  return result;
}

/* -------------------------------- selection -------------------------------- */

// Saved picks for a user object, in order, valid keys only.
function selectedOf(look) {
  const list = Array.isArray(look?.profile?.tags) ? look.profile.tags : [];
  return [...new Set(list)].filter((k) => BY_KEY.has(k)).slice(0, MAX_TAGS);
}

function namesOf(look) {
  return selectedOf(look).map((k) => BY_KEY.get(k).name);
}

// ` 🎭 Horror Enthusiast `  ` ⏱️ Binge Watcher `  — chips for profiles
function pills(look) {
  return selectedOf(look)
    .map((k) => {
      const t = BY_KEY.get(k);
      return `\`${CATEGORIES[t.cat].emoji} ${t.name}\``;
    })
    .join(' ');
}

// Drops picks that aren't earned (called when settings are saved).
function sanitize(userObj) {
  const earned = userObj.earnedTags || {};
  userObj.profile.tags = selectedOf(userObj).filter((k) => earned[k]);
}

/* ---------------------------------- search ---------------------------------- */

function search(query, { cats } = {}) {
  const words = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return [];
  return CATALOG.map((t) => {
    const name = t.name.toLowerCase();
    const hay = `${name} ${CATEGORIES[t.cat].label.toLowerCase()} ${t.how.toLowerCase()}`;
    if (!words.every((w) => hay.includes(w))) return null;
    const score = words.reduce((n, w) => n + (name.startsWith(w) ? 3 : name.includes(w) ? 2 : 1), 0);
    return { t, score };
  })
    .filter(Boolean)
    .filter((x) => !cats || cats.includes(x.t.cat))
    .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
    .map((x) => x.t);
}

/* ------------------------------- settings panel ------------------------------- */

// Which categories this person sees ("Exclusive" only when they own one).
function visibleCats(earned) {
  return Object.keys(CATEGORIES).filter((k) => k !== 'special' || [...earned].some((key) => BY_KEY.get(key)?.special));
}

function optionFor(tag, ev, picked) {
  const p = ev.progress.get(tag.key) || { have: 0, goal: tag.goal, done: false };
  const earned = ev.earned.has(tag.key);
  const prog = !earned && p.goal > 1 ? ` · ${p.have.toLocaleString('en-US')}/${p.goal.toLocaleString('en-US')}` : '';
  return {
    label: tag.name,
    value: tag.key,
    emoji: earned ? '✅' : '🔒',
    description: `${tag.how}${prog}`,
    default: picked.has(tag.key),
  };
}

// The blocks shown in /settings → Profile tags. `d` is the settings draft.
async function panelBlocks(userId, d) {
  const ev = await evaluate(userId, { force: Boolean(d.tagRefresh) });
  d.tagRefresh = false;
  if (ev.fresh.length && !ev.announced) {
    d.tagNew = ev.fresh;
    ev.announced = true;
  }
  const picked = selectedOf({ profile: d.data.profile });
  const pickedSet = new Set(picked);
  const cats = visibleCats(ev.earned);
  const view = d.tagView && (d.tagView.mode === 'search' || cats.includes(d.tagView.cat)) ? d.tagView : { mode: 'cat', cat: cats[0] };

  const blocks = [];
  const chips = pills({ profile: { tags: picked } });
  blocks.push(ui.text(`### 🏷️ Profile tags  ·  ${picked.length}/${MAX_TAGS}\n${chips || '-# Nothing picked yet — choose up to 5 from what you’ve earned'}`));
  const total = CATALOG.filter((t) => !t.special).length;
  const have = [...ev.earned].filter((k) => !BY_KEY.get(k)?.special).length;
  blocks.push(ui.text(`-# 🔓 ${have} of ${total} unlocked · they show on your profile and under your activity posts`));
  if (d.tagNew?.length) blocks.push(ui.text(`🎉 **New tag${d.tagNew.length === 1 ? '' : 's'} unlocked:** ${d.tagNew.map((t) => `\`${CATEGORIES[t.cat].emoji} ${t.name}\``).join(' ')}`));
  if (!ev.live) blocks.push(ui.text('-# ⚠️ Simkl didn’t answer just now, so tags based on your Simkl library may look locked. Try again in a minute.'));

  blocks.push(
    ui.select(
      's:tagcat',
      'Browse a category…',
      cats.map((k) => {
        const inCat = CATALOG.filter((t) => t.cat === k);
        const got = inCat.filter((t) => ev.earned.has(t.key)).length;
        return { label: CATEGORIES[k].label, value: k, emoji: CATEGORIES[k].emoji, description: `${got}/${inCat.length} unlocked`, default: view.mode === 'cat' && view.cat === k };
      })
    )
  );

  let list;
  let label;
  if (view.mode === 'search') {
    list = search(view.q).slice(0, 25);
    label = `Results for “${ui.esc(ui.clip(view.q, 40))}”`;
  } else {
    list = CATALOG.filter((t) => t.cat === view.cat);
    label = `${CATEGORIES[view.cat].emoji} ${CATEGORIES[view.cat].label}`;
  }
  if (list.length) {
    blocks.push(ui.text(ui.label(label)));
    blocks.push(
      ui.select(
        's:tagpick',
        '✅ pick it · 🔒 still locked (tap to see how)',
        list.map((t) => optionFor(t, ev, pickedSet)),
        { min: 0, max: list.length }
      )
    );
  } else {
    blocks.push(ui.text(`-# No tags match “${ui.esc(ui.clip(view.q || '', 40))}”. Try a genre, a network or a word like “streak”.`));
  }
  blocks.push(
    ui.actionRow(
      ui.button('s:tagsearch', 'Search tags', { emoji: '🔎' }),
      ui.button('s:tagclear', 'Clear my tags', { emoji: '🧹', disabled: !picked.length })
    )
  );
  d.tagNew = null; // the celebration shows once
  return blocks;
}

function searchModal() {
  const q = new TextInputBuilder().setCustomId('q').setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(true).setPlaceholder('e.g. horror, netflix, streak, review');
  return new ModalBuilder()
    .setCustomId('s:m:tagsearch')
    .setTitle('Search profile tags')
    .addLabelComponents(new LabelBuilder().setLabel('What are you looking for?').setTextInputComponent(q));
}

/**
 * Handles the tag controls inside /settings. `key` is the second part of the
 * custom id (tagcat · tagpick · tagsearch · tagclear). Returns:
 *   { modal }  to show a modal,  or  { note } (maybe empty) to re-render.
 * Picks go into the settings draft; they apply on Save like everything else.
 */
async function handleComponent(userId, d, key, values = []) {
  const p = d.data.profile;
  d.tagNew = null;
  if (key === 'tagcat') {
    d.tagView = { mode: 'cat', cat: values[0] };
    d.tagRefresh = true; // opening a category re-checks what you've earned
    return { note: null };
  }
  if (key === 'tagsearch') return { modal: searchModal() };
  if (key === 'tagclear') {
    p.tags = [];
    d.dirty = true;
    return { note: '🧹 Tags cleared' };
  }
  if (key === 'tagpick') {
    const ev = await evaluate(userId);
    const view = d.tagView || { mode: 'cat', cat: 'taste' };
    const shown = view.mode === 'search' ? search(view.q).slice(0, 25) : CATALOG.filter((t) => t.cat === view.cat);
    const shownKeys = new Set(shown.map((t) => t.key));
    const chosen = values.filter((k) => shownKeys.has(k) && BY_KEY.has(k));
    const locked = chosen.filter((k) => !ev.earned.has(k));
    const picks = chosen.filter((k) => ev.earned.has(k));
    // keep what was picked from other categories; this list replaces the rest
    const keep = selectedOf({ profile: p }).filter((k) => !shownKeys.has(k));
    const next = [...keep, ...picks];
    if (next.length > MAX_TAGS) return { note: `⚠️ You can show up to ${MAX_TAGS} tags — untick one first.` };
    p.tags = next;
    d.dirty = true;
    if (locked.length) {
      const t = BY_KEY.get(locked[0]);
      const pr = ev.progress.get(t.key);
      return { note: `🔒 **${t.name}** is still locked — ${t.how.charAt(0).toLowerCase()}${t.how.slice(1)}${pr?.goal > 1 ? ` (${pr.have}/${pr.goal})` : ''}` };
    }
    return { note: null };
  }
  return { note: null };
}

function handleSearchModal(d, query) {
  const q = String(query || '').trim();
  d.cat = 'tags';
  d.tagView = q ? { mode: 'search', q } : { mode: 'cat', cat: 'taste' };
  return null;
}

module.exports = {
  MAX_TAGS,
  CATEGORIES,
  CATALOG,
  SPECIAL,
  evaluate,
  selectedOf,
  namesOf,
  pills,
  sanitize,
  search,
  grant,
  panelBlocks,
  handleComponent,
  handleSearchModal,
};
