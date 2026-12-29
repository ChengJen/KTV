// KTV 點歌台 service worker: the KTV playlist is the queue; owns playback
// routing and pitch state.
import {
  clampSemitones,
  parseAddToPlaylistOptions,
  parsePlaylistAggregation,
  parsePlaylistBrowseSongs,
  pickMainPlaylist,
  watchUrl,
} from "./lib.js";
import { resolveLang, t, translateError } from "./i18n.js";

const DEFAULTS = { autoNext: true, pitchByVideo: {}, history: [], mainPlaylist: null, currentEntry: null, playedSetVideoIds: [], vocalRemoval: false, vocalStrength: 90, lang: "auto" };

let invokedTabId = null;
const currentByTab = new Map(); // tabId -> {videoId,title,channel,durationText,paused}
let pitch = { active: false, tabId: null, semitones: 0, pending: false, pendingSemitones: null, error: null };
let lastEnded = { tabId: null, videoId: null, at: 0 };

// The browser stops an idle service worker while the offscreen document keeps
// capturing. Keep this state in session storage so a restarted worker still
// knows about that capture; every event handler waits for `ready` first.
const ready = restoreSession();

async function restoreSession() {
  const saved = await chrome.storage.session.get(["pitch", "currentByTab", "invokedTabId"]);
  if (saved.pitch) pitch = saved.pitch;
  for (const [tabId, state] of saved.currentByTab || []) currentByTab.set(tabId, state);
  invokedTabId ??= saved.invokedTabId ?? null;
  const hasDocument = !!(await chrome.offscreen?.hasDocument());
  if (pitch.active && !hasDocument) {
    pitch = { ...pitch, active: false, tabId: null };
  } else if (!pitch.active && hasDocument) {
    // A leftover capture would make every new one fail.
    await chrome.offscreen.closeDocument();
  }
}

async function saveSession() {
  await chrome.storage.session.set({ pitch, currentByTab: [...currentByTab], invokedTabId });
}

async function loadStore() {
  const data = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...data };
}
async function saveStore(patch) {
  await chrome.storage.local.set(patch);
}

/** Resolved UI language from the stored setting ("auto" detects). */
async function currentLang() {
  return resolveLang((await loadStore()).lang);
}

function isYouTubeUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "www.youtube.com" || host === "youtube.com" || host === "music.youtube.com";
  } catch {
    return false;
  }
}

async function resolveTargetTab() {
  if (invokedTabId != null) {
    try {
      const tab = await chrome.tabs.get(invokedTabId);
      if (tab && isYouTubeUrl(tab.url || "")) return tab;
    } catch { /* tab gone */ }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && isYouTubeUrl(active.url || "")) return active;
  const ytTabs = (await chrome.tabs.query({ url: "https://www.youtube.com/*" }))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (ytTabs.length) return ytTabs[0];
  return active || null;
}

async function buildState() {
  const store = await loadStore();
  const target = await resolveTargetTab();
  const current = target ? currentByTab.get(target.id) || null : null;
  const remembered = current?.videoId ? store.pitchByVideo[current.videoId] : undefined;
  const lang = resolveLang(store.lang);
  return {
    lang,
    langSetting: store.lang || "auto",
    ktvSongs: ktv.songs,
    ktvTotal: ktv.songs.length,
    ktvError: ktv.error ? translateError(lang, ktv.error) : ktv.error,
    currentEntry: store.currentEntry,
    autoNext: store.autoNext,
    history: store.history,
    mainPlaylist: store.mainPlaylist,
    current,
    targetIsYouTube: !!(target && isYouTubeUrl(target.url || "")),
    pitch: {
      supported: !!(chrome.tabCapture?.getMediaStreamId && chrome.offscreen?.createDocument),
      active: pitch.active,
      semitones: pitch.semitones,
      remembered: remembered ?? null,
      pending: pitch.pending,
      vocal: !!store.vocalRemoval,
      vocalStrength: store.vocalStrength ?? 90,
      error: pitch.error ? translateError(lang, pitch.error) : pitch.error,
      onTargetTab: pitch.active && target && pitch.tabId === target.id,
    },
  };
}

