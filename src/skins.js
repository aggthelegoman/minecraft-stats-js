import { PNG } from 'pngjs';
import { xuidFromFloodgateUuid } from './bedrock.js';

// ---------------------------------------------------------------------------
// Bedrock / Floodgate skin support
//
// Bedrock has no username -> skin lookup like Java. On a Geyser + Floodgate
// server, Geyser uploads (and converts to a Java skin) each Bedrock player's
// skin when they join, via the GeyserMC Global API. The only publicly
// retrievable copy is that converted skin, at:
//
//   GET https://api.geysermc.org/v2/skin/{xuid}
//
// It returns an empty object when nothing is stored, or `is_steve: true` when
// the stored skin is a default Steve/Alex. So a Bedrock head is only available
// if Geyser successfully converted a skin at some point.
// ---------------------------------------------------------------------------

const GEYSER_API = 'https://api.geysermc.org';
const DEFAULT_TIMEOUT_MS = 6000;
const MAX_HEAD_BYTES = 512 * 1024;

/** Player names that are safe to use as a single file name. */
export const HEAD_NAME_RE = /^[A-Za-z0-9_.\- +*]{1,32}$/;

// Re-export for existing scripts that import it from this module.
export { xuidFromFloodgateUuid };

async function fetchWithTimeout(url, timeout) {
  return fetch(url, {
    headers: { accept: 'application/json, image/png, */*' },
    signal: AbortSignal.timeout(timeout),
  });
}

/**
 * Fetch the Java skin texture URL for a Bedrock player from the Geyser API.
 *
 * Returns { skinUrl, isSteve } or null when nothing is stored / lookup failed.
 * `isSteve` means the stored skin is a default Steve/Alex, which Geyser cannot
 * distinguish from "conversion failed".
 */
export async function lookupBedrockSkinUrl(xuid, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  if (!xuid) return null;

  let data;
  try {
    const res = await fetchWithTimeout(`${GEYSER_API}/v2/skin/${xuid}`, timeout);
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }

  if (!data || !data.value) return null;

  let profile;
  try {
    profile = JSON.parse(Buffer.from(data.value, 'base64').toString('utf8'));
  } catch {
    return null;
  }

  const skinUrl = profile?.textures?.SKIN?.url;
  if (!skinUrl) return null;

  return { skinUrl, isSteve: Boolean(data.is_steve) };
}

