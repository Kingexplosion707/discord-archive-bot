const { ChannelType } = require('discord.js');
const ui = require('./ui');

/* ---------------------------------------------------------------------------
 * The "thanks for adding me" tutorial: three short steps, nothing more.
 * Goes to the server's system channel when the bot can post there, otherwise
 * to the first channel it can see and write in.
 * ------------------------------------------------------------------------- */

function welcomePayload(client) {
  return ui.notice({
    label: '✦ TV Tracker',
    title: 'Hey! Let’s get you set up 👋',
    thumbnail: client.user.displayAvatarURL({ size: 256, extension: 'png' }),
    body: [
      'I post the movies and TV shows you watch on Simkl right here in Discord. It takes about a minute:',
      '',
      '**1 · Pick a channel**',
      'Go to the channel you want updates in and run `/setchannel` *(needs Manage Server)*.',
      '',
      '**2 · Add your Simkl**',
      'Run `/signin` and enter the short code on simkl.com. You’re tracked here automatically, and `/track user:@someone` adds anyone else who signed in.',
      '',
      '**3 · Make it yours**',
      '`/settings` to style your profile and posts, then `/profile` to see it.',
    ].join('\n'),
    footer: 'Stuck? `/help` lists everything.',
  });
}

// `canPost(channel)` → true when the bot has every permission it needs there.
function pickChannel(guild, canPost) {
  const sys = guild.systemChannel;
  if (sys && canPost(sys)) return sys;
  const me = guild.members.me;
  return (
    guild.channels.cache
      .filter((c) => c.type === ChannelType.GuildText && (!me || c.permissionsFor(me)?.has('ViewChannel')) && canPost(c))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .first() || null
  );
}

module.exports = { welcomePayload, pickChannel };