async function broadcast() {
  await ready;
  await saveSession();
  try {
    await chrome.runtime.sendMessage({ type: "state-changed", state: await buildState() });
  } catch { /* panel closed */ }
}

// ---------- playback ----------

async function playSong(song) {
  let target = await resolveTargetTab();
  if (!target || !isYouTubeUrl(target.url || "")) {
    target = await chrome.tabs.create({ url: watchUrl(song.videoId), active: true });
    invokedTabId = target.id;
  } else {
    if (pitch.active && pitch.tabId !== target.id) await disablePitch();
    await chrome.tabs.update(target.id, { url: watchUrl(song.videoId), active: true });
    if (target.windowId != null) {
      try { await chrome.windows.update(target.windowId, { focused: true }); } catch { /* noop */ }
    }
  }
  currentByTab.set(target.id, {
    videoId: song.videoId,
    title: song.title || "",
    channel: song.channel || "",
    durationText: song.durationText || "",
    paused: false,
  });
  await applyRememberedPitch(song.videoId);
  await broadcast();
  return { ok: true };
}

async function playNext() {
  return advanceKtv();
}

// Send a message to the YouTube tab's content script. Tabs opened before an
// extension update keep an orphaned content script that no longer answers;
// re-inject content.js once and retry instead of failing.
async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    await new Promise((r) => setTimeout(r, 300));
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function playerCommand(command) {
  const target = await resolveTargetTab();
  if (!target || !isYouTubeUrl(target.url || "")) {
    return { ok: false, error: "errNoYouTubeTab" };
  }
  try {
    await sendToTab(target.id, { type: "player-command", command });
    return { ok: true };
  } catch {
    return { ok: false, error: "errTabUnreachable" };
  }
}

// ---------- pitch / tab capture ----------

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: t(await currentLang(), "offscreenJustification"),
  });
}

async function sendToOffscreen(message) {
  // The offscreen document may still be loading right after creation.
  let lastError;
  for (let i = 0; i < 25; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: "offscreen", ...message });
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw lastError || new Error("offscreen document not responding");
}

async function applyRememberedPitch(videoId) {
  if (!pitch.active || !videoId) return;
  const store = await loadStore();
  const remembered = store.pitchByVideo[videoId];
  const semitones = clampSemitones(remembered ?? 0);
  pitch.semitones = semitones;
  try {
    await sendToOffscreen({ type: "pitch-set", semitones });
  } catch { /* capture may have ended; state broadcast will show it */ }
}

// tabCapture only works for a tab the extension was invoked on (activeTab
// grant). Requesting the stream id must happen before other awaits, and the
// reliable invocation is the toolbar-icon click itself: if the panel's
// enable attempt is refused, we mark pitch.pending and finish the job inside
// the next action.onClicked handler, where the grant is fresh.
async function finishEnablePitch(target, streamIdPromise) {
  const store = await loadStore();
  const current = currentByTab.get(target.id);
  const semitones = clampSemitones(
    pitch.pendingSemitones ??
      (current?.videoId ? store.pitchByVideo[current.videoId] ?? 0 : 0)
  );
  try {
    const streamId = await streamIdPromise;
    await ensureOffscreen();
    const res = await sendToOffscreen({ type: "capture-start", streamId, semitones, vocal: !!store.vocalRemoval, strength: (store.vocalStrength ?? 90) / 100 });
    if (!res?.ok) throw new Error(`ERR_CAPTURE_FAILED:${res?.error || "unknown"}`);
  } catch (err) {
    const msg = String(err?.message || err);
    // Only the missing activeTab grant can be fixed by clicking the icon.
    if (/activeTab|has not been invoked/i.test(msg)) {
      pitch.pending = true;
      pitch.error = null;
      await broadcast();
      return {
        ok: false,
        pending: true,
        error: "errPitchPendingAuth",
      };
    }
    pitch.pending = false;
    pitch.error = msg;
    await broadcast();
    return { ok: false, error: `ERR_PITCH_FAILED:${msg}` };
  }
  pitch = { active: true, tabId: target.id, semitones, pending: false, pendingSemitones: null, error: null };
  await broadcast();
  return { ok: true };
}

// Quick repeated presses share one attempt; a second capture of the same tab
// would be refused.
let enabling = null;
function enablePitch() {
  enabling ??= startPitch().finally(() => { enabling = null; });
  return enabling;
}

