const { ActivityType } = require('discord.js');
const engine = require('./statsEngine');
const social = require('./social');

/* ---------------------------------------------------------------------------
 * The bot's Discord status doubles as a countdown to the weekly recap, which
 * posts every Monday (see features/recaps.js). Days are counted in the
 * default time zone; on Monday it says the recap is here.
 * ------------------------------------------------------------------------- */

const REFRESH_MS = 30 * 60 * 1000;

function statusText(now = new Date(), tz = social.DEFAULT_TZ) {
  const dow = engine.weekday(engine.dayKey(now, tz)); // 0 = Sunday … 1 = Monday
  if (dow === 1) return '🎉 Weekly Recap is here!';
  const days = (8 - dow) % 7; // Tue → 6 … Sun → 1
  return `📅 Weekly Recap in ${days} ${days === 1 ? 'day' : 'days'}`;
}

function apply(client) {
  try {
    if (!client.isReady()) return;
    client.user.setPresence({
      status: 'online',
      activities: [{ type: ActivityType.Custom, name: 'Custom Status', state: statusText() }],
    });
  } catch (e) {
    console.warn('Could not update bot status:', e.message);
  }
}

function start(client) {
  apply(client);
  setInterval(() => apply(client), REFRESH_MS).unref?.();
}

module.exports = { start, statusText };
