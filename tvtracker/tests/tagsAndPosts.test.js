// AniTracker a229c4a (profile tags, notification lines, community footer,
// welcome tutorial, background polling) as adapted for TV Tracker.
const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../catalog');
const simkl = require('../simkl');
const media = require('../features/media');
const profileTags = require('../features/profileTags');
const activityPost = require('../features/activityPost');
const welcome = require('../features/welcome');
const presence = require('../features/presence');

const VISIBLE_BANNED = /anilist|anime|anitracker|manga|studio|waifu|husbando|isekai|opening/i;

test('taste counts come from the Simkl library, plan-to-watch left out', () => {
  const items = [
    { kind: 'movie', title: 'Alien', year: 1979, genres: ['Horror', 'Science Fiction'], listStatus: 'completed', watchedAt: '2026-01-01T00:00:00Z' },
    { kind: 'movie', title: 'Dune', year: 2021, genres: ['Science Fiction'], listStatus: 'plantowatch', watchedAt: null },
    { kind: 'show', title: 'Breaking Bad', year: 2008, genres: ['Drama', 'Crime'], network: 'AMC', listStatus: 'completed', watchedEpisodes: 62 },
    { kind: 'show', title: 'Severance', year: 2022, genres: ['Drama', 'Science Fiction'], network: 'Apple TV+', listStatus: 'watching', watchedEpisodes: 3 },
    { kind: 'show', title: 'Not Started', year: 2020, genres: ['Comedy'], network: 'NBC', listStatus: 'watching', watchedEpisodes: 0 },
  ];
  const t = catalog.tasteOf(items);
  assert.equal(t.movies, 1);
  assert.equal(t.shows, 2);
  assert.equal(t.genres.get('science fiction'), 2);
  assert.equal(t.genres.get('drama'), 2);
  assert.equal(t.genres.has('comedy'), false);
  assert.equal(t.networkCount, 2);
  assert.equal(t.networks.get('apple tv+'), 1);
  assert.equal(t.decades, 3); // 1970s, 2000s, 2020s
  assert.equal(t.before1980, 1);
  assert.equal(t.before2000, 1);
  assert.deepEqual(t.titles.sort(), ['Alien', 'Breaking Bad', 'Severance']);
  assert.equal(typeof media.getTasteProfile, 'function');
});

test('profile tags are movie and TV tags, each one fits a Discord select option', () => {
  const keys = new Set();
  for (const tag of profileTags.CATALOG) {
    assert.ok(!keys.has(tag.key), `duplicate tag ${tag.key}`);
    keys.add(tag.key);
    assert.ok(tag.name.length <= 100);
    // the description also carries " · 1,000/1,000" progress
    assert.ok(`${tag.how} · 1,000/1,000`.length <= 100, tag.name);
    assert.doesNotMatch(`${tag.name} ${tag.how}`, VISIBLE_BANNED, tag.name);
  }
  for (const [cat, info] of Object.entries(profileTags.CATEGORIES)) {
    assert.doesNotMatch(info.label, VISIBLE_BANNED);
    assert.ok(profileTags.CATALOG.filter((t) => t.cat === cat).length <= 25, `${cat} has too many tags for one select`);
  }
  assert.ok(profileTags.CATALOG.length >= 60);
});

test('tag rules read the gathered numbers (genres add up across names)', () => {
  const lookup = (map) => (...names) => names.reduce((n, name) => n + (map.get(name) || 0), 0);
  const c = { g: lookup(new Map([['science fiction', 6], ['sci-fi', 4]])), movies: 50, hasTitle: (x) => x === 'breaking bad' };
  const byName = (n) => profileTags.CATALOG.find((t) => t.name === n);
  assert.ok(byName('Sci-Fi Fan').metric(c) >= byName('Sci-Fi Fan').goal);
  assert.ok(byName('Movie Buff').metric(c) >= byName('Movie Buff').goal);
  assert.equal(byName('Breaking Bad Graduate').metric(c), 1);
  assert.equal(byName('Winter Is Coming').metric(c), 0);
});

