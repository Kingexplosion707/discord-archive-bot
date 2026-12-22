// What `/update` posts when no custom message is given. Edit this list
// whenever you ship something worth telling servers about.
const LATEST_UPDATE = {
  title: '✨ TV Tracker update — Profile tags and cleaner posts',
  items: [
    '**🏷️ Profile tags** — earn 70+ tags by watching (Movie Buff, Binge Watcher, 3AM Watcher…) and show up to 5 on your profile and under your posts (/settings → Profile tags)',
    '**📺 Watch posts** — a plain sentence on top (“Sep watched Dune!”, “just started watching”), the progress bar right under the title, and your status, tags and what TV Tracker users did with the title on one line underneath',
    '**🎨 Poster colour** — each post’s side colour now comes from the poster itself',
    '**⭐ Ratings** — the first time someone rates a title, a short line goes to the server’s feed channel',
    '**📅 Bot status** — counts down the days to the weekly recap',
    '**🔒 Permissions** — if I can’t post, the server owner gets one DM saying exactly what’s missing (at most weekly)',
    '**👋 New servers** — a short 3-step setup guide when I join',
  ],
  footer: 'Try /settings → Profile tags',
};

module.exports = { LATEST_UPDATE };
