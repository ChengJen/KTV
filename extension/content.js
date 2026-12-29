// Guard against double injection when the service worker re-injects
// this script into a tab opened before an extension update.
if (!window.__ktvPointSongInjected) {
window.__ktvPointSongInjected = true;

// Runs on youtube.com: reports player state and executes play/pause/restart.
(() => {
  let lastVideoId = null;
  let lastReportKey = "";
  let boundVideo = null;
  let pollTimer = null;

  // After an extension update, this copy of the script is orphaned and
  // chrome.runtime calls throw "Extension context invalidated" synchronously.
  // Detect that and go quiet instead of erroring every second.
  function contextAlive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }
  function safeSend(message) {
    if (!contextAlive()) {
      if (pollTimer) clearInterval(pollTimer);
      return;
    }
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      if (pollTimer) clearInterval(pollTimer);
    }
  }

  function videoIdFromUrl() {
    try {
      return new URL(location.href).searchParams.get("v");
    } catch {
      return null;
    }
  }

  function formatDuration(seconds) {
    if (!isFinite(seconds) || seconds <= 0) return "";
    const s = Math.round(seconds);
    const m = Math.floor(s / 60);
    const r = String(s % 60).padStart(2, "0");
    return `${m}:${r}`;
  }

  function readState() {
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    const videoId = videoIdFromUrl();
    const title = document.title.replace(/\s*-\s*YouTube\s*$/, "").trim();
    const channelEl =
      document.querySelector("#owner #channel-name a") ||
      document.querySelector("ytd-video-owner-renderer #channel-name a") ||
      document.querySelector("#upload-info #channel-name a");
    return {
      videoId,
      title: videoId ? title : "",
      channel: channelEl ? channelEl.textContent.trim() : "",
      durationText: video ? formatDuration(video.duration) : "",
      paused: video ? video.paused : true,
    };
  }

  function report(force = false) {
    const state = readState();
    const key = [state.videoId, state.title, state.channel, state.durationText, state.paused].join("|");
    if (!force && key === lastReportKey) return;
    lastReportKey = key;
    lastVideoId = state.videoId;
    safeSend({ type: "player-state", state });
  }

  function bindVideo() {
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (!video || video === boundVideo) return;
    boundVideo = video;
    video.addEventListener("play", () => report(true));
    video.addEventListener("pause", () => report(true));
    video.addEventListener("loadedmetadata", () => report(true));
    video.addEventListener("ended", () => {
      safeSend({ type: "player-ended", videoId: videoIdFromUrl() });
      report(true);
    });
  }

  // YouTube is an SPA: poll lightly for navigation / player swaps.
  pollTimer = setInterval(() => {
    if (!contextAlive()) {
      clearInterval(pollTimer);
      return;
    }
    bindVideo();
    if (videoIdFromUrl() !== lastVideoId) report(true);
    else report(false);
  }, 1000);

  document.addEventListener("yt-navigate-finish", () => {
    bindVideo();
    setTimeout(() => report(true), 600);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "player-command") return false;
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (!video) {
      sendResponse({ ok: false, error: "no video element" });
      return false;
    }
    if (message.command === "toggle") {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    } else if (message.command === "play") {
      video.play().catch(() => {});
    } else if (message.command === "pause") {
      video.pause();
    } else if (message.command === "restart") {
      video.currentTime = 0;
      video.play().catch(() => {});
    }
    setTimeout(() => report(true), 300);
    sendResponse({ ok: true });
    return false;
  });

  bindVideo();
  report(true);
})();

// ---------- YouTube account playlist API (Innertube, same-origin) ----------
// Runs in the youtube.com page so the signed-in session cookies apply.
// The SAPISID cookie is readable from document.cookie on youtube.com and is
// only used locally to sign the request, the same way the site itself does.
(() => {
  let cachedConfig = null;

  function pageConfig() {
    if (cachedConfig) return cachedConfig;
    let apiKey = "";
    let clientVersion = "";
    let visitorData = "";
    // Which signed-in account (and brand channel) this tab is using.
    let sessionIndex = "";
    let pageId = "";
    for (const script of document.scripts) {
      const text = script.textContent || "";
      if (!apiKey) {
        const m = text.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
        if (m) apiKey = m[1];
      }
      if (!clientVersion) {
        const m = text.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
        if (m) clientVersion = m[1];
      }
      if (!visitorData) {
        const m = text.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
        if (m) visitorData = m[1];
      }
      if (!sessionIndex) {
        const m = text.match(/"SESSION_INDEX"\s*:\s*"?(\d+)/);
        if (m) sessionIndex = m[1];
      }
      if (!pageId) {
        const m = text.match(/"DELEGATED_SESSION_ID"\s*:\s*"([^"]+)"/);
        if (m) pageId = m[1];
      }
    }
    cachedConfig = {
      apiKey,
      clientVersion: clientVersion || "2.20250101.00.00",
      visitorData,
      sessionIndex: sessionIndex || "0",
      pageId,
    };
    return cachedConfig;
  }

  function cookieValue(name) {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  }

  async function sha1Hex(text) {
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function authorizationHeader() {
    const ts = Math.floor(Date.now() / 1000);
    const firstParty = cookieValue("__Secure-1PAPISID");
    const thirdParty = cookieValue("__Secure-3PAPISID");
    const variants = [
      // YouTube answers 401 without this part, but the SAPISID cookie can be
      // missing while signed in. The __Secure- cookies hold the same value.
      [cookieValue("SAPISID") || firstParty || thirdParty, "SAPISIDHASH"],
      [firstParty, "SAPISID1PHASH"],
      [thirdParty, "SAPISID3PHASH"],
    ];
    const parts = [];
    for (const [value, scheme] of variants) {
      if (value) {
        parts.push(`${scheme} ${ts}_${await sha1Hex(`${ts} ${value} https://www.youtube.com`)}`);
      }
    }
    return parts.join(" ");
  }

  async function ytApi(endpoint, payload) {
    const { apiKey, clientVersion, visitorData, sessionIndex, pageId } = pageConfig();
    if (!apiKey) throw new Error("ERR_PAGE_CONFIG");
    const authorization = await authorizationHeader();
    if (!authorization) {
      throw new Error("ERR_NOT_SIGNED_IN");
    }
    const context = {
      client: {
        clientName: "WEB",
        clientVersion,
        hl: "zh-TW",
        gl: "TW",
        ...(visitorData ? { visitorData } : {}),
      },
    };
    const res = await fetch(
      `https://www.youtube.com/youtubei/v1/${endpoint}?key=${apiKey}&prettyPrint=false`,
      {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Authorization: authorization,
          "X-Origin": "https://www.youtube.com",
          "X-Goog-AuthUser": sessionIndex,
          ...(pageId ? { "X-Goog-PageId": pageId } : {}),
        },
        body: JSON.stringify({ context, ...payload }),
      }
    );
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* keep null */ }
    if (!res.ok) {
      const detail = data?.error?.message || text.slice(0, 160);
      throw new Error(`ERR_API:${endpoint}:${res.status}:${detail}`);
    }
    return data;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "yt-api") return false;
    ytApi(message.endpoint, message.payload || {})
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  });
})();

}
