const social = require('./social');
const engine = require('./statsEngine');

/* ---------------------------------------------------------------------------
 * "What TV Tracker users did with this title", for the line under a post's
 * cover:  👥 2 watching · 7 watched · ✍️ 1 review · ❤️ 5 likes · ⭐ 8.4 (3)
 *
 *  • watching / watched — people with recorded episodes of any season of the
 *    franchise; "watching" = they watched it in the last 3 weeks.
 *  • reviews / likes    — written reviews + their likes, plus likes on posts.
 *  • rating             — average of every TV Tracker rating (reviews count).
 * Only counts are shown, never names. People with a private profile or
 * hidden stats are left out. Numbers are as of the moment of posting.
 * ------------------------------------------------------------------------- */

const ACTIVE_DAYS = 21;

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * @param ids   every media id of the title (all seasons)
 * @param rootId franchise root id (posts are keyed by it)
 * @returns string ('' when nobody has done anything with it yet)
 */
function lineFor({ core, soc, st, ids, rootId }) {
  const idSet = new Set([...ids].map(Number).filter(Boolean));
  if (!idSet.size) return '';

  // who's visible in counts
  const hidden = (anilistId) => {
    const owner = social.discordFor(core, Number(anilistId));
    const u = owner ? soc.users?.[owner] : null;
    return Boolean(u && (u.privacy?.profile === 'private' || u.privacy?.hide?.includes('stats')));
  };

  const cutoff = engine.addDays(new Date().toISOString().slice(0, 10), -ACTIVE_DAYS);
  let watching = 0;
  let watched = 0;
  for (const [anilistId, su] of Object.entries(st.users || {})) {
    let seen = false;
    for (const id of idSet) if (su.media?.[id]?.p) seen = true;
    if (!seen || hidden(anilistId)) continue;
    const active = Object.entries(su.days || {}).some(([day, d]) => day >= cutoff && [...idSet].some((id) => d?.[3]?.[id] > 0));
    if (active) watching++;
    else watched++;
  }

  // Keep likes from review reactions in the compact community count.
  let likes = 0;
  for (const r of Object.values(soc.reviews || {})) {
    if (idSet.has(Number(r.mediaId))) likes += r.likes?.length || 0;
  }
  for (const g of Object.values(core.guilds || {})) {
    for (const post of Object.values(g.recentPosts || {})) {
      if (post?.rootId === rootId || idSet.has(Number(post?.mediaId))) likes += post.likes?.length || 0;
    }
  }

  const parts = [];
  if (watching) parts.push(`👥 ${watching} watching`);
  if (watched) parts.push(`${watched} watched`);
  if (likes) parts.push(`❤️ ${plural(likes, 'like')}`);
  return parts.length ? parts.join(' · ') : '';
}

module.exports = { lineFor };