async function startPitch() {
  if (!chrome.tabCapture?.getMediaStreamId || !chrome.offscreen?.createDocument) {
    return { ok: false, error: "pitchHintUnsupported" };
  }
  const target = await resolveTargetTab();
  if (!target || !isYouTubeUrl(target.url || "")) {
    return { ok: false, error: "errPitchNeedTab" };
  }
  if (pitch.active && pitch.tabId === target.id) return { ok: true };
  if (pitch.active) await disablePitch();
  // Start the stream-id request immediately, before any other await.
  const streamIdPromise = chrome.tabCapture.getMediaStreamId({ targetTabId: target.id });
  streamIdPromise.catch(() => {}); // handled in finishEnablePitch
  return finishEnablePitch(target, streamIdPromise);
}

async function disablePitch() {
  pitch.pending = false;
  pitch.pendingSemitones = null;
  if (!pitch.active) {
    await broadcast();
    return { ok: true };
  }
  pitch = { active: false, tabId: null, semitones: pitch.semitones, pending: false, pendingSemitones: null, error: null };
  try {
    await sendToOffscreen({ type: "capture-stop" });
  } catch { /* already gone */ }
  try {
    await chrome.offscreen.closeDocument();
  } catch { /* already closed */ }
  await broadcast();
  return { ok: true };
}

async function setPitch(semitonesRaw) {
  const semitones = clampSemitones(semitonesRaw);
  pitch.semitones = semitones;
  if (!pitch.active) pitch.pendingSemitones = semitones;
  const target = await resolveTargetTab();
  const current = target ? currentByTab.get(target.id) : null;
  if (current?.videoId) {
    const store = await loadStore();
    const pitchByVideo = { ...store.pitchByVideo };
    if (semitones === 0) delete pitchByVideo[current.videoId];
    else pitchByVideo[current.videoId] = semitones;
    await saveStore({ pitchByVideo });
  }
  if (pitch.active) {
    try {
      await sendToOffscreen({ type: "pitch-set", semitones });
    } catch { /* ignore */ }
  }
  await broadcast();
  return { ok: true, semitones };
}

// ---------- KTV playlist = the queue ----------
// v6 logic: playback always comes from the account's KTV playlist, in
// order. Requesting a song appends it to that playlist; when a song
// finishes (or is skipped) its entry is removed from the playlist, so the
// playlist itself is the queue and the next song is always the new first
// entry. Entries are identified by setVideoId so duplicate songs are
// handled one occurrence at a time.

let ktv = { songs: [], error: null, fetchedAt: 0 };

async function ytApi(endpoint, payload) {
  const target = await resolveTargetTab();
  if (!target || !isYouTubeUrl(target.url || "")) {
    throw new Error("errOpenYouTubeSignIn");
  }
  let res;
  try {
    res = await sendToTab(target.id, { type: "yt-api", endpoint, payload });
  } catch {
    throw new Error("errTabUnreachable");
  }
  if (!res?.ok) throw new Error(res?.error || "errApiFailed");
  return res.data;
}

async function listAccountPlaylists() {
  const store = await loadStore();
  const target = await resolveTargetTab();
  const current = target ? currentByTab.get(target.id) : null;
  const probeVideoId =
    current?.videoId || ktv.songs[0]?.videoId || store.history[0]?.videoId || null;
  if (probeVideoId) {
    try {
      const data = await ytApi("playlist/get_add_to_playlist", {
        videoIds: [probeVideoId],
        excludeWatchLater: false,
      });
      const playlists = parseAddToPlaylistOptions(data, await currentLang());
      if (playlists.length) return playlists;
    } catch {
      // Fall through to the playlist aggregation browse below.
    }
  }
  const data = await ytApi("browse", { browseId: "FEplaylist_aggregation" });
  return parsePlaylistAggregation(data, await currentLang());
}

async function playlistSongs(playlistId) {
  const data = await ytApi("browse", { browseId: `VL${playlistId}` });
  return parsePlaylistBrowseSongs(data, 500, await currentLang());
}

