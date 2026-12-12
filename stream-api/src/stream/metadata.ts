import { StreamApiError } from "./errors.js";
import type { MediaMetadata, MediaType } from "./types.js";

type ImdbSuggestionResponse = {
  d?: Array<{ id?: string; l?: string }>;
};

const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const MAL_PAGE_TIMEOUT_MS = 10_000;
const metadataCache = new Map<string, { value: MediaMetadata; expiresAt: number }>();

function getCachedMetadata(key: string): MediaMetadata | undefined {
  const cached = metadataCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    metadataCache.delete(key);
    return undefined;
  }
  return cached.value;
}

function cacheMetadata(key: string, value: MediaMetadata): MediaMetadata {
  metadataCache.set(key, { value, expiresAt: Date.now() + METADATA_CACHE_TTL_MS });
  return value;
}

async function fetchWithTransientRetry(url: string, init: RequestInit, attempts = 2): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, init);
      const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      if (!retryable || attempt === attempts - 1) return response;
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
  }
  throw lastError ?? new Error("metadata request failed");
}

function uniqueTitles(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  for (const value of values) {
    const normalized = value?.replace(/\s+/g, " ").trim();
    if (!normalized || seen.has(normalized.toLowerCase())) continue;
    seen.add(normalized.toLowerCase());
    results.push(normalized);
  }
  return results;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#8212;|&mdash;/gi, "—")
    .replace(/&#8217;/gi, "’");
}

async function fetchJson<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "NuvioStreamAPI/1.0" },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new StreamApiError(502, "metadata_lookup_failed", "The metadata provider could not be reached.");
  }
  if (!response.ok) {
    throw new StreamApiError(502, "metadata_lookup_failed", "The metadata provider returned an error.");
  }
  return (await response.json()) as T;
}

async function fetchText(url: string, timeoutMs = 12_000): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "NuvioStreamAPI/1.0",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new StreamApiError(502, "metadata_lookup_failed", "The metadata provider could not be reached.");
  }
  if (response.status === 404) {
    throw new StreamApiError(404, "tmdb_not_found", "No title was found for the supplied TMDB ID.");
  }
  if (!response.ok) {
    throw new StreamApiError(502, "metadata_lookup_failed", "The metadata provider returned an error.");
  }
  return response.text();
}

