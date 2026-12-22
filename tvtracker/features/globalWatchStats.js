// Global All-Time Watches cursor and aggregation helpers.
function seed(core) {
  core.watchStats ||= {};
  core.watchStatLastActivityId ||= {};
  for (const eventKey of Object.keys(core.watchStatEvents || {})) {
    const split = eventKey.lastIndexOf(':');
    if (split < 1) continue;
    const accountId = eventKey.slice(0, split);
    const activityId = Number(eventKey.slice(split + 1));
    if (Number.isFinite(activityId)) {
      core.watchStatLastActivityId[accountId] = Math.max(Number(core.watchStatLastActivityId[accountId]) || 0, activityId);
    }
  }
  delete core.watchStatEvents;
  for (const guild of Object.values(core.guilds || {})) {
    for (const user of guild.users || []) {
      const id = String(user.id);
      if (!Object.hasOwn(core.watchStatLastActivityId, id) && Number(user.lastActivityId) > 0) {
        core.watchStatLastActivityId[id] = Number(user.lastActivityId);
      }
    }
  }
  return core.watchStatLastActivityId;
}

// First sight of an account sets a baseline. Later calls return only unseen
// real activity IDs, in chronological order.
function pending(core, accountId, activities) {
  const cursors = core.watchStatLastActivityId || (core.watchStatLastActivityId = {});
  const id = String(accountId);
  const sorted = [...(activities || [])].filter((a) => Number.isFinite(Number(a.id))).sort((a, b) => a.id - b.id);
  const cursor = Number(cursors[id]);
  if (!Number.isFinite(cursor)) {
    cursors[id] = Math.max(0, ...sorted.map((a) => Number(a.id)));
    return { baseline: true, events: [] };
  }
  return { baseline: false, events: sorted.filter((a) => a.id > cursor) };
}

function advance(core, accountId, activityId) {
  const cursors = core.watchStatLastActivityId || (core.watchStatLastActivityId = {});
  const id = String(accountId);
  cursors[id] = Math.max(Number(cursors[id]) || 0, Number(activityId) || 0);
}

function add(core, mediaId, { title, siteUrl, cover }) {
  core.watchStats ||= {};
  const key = String(mediaId);
  const entry = core.watchStats[key] || { title, siteUrl, count: 0 };
  entry.count = Math.max(0, Number(entry.count) || 0) + 1;
  entry.title = title || entry.title;
  entry.siteUrl = siteUrl || entry.siteUrl;
  entry.cover = cover || entry.cover || null;
  core.watchStats[key] = entry;
  return entry;
}

module.exports = { seed, pending, advance, add };
