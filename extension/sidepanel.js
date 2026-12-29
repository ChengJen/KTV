import {
  buildSearchQuery,
  clampSemitones,
  extractPlaylistId,
  extractVideoId,
  formatSemitones,
  parsePlaylistHtml,
  parseSearchHtml,
  watchUrl,
} from "./lib.js";
import { detectLang, t } from "./i18n.js";

const $ = (id) => document.getElementById(id);
// Donation link (Buy Me a Coffee / Ko-fi). Empty = hidden.
const DONATE_URL = "https://ko-fi.com/chengjenli";
{
  const a = document.getElementById("donateLink");
  if (a && DONATE_URL) { a.href = DONATE_URL; a.hidden = false; }
}
let state = null;
let toastTimer = null;
let currentLang = detectLang();
let lastResults = [];
const tt = (key, vars) => t(currentLang, key, vars);

function applyI18n() {
  document.documentElement.lang =
    currentLang === "en" ? "en" : currentLang === "zh_CN" ? "zh-Hans" : "zh-Hant";
  document.title = tt("appName");
  $("appTitle").textContent = `🎤 ${tt("appName")}`;
  $("langAutoOption").textContent = tt("langAuto");
  $("ktvOnlyLabel").textContent = tt("ktvOnlyLabel", { keyword: tt("searchKeyword") });
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = tt(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-title]")) {
    el.title = tt(el.dataset.i18nTitle);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = tt(el.dataset.i18nPlaceholder);
  }
}

function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function toast(message, isError = false) {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3600);
}

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (res && res.ok === false && res.error) toast(res.error, true);
  return res;
}

function songMeta(song) {
  return [song.channel, song.durationText].filter(Boolean).join(" · ");
}

function render(nextState) {
  state = nextState;
  if (!state) return;
  if (state.lang && state.lang !== currentLang) currentLang = state.lang;
  if (document.activeElement !== $("langSelect")) {
    $("langSelect").value = state.langSetting || "auto";
  }
  applyI18n();

  $("autoNext").checked = !!state.autoNext;

  const top = state.ktvSongs || [];
  const total = state.ktvTotal || 0;
  $("queueCount").textContent = total ? tt("queueCount", { total }) : "";
  $("queueEmpty").style.display = top.length ? "none" : "";
  $("clearQueue").style.display = top.length ? "" : "none";
  $("ktvError").textContent = state.ktvError || "";
  const currentSetId = state.currentEntry?.setVideoId;
  const listEl = $("queueList");
  const keepScroll = listEl.scrollTop;
  listEl.innerHTML = top.map((song, i) => `
    <li>
      <span class="num">${i + 1}</span>
      <div class="song-main">
        <div class="song-title" title="${esc(song.title)}">${esc(song.title)}</div>
        <div class="song-meta">${song.setVideoId && song.setVideoId === currentSetId ? esc(tt("nowPlayingBadge")) : esc(songMeta(song))}</div>
      </div>
      ${i > 1 ? `<button class="icon-btn" data-action="ktv-front" data-setid="${esc(song.setVideoId)}" data-index="${i}" title="${esc(tt("insertNextTitle"))}">${esc(tt("insertNext"))}</button>` : ""}
      <button class="icon-btn" data-action="ktv-remove" data-setid="${esc(song.setVideoId)}" data-index="${i}" title="${esc(tt("removeFromKtvTitle"))}">✕</button>
    </li>`).join("");
  listEl.scrollTop = keepScroll;

  const current = state.current;
  $("nowTitle").textContent = current?.title || (state.targetIsYouTube ? tt("nowNoVideo") : tt("nowOpenYouTube"));
  $("nowMeta").textContent = current ? songMeta(current) : "";
  $("togglePlay").textContent = current?.paused ? tt("play") : tt("pause");

  const pitch = state.pitch || { active: false, semitones: 0, remembered: null };
  const shown = pitch.active ? pitch.semitones : (pitch.remembered ?? 0);
  $("pitchValue").textContent = formatSemitones(shown);
  const toggle = $("pitchToggle");
  toggle.textContent = pitch.supported === false
    ? tt("pitchUnsupported")
    : pitch.active
      ? tt("pitchDisable")
      : pitch.pending
        ? tt("pitchPending")
        : tt("pitchEnable");
  toggle.disabled = pitch.supported === false;
  toggle.classList.toggle("on", !!pitch.active || !!pitch.pending);
  const vocalBtn = $("vocalToggle");
  const vocalLive = !!pitch.vocal && !!pitch.active;
  vocalBtn.textContent = pitch.supported === false
    ? tt("vocalUnsupported")
    : vocalLive ? tt("vocalDisable") : tt("vocalEnable");
  vocalBtn.disabled = pitch.supported === false;
  $("vocalStrength").disabled = pitch.supported === false;
  vocalBtn.classList.toggle("on", vocalLive);
  const strength = pitch.vocalStrength ?? 90;
  if (document.activeElement !== $("vocalStrength")) $("vocalStrength").value = strength;
  $("vocalStrengthValue").textContent = `${strength}%`;
  $("pitchHint").textContent = pitch.supported === false
    ? tt("pitchHintUnsupported")
    : pitch.pending && !pitch.active
    ? tt("pitchHintPending")
    : pitch.active
    ? (shown === 0
        ? tt("pitchHintActiveOriginal")
        : tt("pitchHintActiveKey", { key: formatSemitones(shown) }))
    : (pitch.remembered
        ? tt("pitchHintRemembered", { key: formatSemitones(pitch.remembered) })
        : tt("pitchHintDefault"));

  const history = state.history || [];
  $("historyCard").hidden = !history.length;
  $("historyList").innerHTML = history.map((song) => `
    <li>
      <div class="song-main">
        <div class="song-title" title="${esc(song.title)}">${esc(song.title)}</div>
        <div class="song-meta">${esc(songMeta(song))}</div>
      </div>
      <button class="icon-btn" data-action="history-queue" data-video="${esc(song.videoId)}" title="${esc(tt("addSongTitle"))}">${esc(tt("addSong"))}</button>
    </li>`).join("");

  $("ensureMain").style.display = state.mainPlaylist ? "none" : "";
  $("mainPlaylistStatus").textContent = state.mainPlaylist
    ? tt("mainStatus", { title: state.mainPlaylist.title, total })
    : tt("mainNotLinked");
  renderYtPlaylists();
  if (lastResults.length) renderResults(lastResults);
}