async function ensureMainPlaylist({ create = false } = {}) {
  const store = await loadStore();
  if (store.mainPlaylist?.playlistId) return { main: store.mainPlaylist, created: false };
  const playlists = await listAccountPlaylists();
  const defaultTitle = t(resolveLang(store.lang), "defaultPlaylistTitle");
  let main = pickMainPlaylist(playlists, defaultTitle);
  let created = false;
  if (!main && create) {
    const data = await ytApi("playlist/create", {
      title: defaultTitle,
      privacyStatus: "PRIVATE",
      videoIds: [],
    });
    if (!data?.playlistId) throw new Error("errCreatePlaylistNoId");
    main = { playlistId: data.playlistId, title: defaultTitle };
    created = true;
  }
  if (main) {
    await saveStore({ mainPlaylist: { playlistId: main.playlistId, title: main.title } });
  }
  return { main, created, playlists };
}

async function refreshKtv() {
  try {
    const { main } = await ensureMainPlaylist();
    if (!main) {
      ktv = { songs: [], error: "errNoKtvPlaylist", fetchedAt: Date.now() };
      return ktv;
    }
    const store = await loadStore();
    const played = new Set(store.playedSetVideoIds || []);
    const songs = (await playlistSongs(main.playlistId))
      .filter((s) => !s.setVideoId || !played.has(s.setVideoId));
    ktv = { songs, error: null, fetchedAt: Date.now() };
  } catch (err) {
    ktv = { ...ktv, error: String(err?.message || err), fetchedAt: Date.now() };
  }
  await broadcast();
  return ktv;
}

// YouTube playlist edits can take a moment to show up in a re-read; reload
// until the expected number of songs is visible (or give up after ~3s).
async function refreshKtvUntil(minTotal) {
  await refreshKtv();
  for (let i = 0; i < 4 && ktv.songs.length < minTotal; i++) {
    await new Promise((r) => setTimeout(r, 700));
    await refreshKtv();
  }
  return ktv;
}

async function refreshKtvIfStale(maxAgeMs = 30000) {
  if (Date.now() - ktv.fetchedAt > maxAgeMs) await refreshKtv();
}

async function editKtv(actions) {
  const { main } = await ensureMainPlaylist({ create: true });
  return ytApi("browse/edit_playlist", { playlistId: main.playlistId, actions });
}

async function removeKtvEntry(entry) {
  if (!entry) return;
  const store = await loadStore();
  if (entry.setVideoId) {
    const playedSetVideoIds = [entry.setVideoId, ...(store.playedSetVideoIds || [])]
      .filter((id, i, arr) => arr.indexOf(id) === i)
      .slice(0, 200);
    await saveStore({ playedSetVideoIds });
  }
  const action = entry.setVideoId
    ? { action: "ACTION_REMOVE_VIDEO", setVideoId: entry.setVideoId }
    : { action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: entry.videoId };
  await editKtv([action]);
}

async function playKtvEntry(entry) {
  await saveStore({ currentEntry: { setVideoId: entry.setVideoId || "", videoId: entry.videoId } });
  return playSong(entry);
}

function currentKtvEntry(store, current) {
  const songs = ktv.songs;
  if (store.currentEntry?.setVideoId) {
    const bySetId = songs.find((s) => s.setVideoId === store.currentEntry.setVideoId);
    if (bySetId) return bySetId;
  }
  if (current?.videoId) {
    return songs.find((s) => s.videoId === current.videoId) || null;
  }
  return null;
}

/**
 * Finish the current song: remove its entry from the KTV playlist and play
 * the new first entry. With nothing playing yet, just starts the first song.
 */
async function advanceKtv() {
  await refreshKtv();
  const store = await loadStore();
  const target = await resolveTargetTab();
  const current = target ? currentByTab.get(target.id) : null;
  const entry = currentKtvEntry(store, current);
  if (entry) {
    try {
      await removeKtvEntry(entry);
    } catch (err) {
      // Already marked as played locally, so it will not replay.
      ktv.error = `ERR_REMOVE_PLAYED_FAILED:${err.message || err}`;
    }
    await refreshKtv();
  }
  const next = ktv.songs[0];
  if (!next) {
    await saveStore({ currentEntry: null });
    await broadcast();
    return { ok: false, error: "errQueueEmpty" };
  }
  return playKtvEntry(next);
}

