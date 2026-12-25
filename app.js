const form = document.querySelector("#url-form");
const input = document.querySelector("#url-input");
const analyzeButton = document.querySelector("#analyze-button");
const statusMessage = document.querySelector("#status-message");
const retryPlaybackButton = document.querySelector("#retry-playback");
const videoList = document.querySelector("#video-list");
const resultCount = document.querySelector("#result-count");
const sourceLabel = document.querySelector("#source-label");
const videoPlayer = document.querySelector("#video-player");
const drivePlayer = document.querySelector("#drive-player");
const playerPlaceholder = document.querySelector("#player-placeholder");
const playerState = document.querySelector("#player-state");
const playerFormat = document.querySelector("#player-format");
const nowPlaying = document.querySelector("#now-playing");

const directVideoExtensions = new Set(["mp4", "webm", "ogv", "mov", "m4v"]);
const mediaExtensions = new Set([...directVideoExtensions, "m3u8"]);
let foundVideos = [];
let currentRequest;
let currentVideo;
let currentVideoIndex = -1;
let playbackAttemptId = 0;
let playbackRetryCount = 0;
let playbackRetryTimer;
let playbackFailureHandled = false;
let hlsPlayer;

form.addEventListener("submit", (event) => {
  event.preventDefault();
  findVideos(input.value);
});

videoList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  const video = foundVideos[Number(button.dataset.index)];
  if (!video) return;

  if (button.dataset.action === "play") {
    playVideo(video, Number(button.dataset.index));
  }
});

retryPlaybackButton.addEventListener("click", () => {
  if (currentVideo) playVideo(currentVideo, currentVideoIndex);
});

videoPlayer.addEventListener("playing", () => {
  clearPlaybackRetry();
  playbackRetryCount = 0;
  playbackFailureHandled = false;
  retryPlaybackButton.hidden = true;
  clearStatus();
  setPlayerState("กำลังเล่น", true);
});

videoPlayer.addEventListener("pause", () => {
  if (videoPlayer.currentSrc) setPlayerState("หยุดชั่วคราว");
});

videoPlayer.addEventListener("error", () => {
  if (!videoPlayer.currentSrc) return;
  handlePlaybackError();
});

async function findVideos(rawUrl) {
  const normalized = normalizeInputUrl(rawUrl);
  const pageUrl = normalized.url;
  if (!pageUrl) {
    showStatus("URL ไม่ถูกต้อง ลองใส่โดเมน เช่น example.com หรือ URL ที่ขึ้นต้นด้วย http:// หรือ https://", true);
    input.focus();
    return;
  }

  input.value = pageUrl.href;
  const report = (message, isError = false) => {
    const correctionNote = normalized.corrections.length
      ? `แก้ URL อัตโนมัติแล้ว (${normalized.corrections.join(", ")}) — `
      : "";
    showStatus(`${correctionNote}${message}`, isError);
  };

  if (currentRequest) currentRequest.abort();
  currentRequest = new AbortController();
  const request = currentRequest;
  const timeoutId = window.setTimeout(() => request.abort(), 12000);

  setLoading(true);
  clearStatus();
  clearResults();
  sourceLabel.textContent = pageUrl.hostname;

  try {
    const driveVideo = getGoogleDriveVideo(pageUrl);
    if (driveVideo) {
      showResults([driveVideo]);
      report("ตรวจพบลิงก์ Google Drive เลือกเล่นวิดีโอได้เลย (ไฟล์ต้องอนุญาตให้ทุกคนที่มีลิงก์ดูได้)");
      return;
    }

    if (isGooglePhotosUrl(pageUrl)) {
      showResults([]);
      report("ลิงก์ Google Photos เป็นลิงก์แชร์ ไม่ใช่ URL ไฟล์วิดีโอโดยตรง จึงยังเล่นใน Stream Lens ไม่ได้ หากต้องการเล่นที่นี่ ให้นำวิดีโอไปไว้ใน Google Drive แล้วตั้งค่าเป็น ‘ทุกคนที่มีลิงก์’ หรือใช้การเชื่อมต่อ Google Photos API ซึ่งต้องเข้าสู่ระบบและอนุญาตสิทธิ์", true);
      return;
    }

    const directVideo = getDirectVideo(pageUrl);
    if (directVideo) {
      showResults([directVideo]);
      report("พบลิงก์วิดีโอโดยตรง เลือกปุ่มเล่นเพื่อดูตัวอย่าง");
      return;
    }

    const sourcePage = await fetchSourcePage(pageUrl, request.signal);
    const effectivePageUrl = sourcePage.pageUrl;
    const page = new DOMParser().parseFromString(sourcePage.html, "text/html");
    const results = extractVideos(page, effectivePageUrl);

    if (results.length === 0) {
      showResults([]);
      report("ไม่พบลิงก์วิดีโอที่รู้จักในหน้านี้ ลองวาง URL ไฟล์วิดีโอโดยตรง");
      return;
    }

    showResults(results);
    report(`พบวิดีโอ ${results.length} รายการ เลือกเล่นเพื่อดูตัวอย่าง`);
  } catch (error) {
    showResults([]);
    if (error.name === "AbortError") {
      report(
        "ยกเลิกการค้นหาหรือใช้เวลานานเกินไป เว็บไซต์อาจไม่อนุญาตให้อ่านข้อมูลข้ามโดเมน (CORS)",
        true,
      );
    } else {
      report(
        `ค้นหาหน้าเว็บไม่ได้: ${error.message || "การเชื่อมต่อถูกปฏิเสธ"} — ลองใช้ลิงก์วิดีโอโดยตรง`,
        true,
      );
    }
  } finally {
    window.clearTimeout(timeoutId);
    if (currentRequest === request) {
      currentRequest = undefined;
      setLoading(false);
    }
  }
}