let ytPlaylistsCache = [];
let ytListVisible = false;
function renderYtPlaylists() {
  $("ytPlaylists").style.display = ytListVisible ? "" : "none";
  const mainId = state?.mainPlaylist?.playlistId;
  $("ytPlaylists").innerHTML = ytPlaylistsCache.map((p) => `
    <li>
      <div class="song-main">
        <div class="song-title" title="${esc(p.title)}">${p.playlistId === mainId ? "★ " : ""}${esc(p.title)}</div>
        <div class="song-meta">${esc(p.playlistId === mainId ? tt("ytMainBadge") : tt("ytPlaylistMeta"))}</div>
      </div>
      ${p.playlistId === mainId ? "" : `<button class="icon-btn" data-action="yt-copy" data-id="${esc(p.playlistId)}" data-title="${esc(p.title)}" title="${esc(tt("copyToKtvTitle"))}">${esc(tt("copyToKtv"))}</button>`}
    </li>`).join("");
}

async function refresh() {
  const res = await send({ type: "get-state" });
  if (res?.state) render(res.state);
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "state-changed" && message.state) render(message.state);
});

// ---------- queue / playback controls ----------

$("langSelect").addEventListener("change", async (e) => {
  const res = await send({ type: "set-lang", value: e.target.value });
  if (res?.state) render(res.state);
  else await refresh();
});
$("autoNext").addEventListener("change", (e) => {
  send({ type: "set-auto-next", value: e.target.checked });
});
$("clearQueue").addEventListener("click", async () => {
  if (!confirm(tt("confirmClear"))) return;
  const res = await send({ type: "ktv-clear" });
  if (res?.ok) toast(tt("toastCleared"));
});
$("refreshKtv").addEventListener("click", async () => {
  await send({ type: "ktv-refresh" });
  await refresh();
});
$("togglePlay").addEventListener("click", () => send({ type: "player-command", command: "toggle" }));
$("restart").addEventListener("click", () => send({ type: "player-command", command: "restart" }));
$("playNext").addEventListener("click", () => send({ type: "play-next" }));

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const { action, index, video, id, title, setid } = btn.dataset;
  if (action === "ktv-remove") {
    const res = await send({ type: "ktv-remove", setVideoId: setid, index: Number(index) });
    if (res?.ok) toast(tt("toastRemoved", { total: res.total }));
  } else if (action === "ktv-front") {
    const res = await send({ type: "ktv-move-front", setVideoId: setid, index: Number(index) });
    if (res?.ok) toast(res.moved ? tt("toastInserted") : tt("toastAlreadyFront"));
  } else if (action === "history-queue") {
    const song = (state?.history || []).find((h) => h.videoId === video);
    if (!song) return;
    const res = await send({ type: "queue-add", song });
    if (res?.ok) toast(tt("toastAddedTotal", { total: res.total }));
  } else if (action === "yt-copy") {
    toast(tt("toastCopying", { title }));
    const res = await send({ type: "yt-copy-to-ktv", playlistId: id });
    if (res?.ok) {
      // Auto-reload both lists so the top five and counts are current.
      await send({ type: "ktv-refresh" });
      const lists = await send({ type: "yt-playlists" });
      if (lists?.ok) ytPlaylistsCache = lists.playlists;
      await refresh();
      renderYtPlaylists();
      toast(tt("toastCopied", { title, added: res.added, skipped: res.skipped, total: res.total }));
    }
  }
});