async function addSongToKtv(song, position = "end") {
  if (!song?.videoId) return { ok: false, error: "errSongNotFound" };
  await ensureMainPlaylist({ create: true });
  const beforeIds = new Set(ktv.songs.map((s) => s.setVideoId));
  const wasEmpty = ktv.songs.length === 0;
  const beforeTotal = ktv.songs.length;
  await editKtv([{ action: "ACTION_ADD_VIDEO", addedVideoId: song.videoId }]);
  await refreshKtvUntil(beforeTotal + 1);

  let moved = false;
  if (position === "front" && ktv.songs.length > 1) {
    const added = [...ktv.songs].reverse()
      .find((s) => s.videoId === song.videoId && !beforeIds.has(s.setVideoId));
    const second = ktv.songs[1];
    if (added?.setVideoId && second?.setVideoId && added.setVideoId !== second.setVideoId) {
      try {
        await editKtv([{
          action: "ACTION_MOVE_VIDEO_BEFORE",
          setVideoId: added.setVideoId,
          movedSetVideoIdSuccessor: second.setVideoId,
        }]);
        moved = true;
        await refreshKtv();
      } catch {
        // Keep the song at the end; reported via moved:false.
      }
    }
  }

  if (wasEmpty && ktv.songs.length) {
    await playKtvEntry(ktv.songs[0]);
  } else {
    await broadcast();
  }
  const positionInList = ktv.songs.findIndex((s) => s.videoId === song.videoId) + 1;
  return { ok: true, total: ktv.songs.length, moved, positionInList };
}

async function addSongsToKtv(songs) {
  await ensureMainPlaylist({ create: true });
  await refreshKtv();
  const wasEmpty = ktv.songs.length === 0;
  const existing = new Set(ktv.songs.map((s) => s.videoId));
  const toAdd = [];
  const seen = new Set();
  for (const song of songs || []) {
    if (song?.videoId && !existing.has(song.videoId) && !seen.has(song.videoId)) {
      seen.add(song.videoId);
      toAdd.push(song);
    }
  }
  const beforeTotal = ktv.songs.length;
  if (toAdd.length) {
    await editKtv(toAdd.map((song) => ({ action: "ACTION_ADD_VIDEO", addedVideoId: song.videoId })));
  }
  await refreshKtvUntil(beforeTotal + toAdd.length);
  if (wasEmpty && ktv.songs.length) await playKtvEntry(ktv.songs[0]);
  return {
    ok: true,
    added: toAdd.length,
    skipped: (songs || []).length - toAdd.length,
    total: ktv.songs.length,
  };
}

// ---------- events from content script / offscreen ----------

async function onPlayerState(tabId, state) {
  const prev = currentByTab.get(tabId);
  currentByTab.set(tabId, state);
  if (state.videoId && state.videoId !== prev?.videoId) {
    if (pitch.active && pitch.tabId === tabId) {
      await applyRememberedPitch(state.videoId);
    }
    if (state.title) {
      const store = await loadStore();
      const history = [
        { videoId: state.videoId, title: state.title, channel: state.channel || "", durationText: state.durationText || "" },
        ...store.history.filter((h) => h.videoId !== state.videoId),
      ].slice(0, 20);
      await saveStore({ history });
    }
  }
  await broadcast();
}

async function onPlayerEnded(tabId, videoId) {
  const now = Date.now();
  if (lastEnded.tabId === tabId && lastEnded.videoId === videoId && now - lastEnded.at < 8000) return;
  lastEnded = { tabId, videoId, at: now };
  const store = await loadStore();
  if (store.autoNext) {
    invokedTabId = tabId;
    await advanceKtv();
  } else {
    await broadcast();
  }
}

// ---------- wiring ----------

