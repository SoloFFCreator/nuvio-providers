import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamApiError } from "./errors.js";
import { resolveImdbMetadata, resolveMetadata, resolveTmdbMetadata } from "./metadata.js";

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockHtmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html" } });
}

describe("TMDB and IMDb metadata resolution", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("extracts a title from a public TMDB detail page", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockHtmlResponse('<meta property="og:title" content="Lookism">')
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveTmdbMetadata(210942, "tv")).resolves.toEqual({ primaryTitle: "Lookism", titles: ["Lookism"] });
    expect(fetchMock).toHaveBeenCalledWith("https://www.themoviedb.org/tv/210942?language=en-US", expect.any(Object));
  });

  it("keeps the original Ranma 1/2 TMDB title distinct from the 2024 remake", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockHtmlResponse('<meta property="og:title" content="Ranma ½">')
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveTmdbMetadata(57706, "tv")).resolves.toEqual({ primaryTitle: "Ranma ½", titles: ["Ranma ½"] });
    expect(fetchMock).toHaveBeenCalledWith("https://www.themoviedb.org/tv/57706?language=en-US", expect.any(Object));
  });

  it("resolves an IMDb suggestion record and dispatches a TMDB request", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockJsonResponse({ d: [{ id: "tt22297722", l: "Lookism" }] }))
      .mockResolvedValueOnce(mockHtmlResponse('<meta content="Solo Leveling" property="og:title">'));
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveImdbMetadata("tt22297722")).resolves.toEqual({ primaryTitle: "Lookism", titles: ["Lookism"] });
    await expect(resolveMetadata({ tmdbId: 127532, type: "tv" })).resolves.toEqual({ primaryTitle: "Solo Leveling", titles: ["Solo Leveling"] });
  });

  it("rejects zero, mixed, and unavailable identifier metadata", async () => {
    await expect(resolveMetadata({ type: "tv" })).rejects.toBeInstanceOf(StreamApiError);
    await expect(resolveMetadata({ tmdbId: 210942, imdbId: "tt22297722", type: "tv" })).rejects.toBeInstanceOf(StreamApiError);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockJsonResponse({ error: "not found" }, 404)));
    await expect(resolveImdbMetadata("tt22297722")).rejects.toBeInstanceOf(StreamApiError);
  });

  it("falls back to AniList when Jikan cannot resolve a MAL identifier", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockJsonResponse({ error: "rate limited" }, 429))
      .mockResolvedValueOnce(mockJsonResponse({ error: "rate limited" }, 429))
      .mockResolvedValueOnce(mockJsonResponse({ data: { Media: { title: { romaji: "Ranma 1/2", english: "Ranma ½" } } } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveMetadata({ malId: 210, type: "tv" })).resolves.toEqual({
      primaryTitle: "Ranma ½",
      titles: ["Ranma ½", "Ranma 1/2"],
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("https://graphql.anilist.co");
  });

  it("uses the public MAL page when both JSON metadata providers are unavailable", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockJsonResponse({ error: "not found" }, 404))
      .mockResolvedValueOnce(mockJsonResponse({ data: { Media: null } }))
      .mockResolvedValueOnce(mockHtmlResponse('<meta property="og:title" content="A Valid MAL Title">'));
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveMetadata({ malId: 123456, type: "tv" })).resolves.toEqual({
      primaryTitle: "A Valid MAL Title",
      titles: ["A Valid MAL Title"],
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("https://myanimelist.net/anime/123456");
  });
});
