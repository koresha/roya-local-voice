import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_NOTES_LENGTH = 500;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function nowIso() {
  return new Date().toISOString();
}

function clamp(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function normalizeVersion(input) {
  const value = String(input ?? '').trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  if (!match) {
    return null;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].toLowerCase() : '';

  if (![major, minor, patch].every(Number.isInteger)) {
    return null;
  }

  return `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`;
}

function parseVersion(version) {
  const normalized = normalizeVersion(version);
  if (!normalized) {
    return null;
  }

  const [core, prerelease = ''] = normalized.split('-');
  const [major, minor, patch] = core.split('.').map(Number);
  return { major, minor, patch, prerelease };
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);

  if (!a && !b) {
    return 0;
  }
  if (!a) {
    return -1;
  }
  if (!b) {
    return 1;
  }

  if (a.major !== b.major) {
    return a.major > b.major ? 1 : -1;
  }
  if (a.minor !== b.minor) {
    return a.minor > b.minor ? 1 : -1;
  }
  if (a.patch !== b.patch) {
    return a.patch > b.patch ? 1 : -1;
  }

  if (!a.prerelease && b.prerelease) {
    return 1;
  }
  if (a.prerelease && !b.prerelease) {
    return -1;
  }
  if (a.prerelease === b.prerelease) {
    return 0;
  }

  return a.prerelease > b.prerelease ? 1 : -1;
}

function safeNotes(value) {
  return String(value ?? '')
    .trim()
    .slice(0, MAX_NOTES_LENGTH);
}

function readPackageVersion() {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const packageJsonPath = path.join(__dirname, '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const normalized = normalizeVersion(parsed?.version);
    return normalized ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function fetchJson(fetchImpl, url, timeoutMs, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      headers,
      signal: controller.signal
    });

    if (!response?.ok) {
      throw new Error(`update_http_${response?.status ?? 'failed'}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeReleasePayload(payload = {}) {
  const rawTag = payload.tag ?? payload.tag_name ?? payload.version ?? '';
  const latestVersion = normalizeVersion(payload.version ?? rawTag);

  if (!latestVersion) {
    return null;
  }

  const tag = String(rawTag || `v${latestVersion}`).trim();

  return {
    tag,
    latestVersion,
    name: String(payload.name ?? tag).trim(),
    url: payload.url ?? payload.html_url ?? null,
    publishedAt: payload.publishedAt ?? payload.published_at ?? null,
    notes: safeNotes(payload.notes ?? payload.body)
  };
}

export function createUpdateService(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const currentVersion = normalizeVersion(options.currentVersion) ?? readPackageVersion();
  const githubRepo = REPO_PATTERN.test(String(options.githubRepo ?? '').trim())
    ? String(options.githubRepo).trim()
    : '';
  const feedUrl = String(options.feedUrl ?? '').trim();
  const source = feedUrl ? 'feed' : githubRepo ? 'github' : null;
  const enabled = Boolean(source && fetchImpl);
  const ttlMs = clamp(options.ttlMs, 5_000, 60 * 60 * 1000, DEFAULT_TTL_MS);
  const timeoutMs = clamp(options.timeoutMs, 1_000, 20_000, DEFAULT_TIMEOUT_MS);

  let cachedValue = null;
  let cachedAt = 0;
  let inflightPromise = null;

  function base() {
    return {
      enabled,
      source,
      currentVersion
    };
  }

  async function fetchRelease() {
    if (!enabled) {
      return null;
    }

    if (source === 'feed') {
      const payload = await fetchJson(fetchImpl, feedUrl, timeoutMs);
      return normalizeReleasePayload(payload);
    }

    const payload = await fetchJson(
      fetchImpl,
      `https://api.github.com/repos/${githubRepo}/releases/latest`,
      timeoutMs,
      {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'roya-local-voice-updater'
      }
    );

    return normalizeReleasePayload(payload);
  }

  async function refresh() {
    const responseBase = {
      ...base(),
      checkedAt: nowIso()
    };

    if (!enabled) {
      return {
        ...responseBase,
        updateAvailable: false,
        latestVersion: currentVersion,
        error: source ? 'fetch_unavailable' : 'updates_not_configured'
      };
    }

    try {
      const latest = await fetchRelease();
      if (!latest) {
        return {
          ...responseBase,
          updateAvailable: false,
          latestVersion: currentVersion,
          error: 'latest_release_invalid'
        };
      }

      return {
        ...responseBase,
        updateAvailable: compareVersions(latest.latestVersion, currentVersion) > 0,
        latestVersion: latest.latestVersion,
        tag: latest.tag,
        name: latest.name,
        url: latest.url,
        publishedAt: latest.publishedAt,
        notes: latest.notes
      };
    } catch {
      return {
        ...responseBase,
        updateAvailable: false,
        latestVersion: currentVersion,
        error: 'update_check_failed'
      };
    }
  }

  async function checkLatest(options = {}) {
    const force = options.force === true;
    const now = Date.now();

    if (!force && cachedValue && now - cachedAt < ttlMs) {
      return cachedValue;
    }

    if (inflightPromise) {
      return inflightPromise;
    }

    inflightPromise = refresh()
      .then((value) => {
        cachedValue = value;
        cachedAt = Date.now();
        return value;
      })
      .finally(() => {
        inflightPromise = null;
      });

    return inflightPromise;
  }

  return {
    checkLatest,
    getPublicConfig() {
      return {
        ...base(),
        ttlMs
      };
    }
  };
}