// ---------- KTV playlist linking / account playlists ----------

$("ensureMain").addEventListener("click", async () => {
  toast(tt("toastLinking"));
  const res = await send({ type: "yt-main-ensure" });
  if (res?.ok) {
    if (res.playlists) ytPlaylistsCache = res.playlists;
    toast(res.created
      ? tt("toastCreatedPlaylist", { title: res.mainPlaylist.title })
      : tt("toastLinked", { title: res.mainPlaylist.title, total: res.total }));
    await refresh();
  }
});

$("loadYtPlaylists").addEventListener("click", async () => {
  if (ytListVisible) {
    ytListVisible = false;
    renderYtPlaylists();
    return;
  }
  toast(tt("toastLoadingPlaylists"));
  const res = await send({ type: "yt-playlists" });
  if (res?.ok) {
    ytPlaylistsCache = res.playlists;
    ytListVisible = true;
    renderYtPlaylists();
    toast(res.playlists.length
      ? tt("toastFoundPlaylists", { count: res.playlists.length })
      : tt("toastNoPlaylists"));
  }
});

// ---------- pitch ----------

async function ensurePitchActive() {
  if (state?.pitch?.active) return true;
  const res = await send({ type: "pitch-enable" });
  if (res?.ok) await refresh();
  return !!res?.ok;
}

$("vocalToggle").addEventListener("click", async () => {
  const res = await send({ type: "vocal-toggle" });
  if (res?.ok) toast(res.vocal ? tt("toastVocalOn") : tt("toastVocalOff"));
  await refresh();
});

$("vocalStrength").addEventListener("input", async (e) => {
  const value = Number(e.target.value);
  $("vocalStrengthValue").textContent = `${value}%`;
  await send({ type: "vocal-strength", value });
});

$("pitchToggle").addEventListener("click", async () => {
  if (state?.pitch?.active) {
    await send({ type: "pitch-disable" });
    toast(tt("toastPitchOff"));
  } else if (await ensurePitchActive()) {
    toast(tt("toastPitchOn"));
  }
  await refresh();
});

async function stepPitch(delta) {
  const currentShown = state?.pitch?.active || state?.pitch?.pending
    ? state.pitch.semitones
    : (state?.pitch?.remembered ?? 0);
  const next = clampSemitones(currentShown + delta);
  // Even if enabling is waiting on the toolbar-icon authorization, record
  // the desired key so it applies the moment capture starts.
  await send({ type: "pitch-set", semitones: next });
  await ensurePitchActive();
  await refresh();
}
$("pitchDown").addEventListener("click", () => stepPitch(-1));
$("pitchUp").addEventListener("click", () => stepPitch(1));
$("pitchReset").addEventListener("click", async () => {
  await send({ type: "pitch-set", semitones: 0 });
  await refresh();
});

// ---------- search ----------

function renderResults(results) {
  lastResults = results;
  $("results").innerHTML = results.map((song, i) => `
    <li>
      ${song.thumbnail ? `<img class="thumb" src="${esc(song.thumbnail)}" alt="">` : ""}
      <div class="song-main">
        <div class="song-title" title="${esc(song.title)}">${esc(song.title)}</div>
        <div class="song-meta">${esc(songMeta(song))}</div>
      </div>
      <button class="icon-btn" data-result="${i}" data-mode="queue">${esc(tt("addSong"))}</button>
      <button class="icon-btn" data-result="${i}" data-mode="front" title="${esc(tt("insertNextTitle"))}">${esc(tt("insertNext"))}</button>
    </li>`).join("");
  $("results").dataset.songs = JSON.stringify(results);
}