async function fetchSourcePage(pageUrl, signal) {
  // เมื่อรันผ่าน server.js จะอ่านหน้าเว็บจากฝั่งเซิร์ฟเวอร์เพื่อลดปัญหา CORS
  // หากนำไฟล์ไปวางบน static hosting ที่ไม่มี API จะลองอ่านจากเบราว์เซอร์ตามเดิม
  if (window.location.protocol !== "file:") {
    try {
      const apiResponse = await fetch(`/api/page?url=${encodeURIComponent(pageUrl.href)}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (apiResponse.status !== 404) {
        const payload = await apiResponse.json().catch(() => ({}));
        if (!apiResponse.ok) {
          throw new Error(payload.error || `เซิร์ฟเวอร์ตอบกลับ ${apiResponse.status}`);
        }
        if (typeof payload.html !== "string" || typeof payload.finalUrl !== "string") {
          throw new Error("เซิร์ฟเวอร์ส่งข้อมูลหน้าเว็บกลับมาไม่ครบ");
        }
        return { html: payload.html, pageUrl: new URL(payload.finalUrl) };
      }
    } catch (error) {
      if (error.name === "AbortError") throw error;
      // TypeError มักเกิดเมื่อใช้ static hosting ที่ไม่มี API endpoint
      if (!(error instanceof TypeError)) throw error;
    }
  }

  const response = await fetch(pageUrl.href, {
    signal,
    headers: { Accept: "text/html,application/xhtml+xml" },
  });
  if (!response.ok) throw new Error(`เว็บไซต์ตอบกลับ ${response.status}`);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
    throw new Error("ลิงก์นี้ไม่ใช่หน้าเว็บ HTML หรือไฟล์วิดีโอที่รองรับ");
  }
  return { html: await response.text(), pageUrl };
}

function normalizeInputUrl(value) {
  let candidate = value.trim();
  const corrections = [];
  if (candidate !== value) corrections.push("ตัดช่องว่างส่วนเกิน");

  if (
    (candidate.startsWith("<") && candidate.endsWith(">")) ||
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1).trim();
    corrections.push("ลบเครื่องหมายครอบ URL");
  }

  if (candidate.startsWith("//")) {
    candidate = `https:${candidate}`;
    corrections.push("เติม https:");
  } else if (/^https?\/\//i.test(candidate)) {
    candidate = candidate.replace(/^(https?)\/\//i, "$1://");
    corrections.push("แก้เครื่องหมาย : ใน URL");
  } else if (/^https?:\/[^/]/i.test(candidate)) {
    candidate = candidate.replace(/^(https?):\/(?!\/)/i, "$1://");
    corrections.push("แก้เครื่องหมาย / ใน URL");
  } else if (/^https?:[^/]/i.test(candidate)) {
    candidate = candidate.replace(/^(https?):(?!\/\/)/i, "$1://");
    corrections.push("เติมเครื่องหมาย // ใน URL");
  } else if (
    !/^[a-z][a-z\d+.-]*:/i.test(candidate) &&
    /^(?:localhost|(?:[\w-]+\.)+[\w-]+|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(candidate)
  ) {
    candidate = `https://${candidate}`;
    corrections.push("เติม https://");
  }

  return { url: parseHttpUrl(candidate), corrections };
}

function parseHttpUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function getDirectVideo(url) {
  const extension = getExtension(url);
  if (!mediaExtensions.has(extension)) return null;
  return {
    url: url.href,
    title: titleFromUrl(url),
    type: extension.toUpperCase(),
  };
}

function getGoogleDriveVideo(url) {
  const host = url.hostname.toLowerCase();
  if (!(host === "drive.google.com" || host === "docs.google.com")) return null;

  let fileId = "";
  const pathMatch = url.pathname.match(/\/(?:file\/d|uc)\/([^/?]+)/i);
  if (pathMatch) fileId = pathMatch[1];
  if (!fileId) fileId = url.searchParams.get("id") || "";
  if (!/^[a-zA-Z0-9_-]{10,}$/.test(fileId)) return null;

  const resourceKey = url.searchParams.get("resourcekey");
  const embedUrl = new URL(`https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`);
  if (resourceKey) embedUrl.searchParams.set("resourcekey", resourceKey);
  return {
    url: url.href,
    embedUrl: embedUrl.href,
    title: "วิดีโอจาก Google Drive",
    type: "GOOGLE DRIVE",
    provider: "google-drive",
  };
}

function isGooglePhotosUrl(url) {
  const host = url.hostname.toLowerCase();
  return host === "photos.google.com" || host === "photos.app.goo.gl" || host.endsWith(".photos.google.com");
}

function extractVideos(document, pageUrl) {
  const results = [];
  const seen = new Set();
  const add = (rawUrl, title) => {
    const url = resolveMediaUrl(rawUrl, pageUrl);
    if (!url || seen.has(url.href)) return;
    const extension = getExtension(url);
    if (!mediaExtensions.has(extension)) return;
    seen.add(url.href);
    results.push({
      url: url.href,
      title: title?.trim() || titleFromUrl(url),
      type: extension.toUpperCase(),
    });
  };

  for (const element of document.querySelectorAll("video[src], video source[src], audio source[src]")) {
    add(element.getAttribute("src"), element.closest("video")?.getAttribute("title"));
  }

  const videoMetaSelectors = [
    'meta[property="og:video"]',
    'meta[property="og:video:url"]',
    'meta[property="og:video:secure_url"]',
    'meta[name="twitter:player:stream"]',
    'meta[itemprop="contentUrl"]',
  ];
  for (const element of document.querySelectorAll(videoMetaSelectors.join(","))) {
    add(element.getAttribute("content"), document.title);
  }

  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      collectJsonLdVideos(JSON.parse(script.textContent), add, document.title);
    } catch {
      continue;
    }
  }

  return results;
}