chrome.action.onClicked.addListener((tab) => {
  invokedTabId = tab.id;
  // If the panel asked to enable pitch and was refused for lack of the
  // activeTab grant, this click is the invocation Chrome wants: request the
  // stream id synchronously, before any await can close the window.
  const shouldCapture = pitch.pending && !pitch.active && isYouTubeUrl(tab.url || "")
    && !!chrome.tabCapture?.getMediaStreamId;
  let streamIdPromise = shouldCapture
    ? chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })
    : null;
  if (streamIdPromise) streamIdPromise.catch(() => {}); // handled below
  (async () => {
    let panelOpened = false;
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
      panelOpened = true;
    } catch { /* no sidePanel API (e.g. Android Chromium forks) or already open */ }
    if (!panelOpened && !chrome.sidePanel?.open) {
      // Tablet compat: open the panel as a full tab, reusing it if present.
      const panelUrl = chrome.runtime.getURL("sidepanel.html");
      const existing = await chrome.tabs.query({ url: panelUrl }).catch(() => []);
      if (existing?.length) {
        await chrome.tabs.update(existing[0].id, { active: true }).catch(() => {});
      } else {
        await chrome.tabs.create({ url: panelUrl, active: true }).catch(() => {});
      }
    }
    // A worker started by this very click learns about the pending request here.
    await ready;
    if (!streamIdPromise && pitch.pending && !pitch.active && isYouTubeUrl(tab.url || "")) {
      streamIdPromise = chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    }
    if (streamIdPromise) await finishEnablePitch(tab, streamIdPromise);
    await broadcast();
  })();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  currentByTab.delete(tabId);
  if (pitch.active && pitch.tabId === tabId) await disablePitch();
  if (invokedTabId === tabId) invokedTabId = null;
  await saveSession();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  await ready;
  if (pitch.active && pitch.tabId === tabId && changeInfo.url && !isYouTubeUrl(changeInfo.url)) {
    await disablePitch();
  }
});