$("results").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-result]");
  if (!btn) return;
  const songs = JSON.parse($("results").dataset.songs || "[]");
  const song = songs[Number(btn.dataset.result)];
  if (!song) return;
  const position = btn.dataset.mode === "front" ? "front" : "end";
  const res = await send({ type: "queue-add", song, position });
  if (res?.ok) {
    toast(position === "front"
      ? (res.moved
          ? tt("toastInsertedSong", { title: song.title })
          : tt("toastAddedSongTotal", { total: res.total, title: song.title }))
      : tt("toastQueued", { total: res.total, title: song.title }));
  }
});

async function songFromUrl(videoId) {
  let title = watchUrl(videoId);
  let channel = "";
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl(videoId))}&format=json`
    );
    if (res.ok) {
      const data = await res.json();
      title = data.title || title;
      channel = data.author_name || "";
    }
  } catch { /* keep fallback title */ }
  return { videoId, title, channel, durationText: "", thumbnail: "" };
}

$("searchForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const raw = $("searchInput").value.trim();
  if (!raw) return;

  const playlistId = extractPlaylistId(raw);
  if (playlistId) {
    $("searchStatus").textContent = tt("searchReadingPlaylist");
    try {
      const res = await fetch(
        `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
        { credentials: "include", headers: { "Accept-Language": currentLang === "en" ? "en-US,en;q=0.9" : currentLang === "zh_CN" ? "zh-CN,zh;q=0.9" : "zh-TW,zh;q=0.9" } }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const songs = parsePlaylistHtml(await res.text(), 200, currentLang);
      if (!songs.length) {
        $("searchStatus").textContent = tt("searchPlaylistUnreadable");
        return;
      }
      const added = await send({ type: "queue-add-many", songs });
      if (added?.ok) {
        $("searchStatus").textContent = tt("searchPlaylistCopied", {
          added: added.added, skipped: added.skipped, total: added.total,
        });
        $("searchInput").value = "";
      }
    } catch (err) {
      $("searchStatus").textContent = tt("searchPlaylistImportFailed", { detail: err.message });
    }
    return;
  }

  const videoId = extractVideoId(raw);
  if (videoId) {
    const song = await songFromUrl(videoId);
    const res = await send({ type: "queue-add", song });
    if (res?.ok) {
      toast(tt("toastAddedSongTotal", { total: res.total, title: song.title }));
      $("searchInput").value = "";
    }
    return;
  }

  const query = buildSearchQuery(raw, $("ktvOnly").checked, currentLang);
  $("searchStatus").textContent = tt("searchSearching", { query });
  renderResults([]);
  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      { credentials: "include", headers: { "Accept-Language": currentLang === "en" ? "en-US,en;q=0.9" : currentLang === "zh_CN" ? "zh-CN,zh;q=0.9" : "zh-TW,zh;q=0.9" } }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const results = parseSearchHtml(html, 20, currentLang);
    if (!results.length) {
      $("searchStatus").textContent = tt("searchNoResults");
      return;
    }
    $("searchStatus").textContent = tt("searchFound", { count: results.length });
    renderResults(results);
  } catch (err) {
    $("searchStatus").textContent = tt("searchFailed", { detail: err.message });
  }
});

(async () => {
  await refresh();
  if (state?.mainPlaylist) return; // already linked; button stays hidden
  // First open: look for an existing KTV playlist and link it silently;
  // only ask when there is none and one would be created.
  const check = await send({ type: "yt-main-check" });
  if (!check?.ok) return; // button remains as the manual fallback
  if (check.playlists) ytPlaylistsCache = check.playlists;
  if (check.mainPlaylist) {
    toast(tt("toastLinked", { title: check.mainPlaylist.title, total: check.total }));
    await refresh();
    return;
  }
  if (check.needsCreate && confirm(tt("confirmCreatePlaylist", { title: tt("defaultPlaylistTitle") }))) {
    const res = await send({ type: "yt-main-ensure" });
    if (res?.ok) toast(tt("toastCreatedStart", { title: res.mainPlaylist.title }));
    await refresh();
  }
})();
