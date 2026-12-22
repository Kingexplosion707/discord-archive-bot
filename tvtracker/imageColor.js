const Jimp = require('jimp');

const DEFAULT_COLOR = 0x3db4f2;

// Small LRU-ish cache so the same cover is never downloaded + decoded twice.
const colorCache = new Map();
const MAX_CACHE = 300;

/**
 * The cover's main colour, for the side bar of a post.
 * Returns DEFAULT_COLOR if the image can't be read (use getCoverColor when
 * you'd rather know it failed).
 */
async function getDominantColor(imageUrl) {
  return (await getCoverColor(imageUrl)) ?? DEFAULT_COLOR;
}

// Same, but null when the image couldn't be fetched/decoded.
async function getCoverColor(imageUrl) {
  if (!imageUrl) return null;
  if (colorCache.has(imageUrl)) return colorCache.get(imageUrl);
  const color = await computeDominantColor(imageUrl);
  if (color !== null) {
    colorCache.set(imageUrl, color);
    if (colorCache.size > MAX_CACHE) colorCache.delete(colorCache.keys().next().value);
  }
  return color;
}

/* ------------------------------ colour maths ------------------------------ */

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hslToInt(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const to = (v) => Math.max(0, Math.min(255, Math.round((v + m) * 255)));
  return (to(r) << 16) + (to(g) << 8) + to(b);
}

const BINS = 24; // 15° of hue each

/**
 * Picks the colour that covers the most of the picture, the way a person
 * would: pixels count by how colourful and how visible they are (so grey,
 * near-black and near-white backgrounds don't win), nearby hues are pooled
 * (so a smoothly shaded sky is ONE colour, not twenty), and the winner is the
 * average of everything in it — not a single stray shade. Then it's nudged
 * into a range that reads well as a thin bar on Discord's dark background.
 */
function pickColor(data, width, height) {
  const w = new Array(BINS).fill(0);
  const sum = Array.from({ length: BINS }, () => [0, 0, 0]);
  let grey = [0, 0, 0, 0]; // fallback for black & white covers
  for (let i = 0; i < width * height * 4; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (l > 0.12 && l < 0.92) {
      grey[0] += r;
      grey[1] += g;
      grey[2] += b;
      grey[3]++;
    }
    if (s < 0.18 || l < 0.1 || l > 0.93) continue; // washed out, too dark, or blown out
    const weight = s * s * (1 - Math.abs(l - 0.55)); // vivid, mid-light pixels count most
    const bin = Math.min(BINS - 1, Math.floor(h / (360 / BINS)));
    w[bin] += weight;
    sum[bin][0] += r * weight;
    sum[bin][1] += g * weight;
    sum[bin][2] += b * weight;
  }

  // Pool neighbouring hues so a shaded area isn't split between two bins.
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < BINS; i++) {
    const score = w[i] + 0.5 * (w[(i + 1) % BINS] + w[(i + BINS - 1) % BINS]);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }

  let r;
  let g;
  let b;
  const total = w.reduce((a, c) => a + c, 0);
  if (best >= 0 && total > 0.5) {
    const ids = [best, (best + 1) % BINS, (best + BINS - 1) % BINS];
    const mix = ids.map((i) => (i === best ? 1 : 0.5));
    let wt = 0;
    r = g = b = 0;
    ids.forEach((i, k) => {
      r += sum[i][0] * mix[k];
      g += sum[i][1] * mix[k];
      b += sum[i][2] * mix[k];
      wt += w[i] * mix[k];
    });
    r /= wt;
    g /= wt;
    b /= wt;
    const [h, s, l] = rgbToHsl(r, g, b);
    return hslToInt(h, Math.max(s, 0.5), Math.min(0.64, Math.max(0.42, l)));
  }
  if (grey[3]) {
    // (nearly) black & white: a soft neutral grey from the average brightness
    const l = (grey[0] + grey[1] + grey[2]) / (3 * 255 * grey[3]);
    return hslToInt(0, 0, Math.min(0.66, Math.max(0.4, l)));
  }
  return null;
}

// Callers should pass the SMALLEST cover size AniList offers (coverImage.medium):
// the colour comes out the same, but decoding a full-size "extraLarge" cover
// with Jimp briefly costs tens of MB of RAM — on Render's 512 MB free tier
// that was a real out-of-memory (→ restart) risk.
async function computeDominantColor(imageUrl) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(imageUrl, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return null;

    const buffer = Buffer.from(await res.arrayBuffer());
    const image = await Jimp.read(buffer);
    image.resize(40, Jimp.AUTO); // shrink first, way faster to scan
    return pickColor(image.bitmap.data, image.bitmap.width, image.bitmap.height);
  } catch (e) {
    return null;
  }
}

module.exports = { getDominantColor, getCoverColor, pickColor, DEFAULT_COLOR };
