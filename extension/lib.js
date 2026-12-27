// Shared pure helpers for the KTV queue extension.
// Used by the service worker and the side panel; unit-tested in Node.

export const MIN_SEMITONES = -6;
export const MAX_SEMITONES = 6;

export function clampSemitones(value) {
  const n = Math.round(Number(value) || 0);
  return Math.min(MAX_SEMITONES, Math.max(MIN_SEMITONES, n));
}

export function formatSemitones(value) {
  const n = clampSemitones(value);
  return n > 0 ? `+${n}` : `${n}`;
}

/** Extract a YouTube video id from a URL or a bare id. Returns null if none. */
export function extractVideoId(input) {
  if (!input) return null;
  const text = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\.|^m\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0];
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }
  if (host === "youtube.com" || host === "music.youtube.com") {
    const v = url.searchParams.get("v");
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  }
  return null;
}

export function watchUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** Append KTV keywords unless the query already asks for a backing track. */
export function buildSearchQuery(raw, ktvOnly, lang = "zh_TW") {
  const q = String(raw || "").trim();
  if (!q || !ktvOnly) return q;
  if (/ktv|伴奏|卡拉|karaoke|instrumental/i.test(q)) return q;
  return lang === "en" ? `${q} karaoke instrumental` : `${q} KTV 伴奏`;
}

// Fallback labels for entries YouTube returns without a title.
function untitledLabel(lang) {
  return lang === "en" ? "(untitled)" : lang === "zh_CN" ? "(无标题)" : "(無標題)";
}
function untitledPlaylistLabel(lang) {
  return lang === "en" ? "(untitled playlist)" : lang === "zh_CN" ? "(未命名列表)" : "(未命名清單)";
}

function runsText(node) {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  return "";
}

/**
 * Pull the ytInitialData JSON object out of a YouTube search results page.
 * Brace-matches from the first "{" so nested "</script>"-like strings and
 * trailing page content do not break the parse.
 */
