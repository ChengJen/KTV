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

const $ = (id) => document.getElementById(id);
let state = null;
let toastTimer = null;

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

  $("autoNext").checked = !!state.autoNext;

  const top = state.ktvSongs || [];
  const total = state.ktvTotal || 0;
  $("queueCount").textContent = total ? `（共 ${total} 首）` : "";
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
        <div class="song-meta">${song.setVideoId && song.setVideoId === currentSetId ? "▶ 正在播放" : esc(songMeta(song))}</div>
      </div>
      ${i > 1 ? `<button class="icon-btn" data-action="ktv-front" data-setid="${esc(song.setVideoId)}" data-index="${i}" title="插播到第 2 首">⤒ 插播</button>` : ""}
      <button class="icon-btn" data-action="ktv-remove" data-setid="${esc(song.setVideoId)}" data-index="${i}" title="從 KTV 清單刪除">✕</button>
    </li>`).join("");
  listEl.scrollTop = keepScroll;

  const current = state.current;
  $("nowTitle").textContent = current?.title || (state.targetIsYouTube ? "YouTube 分頁尚未播放影片" : "尚未播放（請先打開 YouTube）");
  $("nowMeta").textContent = current ? songMeta(current) : "";
  $("togglePlay").textContent = current?.paused ? "▶ 播放" : "⏸ 暫停";

  const pitch = state.pitch || { active: false, semitones: 0, remembered: null };
  const shown = pitch.active ? pitch.semitones : (pitch.remembered ?? 0);
  $("pitchValue").textContent = formatSemitones(shown);
  const toggle = $("pitchToggle");
  toggle.textContent = pitch.active
    ? "♪ 升降調已啟用（按此關閉）"
    : pitch.pending
      ? "♪ 等待授權：請點工具列麥克風圖示"
      : "♪ 升降調未啟用（按此啟用）";
  toggle.classList.toggle("on", !!pitch.active || !!pitch.pending);
  const vocalBtn = $("vocalToggle");
  vocalBtn.textContent = pitch.vocal
    ? "🎙 去人聲已啟用（按此關閉）"
    : "🎙 去人聲未啟用（實驗，按此啟用）";
  vocalBtn.classList.toggle("on", !!pitch.vocal);
  const strength = pitch.vocalStrength ?? 90;
  if (document.activeElement !== $("vocalStrength")) $("vocalStrength").value = strength;
  $("vocalStrengthValue").textContent = `${strength}%`;
  $("pitchHint").textContent = pitch.pending && !pitch.active
    ? "Chrome 需要你親手點一次工具列的「KTV 點歌台」麥克風圖示授權擷取這個分頁的聲音，點完升降調自動啟用。"
    : pitch.active
    ? (shown === 0
        ? "升降調已啟用，目前原調，按 ＋ / − 直接升降半音。"
        : `目前調性 ${formatSemitones(shown)}，按 ＋ / − 直接改變音高，適合的調性已記住，下次自動套用。`)
    : (pitch.remembered
        ? `這首歌記住的調性是 ${formatSemitones(pitch.remembered)}，啟用升降調後自動套用。`
        : "啟用後按 ＋ / − 直接升降半音，不改變速度；每首歌的調性會記住，下次自動套用。");

  const history = state.history || [];
  $("historyCard").hidden = !history.length;
  $("historyList").innerHTML = history.map((song) => `
    <li>
      <div class="song-main">
        <div class="song-title" title="${esc(song.title)}">${esc(song.title)}</div>
        <div class="song-meta">${esc(songMeta(song))}</div>
      </div>
      <button class="icon-btn" data-action="history-queue" data-video="${esc(song.videoId)}" title="加入 KTV 清單">＋點歌</button>
    </li>`).join("");

  $("ensureMain").style.display = state.mainPlaylist ? "none" : "";
  $("mainPlaylistStatus").textContent = state.mainPlaylist
    ? `KTV 清單：「${state.mainPlaylist.title}」· 共 ${total} 首（播完自動刪除）`
    : "KTV 清單：尚未連結";
  renderYtPlaylists();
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
        <div class="song-meta">${p.playlistId === mainId ? "KTV 清單（正在播這份）" : "YouTube 播放清單"}</div>
      </div>
      ${p.playlistId === mainId ? "" : `<button class="icon-btn" data-action="yt-copy" data-id="${esc(p.playlistId)}" data-title="${esc(p.title)}" title="整份複製到 KTV 清單">複製到 KTV</button>`}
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

$("autoNext").addEventListener("change", (e) => {
  send({ type: "set-auto-next", value: e.target.checked });
});
$("clearQueue").addEventListener("click", async () => {
  if (!confirm("清空 KTV 清單裡所有歌曲？")) return;
  const res = await send({ type: "ktv-clear" });
  if (res?.ok) toast("KTV 清單已清空。");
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
    if (res?.ok) toast(`已從 KTV 清單刪除（剩 ${res.total} 首）。`);
  } else if (action === "ktv-front") {
    const res = await send({ type: "ktv-move-front", setVideoId: setid, index: Number(index) });
    if (res?.ok) toast(res.moved ? "已插播到第 2 首，下一首就唱。" : "這首已經在前面了。");
  } else if (action === "history-queue") {
    const song = (state?.history || []).find((h) => h.videoId === video);
    if (!song) return;
    const res = await send({ type: "queue-add", song });
    if (res?.ok) toast(`已加入 KTV 清單（共 ${res.total} 首）`);
  } else if (action === "yt-copy") {
    toast(`複製「${title}」到 KTV 清單中…`);
    const res = await send({ type: "yt-copy-to-ktv", playlistId: id });
    if (res?.ok) {
      // Auto-reload both lists so the top five and counts are current.
      await send({ type: "ktv-refresh" });
      const lists = await send({ type: "yt-playlists" });
      if (lists?.ok) ytPlaylistsCache = lists.playlists;
      await refresh();
      renderYtPlaylists();
      toast(`「${title}」已複製：新增 ${res.added} 首、跳過已有 ${res.skipped} 首，KTV 清單共 ${res.total} 首，歌單已重新載入。`);
    }
  }
});

// ---------- KTV playlist linking / account playlists ----------

$("ensureMain").addEventListener("click", async () => {
  toast("連結 KTV 清單中…");
  const res = await send({ type: "yt-main-ensure" });
  if (res?.ok) {
    if (res.playlists) ytPlaylistsCache = res.playlists;
    toast(res.created
      ? `已在你的 YouTube 建立私人播放清單「${res.mainPlaylist.title}」。`
      : `KTV 清單已連結「${res.mainPlaylist.title}」，共 ${res.total} 首。`);
    await refresh();
  }
});

$("loadYtPlaylists").addEventListener("click", async () => {
  if (ytListVisible) {
    ytListVisible = false;
    renderYtPlaylists();
    return;
  }
  toast("讀取你的 YouTube 播放清單中…");
  const res = await send({ type: "yt-playlists" });
  if (res?.ok) {
    ytPlaylistsCache = res.playlists;
    ytListVisible = true;
    renderYtPlaylists();
    toast(res.playlists.length
      ? `找到 ${res.playlists.length} 份播放清單，可整份複製到 KTV 清單。再按一次按鈕可關閉列表。`
      : "帳號裡還沒有播放清單。");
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
  if (res?.ok) toast(res.vocal
    ? "去人聲已啟用（實驗）：中央人聲會被抵消，低音也會變薄。原曲效果依混音而定，KTV 伴奏不用開。"
    : "去人聲已關閉。");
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
    toast("升降調已關閉，回到原調播放。");
  } else if (await ensurePitchActive()) {
    toast("升降調已啟用。");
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
  $("results").innerHTML = results.map((song, i) => `
    <li>
      ${song.thumbnail ? `<img class="thumb" src="${esc(song.thumbnail)}" alt="">` : ""}
      <div class="song-main">
        <div class="song-title" title="${esc(song.title)}">${esc(song.title)}</div>
        <div class="song-meta">${esc(songMeta(song))}</div>
      </div>
      <button class="icon-btn" data-result="${i}" data-mode="queue">＋點歌</button>
      <button class="icon-btn" data-result="${i}" data-mode="front" title="插播到第 2 首">⤒ 插播</button>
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
      ? (res.moved ? `已插播到第 2 首：${song.title}` : `已加入 KTV 清單（共 ${res.total} 首）：${song.title}`)
      : `已點歌，KTV 清單共 ${res.total} 首：${song.title}`);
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
    $("searchStatus").textContent = "讀取播放清單中…";
    try {
      const res = await fetch(
        `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
        { credentials: "include", headers: { "Accept-Language": "zh-TW,zh;q=0.9" } }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const songs = parsePlaylistHtml(await res.text());
      if (!songs.length) {
        $("searchStatus").textContent =
          "讀不到這份播放清單（私人清單或 YouTube 暫時擋下查詢）。";
        return;
      }
      const added = await send({ type: "queue-add-many", songs });
      if (added?.ok) {
        $("searchStatus").textContent =
          `已複製播放清單到 KTV 清單：新增 ${added.added} 首、跳過 ${added.skipped} 首（共 ${added.total} 首）。`;
        $("searchInput").value = "";
      }
    } catch (err) {
      $("searchStatus").textContent = `播放清單匯入失敗（${err.message}）。`;
    }
    return;
  }

  const videoId = extractVideoId(raw);
  if (videoId) {
    const song = await songFromUrl(videoId);
    const res = await send({ type: "queue-add", song });
    if (res?.ok) {
      toast(`已加入 KTV 清單（共 ${res.total} 首）：${song.title}`);
      $("searchInput").value = "";
    }
    return;
  }

  const query = buildSearchQuery(raw, $("ktvOnly").checked);
  $("searchStatus").textContent = `搜尋「${query}」中…`;
  renderResults([]);
  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      { credentials: "include", headers: { "Accept-Language": "zh-TW,zh;q=0.9" } }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const results = parseSearchHtml(html, 20);
    if (!results.length) {
      $("searchStatus").textContent =
        "搜尋不到結果（YouTube 可能暫時擋下查詢）。可以換關鍵字，或直接貼影片網址點歌。";
      return;
    }
    $("searchStatus").textContent = `找到 ${results.length} 首，點「＋點歌」加入佇列。`;
    renderResults(results);
  } catch (err) {
    $("searchStatus").textContent =
      `搜尋失敗（${err.message}）。可以先在 YouTube 找到影片，再把網址貼到上面點歌。`;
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
    toast(`KTV 清單已連結「${check.mainPlaylist.title}」，共 ${check.total} 首。`);
    await refresh();
    return;
  }
  if (check.needsCreate && confirm("還沒有 KTV 播放清單，要在你的 YouTube 建立一份私人「KTV歌單」嗎？\n之後點歌會加進這份清單，播完自動刪除。")) {
    const res = await send({ type: "yt-main-ensure" });
    if (res?.ok) toast(`已建立 KTV 清單「${res.mainPlaylist.title}」，開始點歌吧。`);
    await refresh();
  }
})();