function collectJsonLdVideos(value, add, pageTitle) {
  if (Array.isArray(value)) {
    for (const entry of value) collectJsonLdVideos(entry, add, pageTitle);
    return;
  }
  if (!value || typeof value !== "object") return;

  const type = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  if (type.some((entry) => ["VideoObject", "Video"].includes(entry))) {
    for (const candidate of [value.contentUrl, value.embedUrl, value.url]) {
      if (typeof candidate === "string") add(candidate, value.name || pageTitle);
    }
  }
  for (const child of Object.values(value)) {
    if (typeof child === "object") collectJsonLdVideos(child, add, pageTitle);
  }
}

function resolveMediaUrl(rawUrl, pageUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl.trim(), pageUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function getExtension(url) {
  const match = url.pathname.toLowerCase().match(/\.([a-z0-9]+)$/);
  return match?.[1] || "";
}

function titleFromUrl(url) {
  const filename = url.pathname.split("/").filter(Boolean).pop();
  if (!filename) return url.hostname;
  try {
    return decodeURIComponent(filename);
  } catch {
    return filename;
  }
}

function showResults(videos) {
  foundVideos = videos;
  resultCount.textContent = String(videos.length);
  videoList.replaceChildren();

  if (videos.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 48 48" fill="none">
          <rect x="5.5" y="9.5" width="37" height="29" rx="5" />
          <path d="m20 18 10 6-10 6V18Z" />
          <path d="M13 5v5m22-5v5" />
        </svg>
      </div>
      <p>ยังไม่พบวิดีโอ</p>
      <span>วิดีโอที่ตรวจพบจาก URL จะแสดงในรายการนี้</span>`;
    videoList.append(empty);
    return;
  }

  videos.forEach((video, index) => {
    const card = document.createElement("article");
    card.className = "video-card";
    card.dataset.index = String(index);

    const info = document.createElement("div");
    info.className = "video-info";

    const titleRow = document.createElement("div");
    titleRow.className = "video-title-row";
    const type = document.createElement("span");
    type.className = "video-type";
    type.textContent = video.type;
    const title = document.createElement("p");
    title.className = "video-title";
    title.textContent = video.title;
    titleRow.append(type, title);

    const url = document.createElement("p");
    url.className = "video-url";
    url.textContent = video.url;
    info.append(titleRow, url);

    const actions = document.createElement("div");
    actions.className = "video-actions";
    const playButton = document.createElement("button");
    playButton.className = "action-button play-button";
    playButton.type = "button";
    playButton.dataset.action = "play";
    playButton.dataset.index = String(index);
    playButton.innerHTML = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m5 3.5 7 4.5-7 4.5v-9Z" /></svg> เล่นวิดีโอ';

    const downloadLink = document.createElement("a");
    downloadLink.className = "action-button";
    downloadLink.href = video.url;
    downloadLink.download = downloadFilename(video);
    downloadLink.rel = "noopener noreferrer";
    downloadLink.innerHTML = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5v7m0 0 2.8-2.8M8 9.5 5.2 6.7M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2" /></svg> ดาวน์โหลด';
    if (video.provider !== "google-drive") actions.append(downloadLink);
    actions.prepend(playButton);
    card.append(info, actions);
    videoList.append(card);
  });
}

function downloadFilename(video) {
  const name = video.title.replace(/[\\/:*?"<>|]+/g, "_").trim();
  return name || `video.${video.type.toLowerCase()}`;
}

function playVideo(video, index) {
  clearPlaybackRetry();
  if (hlsPlayer) {
    hlsPlayer.destroy();
    hlsPlayer = undefined;
  }
  playbackAttemptId += 1;
  playbackRetryCount = 0;
  playbackFailureHandled = false;
  currentVideo = video;
  currentVideoIndex = index;
  videoPlayer.pause();
  videoPlayer.removeAttribute("src");
  videoPlayer.load();
  drivePlayer.hidden = true;
  drivePlayer.removeAttribute("src");
  videoPlayer.hidden = false;
  videoPlayer.classList.add("active");
  playerPlaceholder.hidden = true;
  playerFormat.textContent = `${video.type} · ${new URL(video.url).hostname}`;
  nowPlaying.textContent = video.title;
  setPlayerState("กำลังโหลด");
  clearStatus();
  for (const card of videoList.querySelectorAll(".video-card")) {
    card.classList.toggle("is-selected", Number(card.dataset.index) === index);
  }

  const attemptId = playbackAttemptId;
  const startPlayback = () => {
    if (attemptId !== playbackAttemptId) return;
    videoPlayer.play().catch((error) => {
      if (attemptId !== playbackAttemptId || error.name === "AbortError") return;
      if (error.name === "NotAllowedError") {
        setPlayerState("พร้อมเล่น");
        showStatus("เบราว์เซอร์บล็อกการเล่นอัตโนมัติ กดปุ่มเล่นบนเครื่องเล่นเพื่อเริ่มวิดีโอ");
        return;
      }
      handlePlaybackError();
    });
  };

  if (video.provider === "google-drive") {
    videoPlayer.hidden = true;
    videoPlayer.classList.remove("active");
    drivePlayer.src = video.embedUrl;
    drivePlayer.hidden = false;
    setPlayerState("เปิด Google Drive Player");
    showStatus("กำลังเปิดตัวเล่นของ Google Drive หากไม่แสดงวิดีโอ ให้ตรวจสิทธิ์แชร์ไฟล์ว่าเป็น ‘ทุกคนที่มีลิงก์’ และบัญชี/เบราว์เซอร์สามารถเข้าถึงได้");
    return;
  }

  const isHls = video.type.toLowerCase() === "m3u8";
  if (isHls && window.Hls && window.Hls.isSupported()) {
    let networkRecoveryUsed = false;
    let mediaRecoveryUsed = false;
    hlsPlayer = new window.Hls({ enableWorker: true, maxBufferLength: 30 });
    hlsPlayer.on(window.Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal || attemptId !== playbackAttemptId) return;
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !networkRecoveryUsed) {
        networkRecoveryUsed = true;
        hlsPlayer.startLoad();
      } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !mediaRecoveryUsed) {
        mediaRecoveryUsed = true;
        hlsPlayer.recoverMediaError();
      } else {
        showPlaybackFailure(4);
      }
    });
    hlsPlayer.on(window.Hls.Events.MANIFEST_PARSED, startPlayback);
    hlsPlayer.loadSource(video.url);
    hlsPlayer.attachMedia(videoPlayer);
    return;
  }

  if (isHls && !videoPlayer.canPlayType("application/vnd.apple.mpegurl")) {
    setPlayerState("ไม่รองรับ HLS");
    showStatus("เบราว์เซอร์นี้เล่น M3U8 ไม่ได้ กรุณาเปิดด้วยเบราว์เซอร์ที่รองรับ HLS หรือใช้ MP4/WebM", true);
    retryPlaybackButton.hidden = false;
    return;
  }

  videoPlayer.src = video.url;
  videoPlayer.load();
  startPlayback();
}

function handlePlaybackError() {
  if (playbackFailureHandled) return;
  const errorCode = videoPlayer.error?.code;

  if (errorCode === 2 && playbackRetryCount === 0 && !playbackRetryTimer) {
    playbackRetryCount = 1;
    const attemptId = playbackAttemptId;
    setPlayerState("กำลังลองเล่นใหม่");
    showStatus("พบปัญหาการเชื่อมต่อ กำลังลองเล่นวิดีโอซ้ำอัตโนมัติอีก 1 ครั้ง");
    playbackRetryTimer = window.setTimeout(() => {
      playbackRetryTimer = undefined;
      if (attemptId !== playbackAttemptId) return;
      videoPlayer.load();
      videoPlayer.play().catch((error) => {
        if (attemptId !== playbackAttemptId || error.name === "AbortError") return;
        if (error.name === "NotAllowedError") {
          setPlayerState("พร้อมเล่น");
          showStatus("เบราว์เซอร์บล็อกการเล่นอัตโนมัติ กดปุ่มเล่นบนเครื่องเล่นเพื่อเริ่มวิดีโอ");
          return;
        }
        handlePlaybackError();
      });
    }, 700);
    return;
  }

  showPlaybackFailure(errorCode);
}

function showPlaybackFailure(errorCode) {
  if (playbackFailureHandled) return;
  playbackFailureHandled = true;
  setPlayerState("เล่นวิดีโอนี้ไม่ได้");

  const messageByCode = {
    1: "การเล่นถูกยกเลิก ลองกดเล่นอีกครั้ง",
    2: "เชื่อมต่อวิดีโอไม่ได้หลังลองซ้ำแล้ว ตรวจ URL และสิทธิ์เข้าถึงของเซิร์ฟเวอร์",
    3: "ถอดรหัสวิดีโอไม่ได้ ลองใช้ไฟล์หรือเบราว์เซอร์ที่รองรับ codec นี้",
    4: "เบราว์เซอร์ไม่รองรับรูปแบบนี้หรือเข้าถึงไฟล์ไม่ได้ ลองใช้ MP4 หรือ WebM",
  };
  showStatus(messageByCode[errorCode] || "เล่นวิดีโอไม่ได้ ตรวจ URL การเชื่อมต่อ และสิทธิ์เข้าถึง", true);
  retryPlaybackButton.hidden = false;
}

function clearPlaybackRetry() {
  if (playbackRetryTimer) window.clearTimeout(playbackRetryTimer);
  playbackRetryTimer = undefined;
}

function setPlayerState(label, isPlaying = false) {
  playerState.classList.toggle("is-playing", isPlaying);
  playerState.lastChild.textContent = ` ${label}`;
}

function setLoading(isLoading) {
  analyzeButton.disabled = isLoading;
  analyzeButton.querySelector("span").textContent = isLoading ? "กำลังค้นหา..." : "ค้นหาวิดีโอ";
}

function clearResults() {
  playbackAttemptId += 1;
  clearPlaybackRetry();
  if (hlsPlayer) {
    hlsPlayer.destroy();
    hlsPlayer = undefined;
  }
  currentVideo = undefined;
  currentVideoIndex = -1;
  playbackRetryCount = 0;
  playbackFailureHandled = false;
  retryPlaybackButton.hidden = true;
  foundVideos = [];
  resultCount.textContent = "0";
  videoPlayer.pause();
  videoPlayer.removeAttribute("src");
  videoPlayer.classList.remove("active");
  videoPlayer.load();
  playerPlaceholder.hidden = false;
  playerFormat.textContent = "รอเลือกวิดีโอ";
  nowPlaying.textContent = "ยังไม่ได้เลือกวิดีโอ";
  setPlayerState("พร้อมเล่น");
  showResults([]);
}

function showStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.add("visible");
  statusMessage.classList.toggle("error", isError);
  retryPlaybackButton.hidden = true;
}

function clearStatus() {
  statusMessage.textContent = "";
  statusMessage.classList.remove("visible", "error");
  retryPlaybackButton.hidden = true;
}
