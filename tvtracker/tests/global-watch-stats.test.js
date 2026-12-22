// From AniTracker's test/global-watch-stats.test.js, adapted for TV Tracker (Simkl links).
const test = require('node:test');
const assert = require('node:assert/strict');
const watches = require('../features/globalWatchStats');
const tags = require('../features/tags');
const statsEngine = require('../features/statsEngine');
const noticeCooldown = require('../features/noticeCooldown');

test('global activity cursor counts an event once across guild copies', () => {
  const core = { guilds: {
    one: { users: [{ id: 42, lastActivityId: 10 }] },
    two: { users: [{ id: 42, lastActivityId: 10 }] },
  } };
  watches.seed(core);
  const event = { id: 11, __typename: 'ListActivity', media: { id: 77, type: 'ANIME' } };
  const firstServerView = watches.pending(core, 42, [event]);
  assert.deepEqual(firstServerView.events.map((x) => x.id), [11]);
  watches.add(core, 77, { title: 'Show', siteUrl: 'https://simkl.com/tv/77', cover: null });
  watches.advance(core, 42, 11);
  assert.deepEqual(watches.pending(core, 42, [event]).events, []);
  assert.equal(core.watchStats['77'].count, 1);
});

test('different Simkl accounts watching the same show each count once', () => {
  const core = { guilds: {} };
  watches.seed(core);
  for (const accountId of [42, 99]) {
    const event = { id: accountId, __typename: 'ListActivity', media: { id: 77, type: 'ANIME' } };
    assert.equal(watches.pending(core, accountId, [event]).baseline, true);
    const next = { ...event, id: accountId + 1 };
    assert.equal(watches.pending(core, accountId, [next]).events.length, 1);
    watches.add(core, 77, { title: 'Show', siteUrl: 'https://simkl.com/tv/77' });
    watches.advance(core, accountId, next.id);
  }
  assert.equal(core.watchStats['77'].count, 2);
});

test('genre names are encoded into the Simkl search URL', () => {
  assert.equal(tags.searchUrl('Science Fiction & Fantasy'), 'https://simkl.com/search/?type=all&q=Science%20Fiction%20%26%20Fantasy');
});

test('per-account episode statistics ignore a repeated activity ID', () => {
  const state = { users: {}, media: {} };
  const activity = {
    id: 123,
    __typename: 'ListActivity',
    status: 'watched episode',
    progress: '1 - 2',
    createdAt: 1766250000,
    media: { id: 77, type: 'ANIME', duration: 24, episodes: 12, title: { romaji: 'Show' }, genres: [] },
  };
  assert.equal(statsEngine.record(state, 42, [activity], 'UTC'), 1);
  assert.equal(statsEngine.record(state, 42, [activity], 'UTC'), 0);
  assert.equal(state.users['42'].months[Object.keys(state.users['42'].months)[0]].a['77'], 2);
});

test('failed permission notice attempts still enter the seven-day cooldown', () => {
  const record = {};
  const now = 1_800_000_000_000;
  assert.equal(noticeCooldown.claim(record, now), true);
  // Delivery may fail after claim; retrying immediately is still suppressed.
  assert.equal(noticeCooldown.claim(record, now + 1000), false);
  assert.equal(noticeCooldown.claim(record, now + noticeCooldown.COOLDOWN_MS), true);
});