/** Download raw bytes from a URL with a timeout; returns a Buffer or null. */
export async function download(url, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const res = await fetchWithTimeout(url, timeout);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

function normalizeUuid(uuid) {
  if (typeof uuid !== 'string') return null;
  const clean = uuid.replace(/-/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(clean) ? clean : null;
}

/**
 * Resolve a Java account name from a UUID via Mojang's public profile API.
 * Works for online-mode Java UUIDs only; returns null otherwise.
 */
export async function lookupJavaNameByUuid(uuid, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  const clean = normalizeUuid(uuid);
  if (!clean) return null;
  try {
    const res = await fetchWithTimeout(
      `https://sessionserver.mojang.com/session/minecraft/profile/${clean}`,
      timeout
    );
    if (!res.ok) return null;
    const data = await res.json();
    const name = data?.name;
    return typeof name === 'string' && HEAD_NAME_RE.test(name) ? name : null;
  } catch {
    return null;
  }
}

/**
 * Fetch a Java player's head from mc-heads.net.
 * Returns a PNG Buffer, or null when the name is invalid or the request fails.
 */
export async function fetchJavaHead(name, { size = 64, timeout = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof name !== 'string' || !HEAD_NAME_RE.test(name)) return null;
  const requestedSize = Math.min(256, Math.max(16, parseInt(size, 10) || 64));
  try {
    const res = await fetchWithTimeout(
      `https://mc-heads.net/head/${encodeURIComponent(name)}/${requestedSize}`,
      timeout
    );
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length && buf.length <= MAX_HEAD_BYTES) return buf;
    }
    // Fallback: resolve UUID -> Mojang profile texture, then crop the head.
    const clean = normalizeUuid(name);
    if (clean) {
      const profileRes = await fetchWithTimeout(
        `https://sessionserver.mojang.com/session/minecraft/profile/${clean}`,
        timeout
      );
      if (profileRes.ok) {
        const profile = await profileRes.json();
        const value = profile?.properties?.find((p) => p?.name === 'textures')?.value;
        if (value) {
          const decoded = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
          const skinUrl = decoded?.textures?.SKIN?.url;
          if (skinUrl) {
            const skin = await download(skinUrl, { timeout });
            if (skin) {
              const head = cropHeadFromSkin(skin);
              if (head) return head;
            }
          }
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Crop the head (face + hat overlay) out of a Java skin and return a 64x64 PNG
 * buffer. Handles both the modern 64x64 layout and legacy 64x32 skins (which
 * have no hat layer at 40,8). Returns null if the skin cannot be decoded.
 */
export function cropHeadFromSkin(skinBuffer) {
  let skin;
  try {
    skin = PNG.sync.read(skinBuffer);
  } catch {
    return null;
  }

  const { width, height, data } = skin;
  if (width < 16 || height < 16) return null;

  const FACE_X = 8;
  const FACE_Y = 8;
  const HAT_X = 40; // present in the 64x64 layout only
  const HAT_Y = 8;
  const hasHat = width >= HAT_X + 8 && height >= HAT_Y + 8;

  const pixel = (x, y) => {
    const i = (width * y + x) << 2;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]];
  };

  // Composite the 8x8 face with the hat overlay, then scale up 8x so the result
  // is a crisp 64x64 image (matching the size of Java heads).
  const SCALE = 8;
  const head = new PNG({ width: 8 * SCALE, height: 8 * SCALE });
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let [r, g, b, a] = pixel(FACE_X + x, FACE_Y + y);
      if (hasHat) {
        const [hr, hg, hb, ha] = pixel(HAT_X + x, HAT_Y + y);
        if (ha > 0) {
          // Standard source-over compositing of the overlay onto the face.
          const sa = ha / 255;
          const da = a / 255;
          const outA = sa + da * (1 - sa);
          if (outA > 0) {
            r = Math.round((hr * sa + r * da * (1 - sa)) / outA);
            g = Math.round((hg * sa + g * da * (1 - sa)) / outA);
            b = Math.round((hb * sa + b * da * (1 - sa)) / outA);
            a = Math.round(outA * 255);
          }
        }
      }
      for (let sy = 0; sy < SCALE; sy++) {
        for (let sx = 0; sx < SCALE; sx++) {
          const i = (head.width * (y * SCALE + sy) + (x * SCALE + sx)) << 2;
          head.data[i] = r;
          head.data[i + 1] = g;
          head.data[i + 2] = b;
          head.data[i + 3] = a;
        }
      }
    }
  }

  return PNG.sync.write(head);
}

/**
 * Resolve a downloadable head for a Bedrock player from a Floodgate UUID.
 *
 * Returns { headPng, isSteve } or null when no real skin is available. When
 * `allowDefault` is false (the default), a stored default Steve/Alex skin is
 * treated as "no skin" so the caller can fall back to the placeholder instead
 * of caching a fake head.
 */
export async function fetchBedrockHead(uuid, { allowDefault = false, timeout = DEFAULT_TIMEOUT_MS } = {}) {
  const xuid = xuidFromFloodgateUuid(uuid);
  if (!xuid) return null;

  const found = await lookupBedrockSkinUrl(xuid, { timeout });
  if (!found) return null;
  if (found.isSteve && !allowDefault) return null;

  const skinBuffer = await download(found.skinUrl, { timeout });
  if (!skinBuffer) return null;

  const headPng = cropHeadFromSkin(skinBuffer);
  if (!headPng) return null;

  return { headPng, isSteve: found.isSteve };
}