function extractOgTitle(html: string): string | null {
  const propertyFirst = html.match(/<meta\b(?=[^>]*\bproperty=["']og:title["'])[^>]*\bcontent=["']([^"']+)["'][^>]*>/i);
  const contentFirst = html.match(/<meta\b(?=[^>]*\bcontent=["']([^"']+)["'])[^>]*\bproperty=["']og:title["'][^>]*>/i);
  return decodeHtml(propertyFirst?.[1] ?? contentFirst?.[1] ?? "").trim() || null;
}

function extractDocumentTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return decodeHtml(match?.[1] ?? "").replace(/\s+/g, " ").trim() || null;
}

async function resolveMalPageMetadata(malId: number): Promise<MediaMetadata | undefined> {
  try {
    const html = await fetchText(`https://myanimelist.net/anime/${malId}`, MAL_PAGE_TIMEOUT_MS);
    const title = extractOgTitle(html) ?? extractDocumentTitle(html);
    return title ? { primaryTitle: title, titles: [title] } : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveTmdbMetadata(tmdbId: number, type: MediaType): Promise<MediaMetadata> {
  const path = type === "tv" ? "tv" : "movie";
  const title = extractOgTitle(await fetchText(`https://www.themoviedb.org/${path}/${tmdbId}?language=en-US`));
  if (!title) throw new StreamApiError(404, "tmdb_not_found", "No title was found for the supplied TMDB ID.");
  return { primaryTitle: title, titles: [title] };
}

export async function resolveImdbMetadata(imdbId: string): Promise<MediaMetadata> {
  const result = await fetchJson<ImdbSuggestionResponse>(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(imdbId)}.json`);
  const match = result.d?.find(entry => entry.id?.toLowerCase() === imdbId.toLowerCase());
  const titles = uniqueTitles([match?.l]);
  if (!match || titles.length === 0) {
    throw new StreamApiError(404, "imdb_not_found", "No title was found for the supplied IMDb ID.");
  }
  return { primaryTitle: titles[0], titles };
}

async function resolveAnilistMetadata(anilistId: number): Promise<MediaMetadata> {
  const cacheKey = `anilist:${anilistId}`;
  const cached = getCachedMetadata(cacheKey);
  if (cached) return cached;
  try {
    const response = await fetchWithTransientRetry("https://graphql.anilist.co", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "query ($id: Int!) { Media(id: $id, type: ANIME) { idMal title { romaji english native } } }",
        variables: { id: anilistId },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      const payload = (await response.json()) as { data?: { Media?: { idMal?: number | null; title?: { romaji?: string | null; english?: string | null; native?: string | null } } } };
      const media = payload.data?.Media;
      const titles = uniqueTitles([media?.title?.english, media?.title?.romaji, media?.title?.native]);
      if (media && titles.length > 0) return cacheMetadata(cacheKey, { primaryTitle: titles[0], titles, malId: media.idMal ?? undefined });
    }
  } catch {
    // Report the stable metadata error below.
  }
  throw new StreamApiError(404, "anilist_not_found", "No title was found for the supplied AniList ID.");
}

async function resolveMalMetadata(malId: number): Promise<MediaMetadata> {
  const cacheKey = `mal:${malId}`;
  const cached = getCachedMetadata(cacheKey);
  if (cached) return cached;
  // Prefer Jikan, then use AniList's public GraphQL mirror when Jikan is unavailable.
  try {
    const res = await fetchWithTransientRetry(`https://api.jikan.moe/v4/anime/${malId}`, {
      headers: { Accept: "application/json", "User-Agent": "NuvioStreamAPI/1.0" },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.ok) {
      const payload = (await res.json()) as { data?: { title?: string; title_english?: string | null; titles?: Array<{ title?: string }> } };
      const anime = payload.data;
      const titles = uniqueTitles([
        anime?.title_english,
        anime?.title,
        ...(anime?.titles?.map(t => t.title) ?? []),
      ]);
      if (titles.length > 0) return cacheMetadata(cacheKey, { primaryTitle: titles[0], titles });
    }
  } catch {
    // Fall through to AniList.
  }

  try {
    const response = await fetchWithTransientRetry("https://graphql.anilist.co", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "query ($malId: Int!) { Media(idMal: $malId, type: ANIME) { title { romaji english native } } }",
        variables: { malId },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      const payload = (await response.json()) as { data?: { Media?: { title?: { romaji?: string | null; english?: string | null; native?: string | null } } } };
      const title = payload.data?.Media?.title;
      const titles = uniqueTitles([title?.english, title?.romaji, title?.native]);
      if (titles.length > 0) return cacheMetadata(cacheKey, { primaryTitle: titles[0], titles });
    }
  } catch {
    // Report the same stable metadata error below.
  }

  const malPageMetadata = await resolveMalPageMetadata(malId);
  if (malPageMetadata) return cacheMetadata(cacheKey, malPageMetadata);

  throw new StreamApiError(404, "mal_not_found", "No title was found for the supplied MAL ID.");
}

export async function resolveMetadata(input: { anilistId?: number; tmdbId?: number; imdbId?: string; malId?: number; type: MediaType }): Promise<MediaMetadata> {
  if (Number(input.anilistId !== undefined) + Number(input.tmdbId !== undefined) + Number(input.imdbId !== undefined) + Number(input.malId !== undefined) !== 1) {
    throw new StreamApiError(400, "invalid_identifier", "Provide exactly one identifier: anilistId, tmdbId, imdbId, or malId.");
  }
  if (input.anilistId !== undefined) return resolveAnilistMetadata(input.anilistId);
  if (input.tmdbId !== undefined) return resolveTmdbMetadata(input.tmdbId, input.type);
  if (input.imdbId !== undefined) return resolveImdbMetadata(input.imdbId);
  return resolveMalMetadata(input.malId as number);
}