test('picked tags: only valid keys, at most 5, unearned ones dropped on save', () => {
  const user = { profile: { tags: ['movie-buff', 'nope', 'binge-watcher', 'movie-buff', 'critic', 'cinephile', 'one-a-day', 'touch-grass'] }, earnedTags: { 'movie-buff': 'x', critic: 'x' } };
  assert.deepEqual(profileTags.selectedOf(user), ['movie-buff', 'binge-watcher', 'critic', 'cinephile', 'one-a-day']);
  profileTags.sanitize(user);
  assert.deepEqual(user.profile.tags, ['movie-buff', 'critic']);
  assert.deepEqual(profileTags.namesOf(user), ['Movie Buff', 'Critic']);
});

const movie = { id: 2, type: 'ANIME', format: 'MOVIE', kind: 'movie', title: { english: 'Dune' }, siteUrl: 'https://simkl.com/movies/1', coverImage: {}, genres: [] };
const show = { id: 3, type: 'ANIME', format: 'TV', kind: 'show', episodes: 10, title: { english: 'Severance' }, siteUrl: 'https://simkl.com/tv/1', coverImage: {}, genres: [] };

test('a movie is simply "watched", not "finished an episode"', () => {
  const done = { __typename: 'ListActivity', status: 'completed', media: movie };
  assert.equal(activityPost.fluentCaption(done), 'Watched');
  assert.equal(activityPost.notificationLine('Sep', done, 'Dune'), 'Sep watched Dune!');
  const again = { __typename: 'ListActivity', status: 'rewatched episode', media: movie };
  assert.equal(activityPost.notificationLine('Sep', again, 'Dune'), 'Sep rewatched Dune!');
  const plan = { __typename: 'ListActivity', status: 'plans to watch', media: movie };
  assert.equal(activityPost.notificationLine('Sep', plan, 'Dune'), 'Sep added Dune to their watchlist!');
});

test('show updates read naturally, and the post leads with that sentence', () => {
  const one = { __typename: 'ListActivity', status: 'watched episode', progress: '1', createdAt: 1700000000, media: show };
  assert.equal(activityPost.notificationLine('Sep', one, 'Severance'), 'Sep just started watching Severance!');
  const three = { __typename: 'ListActivity', status: 'watched episode', progress: '3 - 5', createdAt: 1700000000, media: show };
  assert.equal(activityPost.fluentCaption(three), 'Watched 3 episodes of');
  const post = activityPost.buildActivityPost({ username: 'Sep', activity: three, mentionId: '42', communityLine: '👥 2 watching', look: { profile: { tagline: 'hi', tags: ['movie-buff'] } } });
  assert.equal(post.content.split('\n')[0], 'Sep watched 3 episodes of Severance!');
  const e = post.embeds[0].toJSON();
  assert.match(e.description, /🕒/); // TV Tracker's watch time line stays
  assert.match(e.footer.text, /💬 “hi”  \|  Movie Buff  \|  👥 2 watching/);
  assert.doesNotMatch(JSON.stringify(post), /anilist\.co|AniList|AniTracker/);
});

test('welcome tutorial and bot status talk about Simkl and TV Tracker', () => {
  const client = { user: { displayAvatarURL: () => 'https://cdn.example/a.png' } };
  const text = JSON.stringify(welcome.welcomePayload(client));
  assert.match(text, /TV Tracker/i);
  assert.match(text, /\/signin/);
  assert.doesNotMatch(text, /anilist|anime|anitracker/i);
  assert.match(presence.statusText(new Date('2026-12-21T17:00:00Z')), /Weekly Recap is here/); // a Monday
  assert.match(presence.statusText(new Date('2026-12-23T17:00:00Z')), /in 5 days/);
});

test('background Simkl requests go out spaced apart; commands are not held up', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push(Date.now());
    return new Response('{}', { status: 200 });
  });
  const url = 'https://api.simkl.com/test';
  const { request } = simkl._test || {};
  if (!request) return t.skip('request not exposed');
  await simkl.runBackground(() => Promise.all([request(url), request(url), request(url)]));
  assert.equal(calls.length, 3);
  assert.ok(calls[2] - calls[0] >= 500, `background calls too close: ${calls[2] - calls[0]}ms`);
  calls.length = 0;
  const t0 = Date.now();
  await Promise.all([request(url), request(url)]);
  assert.ok(Date.now() - t0 < 250);
  assert.equal(simkl.isBackground(), false);
});
