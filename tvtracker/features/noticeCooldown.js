const COOLDOWN_MS = 7 * 86400000;

// Claim a notification attempt before delivery so repeated failures do not
// cause a DM attempt on every poll. The caller persists the mutated record.
function claim(record, now = Date.now()) {
  if (record.permNoticeAt && now - record.permNoticeAt < COOLDOWN_MS) return false;
  record.permNoticeAt = now;
  return true;
}

module.exports = { claim, COOLDOWN_MS };