export function extractInitialData(html) {
  const marker = "var ytInitialData = ";
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const jsonStart = html.indexOf("{", start + marker.length);
  if (jsonStart === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = jsonStart; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(jsonStart, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Collect video results from parsed ytInitialData, de-duplicated, in order. */
export function parseSearchResults(data, limit = 20, lang = "zh_TW") {
  const results = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object" || results.length >= limit) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const v = node.videoRenderer;
    if (v && v.videoId && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      const thumbs = v.thumbnail?.thumbnails || [];
      results.push({
        videoId: v.videoId,
        title: runsText(v.title) || untitledLabel(lang),
        channel: runsText(v.ownerText) || runsText(v.longBylineText) || "",
        durationText: runsText(v.lengthText) || "",
        thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : "",
      });
      if (results.length >= limit) return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  return results;
}

export function parseSearchHtml(html, limit = 20, lang = "zh_TW") {
  const data = extractInitialData(html);
  if (!data) return [];
  return parseSearchResults(data, limit, lang);
}

/** Extract a playlist id from a YouTube playlist URL. Returns null if none. */
export function extractPlaylistId(input) {
  if (!input) return null;
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\.|^m\./, "");
  if (host !== "youtube.com" && host !== "music.youtube.com") return null;
  const list = url.searchParams.get("list");
  if (!list || !/^[A-Za-z0-9_-]{10,}$/.test(list)) return null;
  // A watch URL that merely carries a list is a single-song link unless it
  // points at the playlist page itself.
  if (url.pathname === "/playlist" || !url.searchParams.get("v")) return list;
  return null;
}

/**
 * Collect songs from a playlist page's ytInitialData.
 * Each entry keeps its setVideoId (the per-entry id needed to remove or
 * move that exact occurrence). Pass dedupe:false to keep duplicate songs.
 */
export function parsePlaylistResults(data, limit = 200, { dedupe = true, lang = "zh_TW" } = {}) {
  const results = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object" || results.length >= limit) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const v = node.playlistVideoRenderer;
    if (v && v.videoId && (!dedupe || !seen.has(v.videoId))) {
      seen.add(v.videoId);
      const thumbs = v.thumbnail?.thumbnails || [];
      results.push({
        videoId: v.videoId,
        setVideoId: v.setVideoId || "",
        title: runsText(v.title) || untitledLabel(lang),
        channel: runsText(v.shortBylineText) || "",
        durationText: runsText(v.lengthText) || "",
        thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : "",
      });
      if (results.length >= limit) return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  return results;
}

export function parsePlaylistHtml(html, limit = 200, lang = "zh_TW") {
  const data = extractInitialData(html);
  if (!data) return [];
  return parsePlaylistResults(data, limit, { lang });
}

/**
 * URL that makes YouTube build a temporary playlist from these songs
 * (max 50). Opening it while signed in lets the user save it as a real
 * playlist on their account from the playlist panel.
 */
export function buildWatchVideosUrl(songs) {
  const ids = [];
  const seen = new Set();
  for (const song of songs || []) {
    if (song?.videoId && !seen.has(song.videoId)) {
      seen.add(song.videoId);
      ids.push(song.videoId);
      if (ids.length >= 50) break;
    }
  }
  if (!ids.length) return null;
  return `https://www.youtube.com/watch_videos?video_ids=${ids.join(",")}`;
}

/** Plain-text song list: numbered titles with watch links. */
export function songListText(songs) {
  return (songs || [])
    .map((song, i) => `${i + 1}. ${song.title || song.videoId}\n   ${watchUrl(song.videoId)}`)
    .join("\n");
}

/**
 * Parse the account's playlists from a playlist/get_add_to_playlist response.
 * Each option: {playlistId, title, privacy, contains}.
 */
export function parseAddToPlaylistOptions(data, lang = "zh_TW") {
  const results = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const opt = node.playlistAddToOptionRenderer;
    if (opt?.playlistId && !seen.has(opt.playlistId)) {
      seen.add(opt.playlistId);
      results.push({
        playlistId: opt.playlistId,
        title: runsText(opt.title) || untitledPlaylistLabel(lang),
        privacy: opt.privacy || "",
        contains: !!opt.containsSelectedVideos,
      });
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  return results;
}

/**
 * Parse the account's playlists from a browse FEplaylist_aggregation
 * response (lockupViewModel / gridPlaylistRenderer / playlistRenderer).
 */
export function parsePlaylistAggregation(data, lang = "zh_TW") {
  const results = [];
  const seen = new Set();
  const push = (playlistId, title) => {
    if (playlistId && !seen.has(playlistId)) {
      seen.add(playlistId);
      results.push({ playlistId, title: title || untitledPlaylistLabel(lang), privacy: "", contains: false });
    }
  };
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const lockup = node.lockupViewModel;
    if (lockup?.contentId && /PLAYLIST/.test(lockup.contentType || "")) {
      push(
        lockup.contentId,
        lockup.metadata?.lockupMetadataViewModel?.title?.content || ""
      );
    }
    const grid = node.gridPlaylistRenderer || node.playlistRenderer;
    if (grid?.playlistId) push(grid.playlistId, runsText(grid.title));
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  return results;
}

/** Songs inside a playlist browse (VL<id>) response. */
export function parsePlaylistBrowseSongs(data, limit = 500, lang = "zh_TW") {
  return parsePlaylistResults(data, limit, { dedupe: false, lang });
}

/** Pick the main KTV playlist: exact title first, then any title with KTV. */
export function pickMainPlaylist(playlists, preferredTitle = "KTV歌單") {
  if (!playlists?.length) return null;
  return (
    playlists.find((p) => p.title.trim() === preferredTitle) ||
    playlists.find((p) => /ktv/i.test(p.title)) ||
    null
  );
}