chrome.tabs.onActivated.addListener(() => { broadcast(); });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === "offscreen") return false;
  (async () => {
    // Translate internal error codes/keys into the UI language on the way out.
    const lang = await currentLang().catch(() => "zh_TW");
    const respond = (obj) => {
      if (obj && typeof obj.error === "string" && obj.error) {
        obj = { ...obj, error: translateError(lang, obj.error) };
      }
      sendResponse(obj);
    };
    try {
      await ready;
      switch (message.type) {
        case "get-state":
          await refreshKtvIfStale();
          respond({ ok: true, state: await buildState() });
          break;
        case "ktv-refresh":
          await refreshKtv();
          respond({ ok: true, state: await buildState() });
          break;
        case "set-auto-next":
          await saveStore({ autoNext: !!message.value });
          await broadcast();
          respond({ ok: true });
          break;
        case "set-lang": {
          const value = ["auto", "zh_TW", "en", "zh_CN"].includes(message.value)
            ? message.value : "auto";
          await saveStore({ lang: value });
          await broadcast();
          respond({ ok: true, state: await buildState() });
          break;
        }
        case "queue-add":
          respond(await addSongToKtv(message.song, message.position || "end"));
          break;
        case "queue-add-many":
          respond(await addSongsToKtv(message.songs || []));
          break;
        case "ktv-remove": {
          await refreshKtv();
          const entry = ktv.songs.find((s) => s.setVideoId === message.setVideoId)
            || ktv.songs[message.index];
          if (!entry) { respond({ ok: false, error: "errSongNotFoundUpdated" }); break; }
          const store = await loadStore();
          const isCurrent = store.currentEntry?.setVideoId === entry.setVideoId;
          await removeKtvEntry(entry);
          await refreshKtv();
          if (isCurrent) {
            await saveStore({ currentEntry: null });
            if (ktv.songs.length) await playKtvEntry(ktv.songs[0]);
            else await broadcast();
          }
          respond({ ok: true, total: ktv.songs.length });
          break;
        }
        case "ktv-move-front": {
          // 插播: move this entry to second place (plays next).
          await refreshKtv();
          const entry = ktv.songs.find((s) => s.setVideoId === message.setVideoId)
            || ktv.songs[message.index];
          const second = ktv.songs[1];
          if (!entry || !second || entry.setVideoId === second.setVideoId) {
            respond({ ok: true, moved: false });
            break;
          }
          await editKtv([{
            action: "ACTION_MOVE_VIDEO_BEFORE",
            setVideoId: entry.setVideoId,
            movedSetVideoIdSuccessor: second.setVideoId,
          }]);
          await refreshKtv();
          respond({ ok: true, moved: true });
          break;
        }
        case "ktv-clear": {
          await refreshKtv();
          const entries = ktv.songs.filter((s) => s.setVideoId);
          if (entries.length) {
            const store = await loadStore();
            const playedSetVideoIds = [
              ...entries.map((s) => s.setVideoId),
              ...(store.playedSetVideoIds || []),
            ].filter((id, i, arr) => arr.indexOf(id) === i).slice(0, 200);
            await saveStore({ playedSetVideoIds, currentEntry: null });
            await editKtv(entries.map((s) => ({ action: "ACTION_REMOVE_VIDEO", setVideoId: s.setVideoId })));
          }
          await refreshKtv();
          respond({ ok: true, total: ktv.songs.length });
          break;
        }
        case "play-next":
          respond(await playNext());
          break;
        case "yt-playlists": {
          const playlists = await listAccountPlaylists();
          respond({ ok: true, playlists });
          break;
        }
        case "yt-main-check": {
          const { main, playlists } = await ensureMainPlaylist();
          if (main) await refreshKtv();
          respond({
            ok: true,
            mainPlaylist: main,
            needsCreate: !main,
            total: ktv.songs.length,
            playlists,
          });
          break;
        }
        case "yt-main-ensure": {
          const { main, created, playlists } = await ensureMainPlaylist({ create: true });
          await refreshKtv();
          respond({ ok: true, mainPlaylist: main, created, total: ktv.songs.length, playlists });
          break;
        }
        case "yt-copy-to-ktv": {
          const songs = await playlistSongs(message.playlistId);
          if (!songs.length) {
            respond({ ok: false, error: "errPlaylistNoSongs" });
            break;
          }
          respond(await addSongsToKtv(songs));
          break;
        }
        case "player-command":
          respond(await playerCommand(message.command));
          break;
        case "pitch-enable":
          respond(await enablePitch());
          break;
        case "pitch-disable":
          respond(await disablePitch());
          break;
        case "pitch-set":
          respond(await setPitch(message.semitones));
          break;
        case "vocal-toggle": {
          const store = await loadStore();
          // After an extension reload/update the tab capture is gone but
          // vocalRemoval stays on in storage; clicking then must re-start
          // capture, not flip the setting off.
          if (store.vocalRemoval && !pitch.active) {
            respond({ ...(await enablePitch()), vocal: true });
            break;
          }
          const vocal = !store.vocalRemoval;
          await saveStore({ vocalRemoval: vocal });
          if (pitch.active) {
            await sendToOffscreen({ type: "vocal-set", vocal, strength: (store.vocalStrength ?? 90) / 100 }).catch(() => {});
            await broadcast();
            respond({ ok: true, vocal });
          } else if (vocal) {
            // Vocal removal rides the same tab capture as pitch shifting.
            respond({ ...(await enablePitch()), vocal });
          } else {
            await broadcast();
            respond({ ok: true, vocal });
          }
          break;
        }
        case "vocal-strength": {
          const value = Math.min(100, Math.max(0, Math.round(message.value ?? 90)));
          // Dragging the slider is itself the intent: >0 turns vocal
          // removal on (starting capture if needed), 0 turns it off.
          await saveStore({ vocalStrength: value, vocalRemoval: value > 0 });
          if (pitch.active) {
            await sendToOffscreen({
              type: "vocal-set", vocal: value > 0, strength: value / 100,
            }).catch(() => {});
            await broadcast();
            respond({ ok: true, value });
          } else if (value > 0 && !pitch.pending) {
            respond({ ...(await enablePitch()), value });
          } else {
            await broadcast();
            respond({ ok: true, value });
          }
          break;
        }
        case "player-state":
          if (sender.tab?.id != null) await onPlayerState(sender.tab.id, message.state);
          respond({ ok: true });
          break;
        case "player-ended":
          if (sender.tab?.id != null) await onPlayerEnded(sender.tab.id, message.videoId);
          respond({ ok: true });
          break;
        case "capture-ended":
          pitch = { active: false, tabId: null, semitones: pitch.semitones, pending: false, pendingSemitones: null, error: null };
          await broadcast();
          respond({ ok: true });
          break;
        default:
          respond({ ok: false, error: "unknown message" });
      }
    } catch (err) {
      respond({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true; // async response
});
