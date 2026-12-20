const root = document.querySelector("[data-lounge-base]");
if (root) {
  const q = (attr) => root.querySelector(`[data-${attr}]`);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const base = root.dataset.loungeBase;
  const gateSection = q("gate");
  const roomSection = q("room");
  const endedSection = q("ended");
  const joinForm = q("join-form");
  const codeInput = q("code-input");
  const nameInput = q("name-input");
  const joinError = q("join-error");
  const joinSubmit = q("join-submit");
  const topStatus = document.querySelector("[data-top-status]");
  const roomTitle = q("room-title");
  const syncLabel = q("sync-label");
  const leaveBtn = q("leave-btn");
  const autoplayBanner = q("autoplay-banner");
  const resumeAudioBtn = q("resume-audio");
  const nowArt = q("now-art");
  const nowTitle = q("now-title");
  const nowArtist = q("now-artist");
  const nowNotice = q("now-notice");
  const progressFill = q("progress-fill");
  const timeLabel = q("time-label");
  const lyricsToggle = q("lyrics-toggle");
  const lyricsPanel = q("lyrics-panel");
  const lyricsBody = q("lyrics-body");
  const muteBtn = q("mute-btn");
  const volumeSlider = q("volume-slider");
  const playerOpenBtn = q("player-open-btn");
  const playerMode = q("player-mode");
  const pmCloseBtn = q("pm-close");
  const pmLyricsBtn = q("pm-lyrics");
  const pmArt = q("pm-art");
  const pmTitle = q("pm-title");
  const pmArtist = q("pm-artist");
  const pmNotice = q("pm-notice");
  const pmProgressFill = q("pm-progress-fill");
  const pmTimeLabel = q("pm-time-label");
  const pmMuteBtn = q("pm-mute-btn");
  const pmVolumeSlider = q("pm-volume-slider");
  const pmLeaveBtn = q("pm-leave-btn");
  let playerModeOpener = null;
  const listenersEl = q("listeners");
  const searchSection = q("search-section");
  const addBody = q("add-body");
  const searchBox = q("search-box");
  const queueLocked = q("queue-locked");
  const searchInput = q("search-input");
  const searchError = q("search-error");
  const searchErrorText = q("search-error-text");
  const searchRetry = q("search-retry");
  const queueError = q("queue-error");
  const queueErrorText = q("queue-error-text");
  const searchLoading = q("search-loading");
  const searchEmpty = q("search-empty");
  const searchResultsEl = q("search-results");
  const browseRegion = q("browse-region");
  const queueToggle = q("queue-toggle");
  const queueEmpty = q("queue-empty");
  const queueList = q("queue-list");
  const queueManageError = q("queue-manage-error");
  const queueManageErrorText = q("queue-manage-error-text");
  const endedTitle = q("ended-title");
  const endedMessage = q("ended-message");

  const hostNameFallback = root.dataset.hostName || "Host";
  const QUEUE_COLLAPSE_LIMIT = 4;

  const NAME_KEY = "aurral:lounge-guest-name";
  const SESSION_KEY = `aurral:lounge-session:${base}`;
  const DRIFT_NUDGE_MIN_MS = 80;
  const DRIFT_SEEK_MS = 2000;
  const DRIFT_MAX_DELTA = 0.03;

  const audio = new Audio();
  audio.preload = "auto";
  audio.volume = 0.8;

  let guestToken = null;
  let selfParticipantId = null;
  let currentLounge = null;
  let eventSource = null;
  let clockOffsetMs = 0;
  let loadedEntryId = null;
  let lyricsOpen = false;
  let lyricsEntryId = null;
  let currentLyrics = null;
  let searchSeq = 0;
  let searchTimer = null;
  let searchAbort = null;
  let browseSeq = 0;
  let browseAbort = null;
  let tickTimer = null;
  let queueExpanded = false;
  let browseStack = [];
  let pushedHistoryDepth = 0;
  const createArtistsState = () => ({
    status: "idle",
    artists: [],
    nextOffset: Number.NaN,
    loadingMore: false,
    error: "",
  });

  let recentState = { status: "idle", albums: [], error: "" };
  let artistsState = createArtistsState();
  const artistCache = new Map();
  const albumCache = new Map();
  let browseViewError = "";
  let browseViewLoading = false;

  const isBrowseSupported = () => root.dataset.browse === "true" || currentLounge?.browse === true;

  const isTrackQueued = (albumId, trackId) =>
    Boolean(
      currentLounge?.queue?.some(
        (item) => item.libraryAlbumId === albumId && item.libraryTrackId === trackId,
      ),
    );

  const abortPendingSearch = () => {
    if (!searchAbort) return;
    searchAbort.abort();
    searchAbort = null;
  };

  const abortPendingBrowse = () => {
    if (!browseAbort) return;
    browseAbort.abort();
    browseAbort = null;
  };

  const resetBrowseState = () => {
    browseSeq += 1;
    abortPendingBrowse();
    browseStack = [];
    browseViewError = "";
    browseViewLoading = false;
    recentState = { status: "idle", albums: [], error: "" };
    artistsState = createArtistsState();
    artistCache.clear();
    albumCache.clear();
    if (browseRegion) {
      browseRegion.textContent = "";
      browseRegion.hidden = true;
    }
  };

  try {
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) nameInput.value = savedName;
  } catch {}

  const readSavedSession = () => {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.guestToken !== "string" || !parsed.guestToken) return null;
      return {
        guestToken: parsed.guestToken,
        participantId: typeof parsed.participantId === "string" ? parsed.participantId : null,
      };
    } catch {
      return null;
    }
  };

  const saveSession = (token, participantId) => {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ guestToken: token, participantId }));
    } catch {}
  };

  const clearSavedSession = () => {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
  };

  const formatTime = (ms) => {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };

  const serverNow = () => Date.now() + clockOffsetMs;

  const expectedPositionMs = (playback) => {
    if (!playback?.currentTrack) return 0;
    const baseMs = Math.max(0, playback.positionMs || 0);
    const elapsed = playback.isPlaying ? Math.max(0, serverNow() - playback.updatedAtMs) : 0;
    const raw = baseMs + elapsed;
    const durationMs = playback.currentTrack.durationMs;
    return durationMs && durationMs > 0 ? Math.min(raw, durationMs) : raw;
  };

  const teardownRoom = () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    searchSeq += 1;
    clearTimeout(searchTimer);
    abortPendingSearch();
    resetBrowseState();
    queueExpanded = false;
    if (playerMode) playerMode.hidden = true;
    document.body.style.overflow = "";
    streamConnected = false;
    loadedEntryId = null;
    lyricsEntryId = null;
    currentLyrics = null;
    guestToken = null;
    selfParticipantId = null;
    currentLounge = null;
    clearSavedSession();
    topStatus.textContent = "";
  };

  const prefillInviteCode = () => {
    if (gateSection.hidden) return;
    const code = window.location.hash.match(/^#code=(\d{4})$/)?.[1];
    codeInput.value = code ?? "";
    q("code-hint").hidden = Boolean(code);
    joinError.hidden = true;
    if (code) nameInput.focus();
  };

  window.addEventListener("hashchange", prefillInviteCode);

  const resetToGate = () => {
    teardownRoom();
    roomSection.hidden = true;
    endedSection.hidden = true;
    gateSection.hidden = false;
    prefillInviteCode();
  };

  const showEnded = (reason) => {
    teardownRoom();
    gateSection.hidden = true;
    roomSection.hidden = true;
    endedSection.hidden = false;
    if (reason === "kicked") {
      endedTitle.textContent = "Removed from Lounge";
      endedMessage.textContent = "The host removed you from this Lounge.";
    } else {
      endedTitle.textContent = "Lounge ended";
      endedMessage.textContent = "The host closed this Lounge.";
    }
  };

  const syncClock = async () => {
    if (!guestToken) return 0;
    try {
      const start = Date.now();
      const response = await fetch(`${base}/time?guest=${encodeURIComponent(guestToken)}`);
      if (!response.ok) return response.status;
      const body = await response.json();
      const rtt = Date.now() - start;
      if (typeof body?.serverTimeMs === "number") {
        clockOffsetMs = body.serverTimeMs + rtt / 2 - Date.now();
      }
      return response.status;
    } catch {
      return 0;
    }
  };

  let isPlaybackConfirmed = false;
  let streamConnected = false;

  const setSyncStatus = (text) => {
    if (!text) {
      syncLabel.hidden = true;
      syncLabel.textContent = "";
      return;
    }
    syncLabel.textContent = text;
    syncLabel.hidden = false;
  };

  const resetPlaybackConfirmation = () => {
    isPlaybackConfirmed = false;
    setSyncStatus("");
  };

  const tryPlay = () => {
    audio
      .play()
      .then(() => {
        autoplayBanner.hidden = true;
      })
      .catch(() => {
        autoplayBanner.hidden = false;
        resetPlaybackConfirmation();
      });
  };

  const applyDrift = (expectedMs) => {
    if (!streamConnected) {
      audio.playbackRate = 1;
      setSyncStatus("Reconnecting...");
      return;
    }
    if (
      !isPlaybackConfirmed ||
      audio.readyState < 3 ||
      audio.paused ||
      audio.seeking ||
      audio.ended ||
      !autoplayBanner.hidden
    ) {
      setSyncStatus("");
      return;
    }
    const driftMs = expectedMs - audio.currentTime * 1000;
    const absDrift = Math.abs(driftMs);
    if (absDrift < DRIFT_NUDGE_MIN_MS) {
      audio.playbackRate = 1;
      setSyncStatus("Synced");
      return;
    }
    if (absDrift >= DRIFT_SEEK_MS) {
      audio.playbackRate = 1;
      setSyncStatus("");
      try {
        audio.currentTime = expectedMs / 1000;
      } catch {}
      return;
    }
    const ratio = (absDrift - DRIFT_NUDGE_MIN_MS) / (DRIFT_SEEK_MS - DRIFT_NUDGE_MIN_MS);
    const delta = Math.min(DRIFT_MAX_DELTA, 0.01 + ratio * 0.02);
    audio.playbackRate = Number((1 + (driftMs > 0 ? delta : -delta)).toFixed(4));
    setSyncStatus("Synced");
  };

  const loadTrackEntry = (track, playback) => {
    loadedEntryId = track.entryId;
    audio.playbackRate = 1;
    resetPlaybackConfirmation();
    audio.src = `${base}/stream/${encodeURIComponent(track.entryId)}?guest=${encodeURIComponent(guestToken)}`;
    audio.load();
    audio.addEventListener(
      "loadedmetadata",
      () => {
        try {
          audio.currentTime = expectedPositionMs(currentLounge.playback) / 1000;
        } catch {}
        if (currentLounge?.playback?.isPlaying) tryPlay();
      },
      { once: true },
    );
    if (playback.isPlaying) tryPlay();
  };

  const stopAudio = () => {
    if (loadedEntryId) {
      loadedEntryId = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    autoplayBanner.hidden = true;
    resetPlaybackConfirmation();
  };

  const pauseAt = (expectedMs) => {
    audio.playbackRate = 1;
    resetPlaybackConfirmation();
    if (!audio.paused) audio.pause();
    if (audio.readyState >= 1 && Math.abs(audio.currentTime * 1000 - expectedMs) > 250) {
      try {
        audio.currentTime = expectedMs / 1000;
      } catch {}
    }
  };

  audio.addEventListener("playing", () => {
    isPlaybackConfirmed = true;
    if (currentLounge?.playback?.isPlaying) {
      applyDrift(expectedPositionMs(currentLounge.playback));
    }
  });
  audio.addEventListener("seeking", () => setSyncStatus(""));
  audio.addEventListener("seeked", () => {
    if (currentLounge?.playback?.isPlaying) {
      applyDrift(expectedPositionMs(currentLounge.playback));
    }
  });
  audio.addEventListener("waiting", resetPlaybackConfirmation);
  audio.addEventListener("pause", resetPlaybackConfirmation);
  audio.addEventListener("ended", resetPlaybackConfirmation);
  audio.addEventListener("emptied", resetPlaybackConfirmation);

  const syncAudioToState = () => {
    if (!currentLounge || !guestToken) return;
    if (!streamConnected) {
      audio.playbackRate = 1;
      setSyncStatus("Reconnecting...");
      return;
    }
    const playback = currentLounge.playback;
    const track = playback?.currentTrack;
    if (!track || !track.guestStreamable) {
      stopAudio();
      return;
    }
    if (loadedEntryId !== track.entryId) {
      loadTrackEntry(track, playback);
      return;
    }
    const expectedMs = expectedPositionMs(playback);
    if (!playback.isPlaying) {
      pauseAt(expectedMs);
      return;
    }
    if (audio.paused) tryPlay();
    applyDrift(expectedMs);
  };

  let lyricLineEls = [];
  let activeLyricIdx = -1;

  const findActiveLyricIndex = (lines, posMs) => {
    let nextIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const start = lines[i]?.start;
      if (typeof start === "number" && start <= posMs) nextIdx = i;
    }
    return nextIdx;
  };

  const activeSyncedLyrics = () => {
    if (!lyricsOpen || !lyricLineEls.length || !currentLounge) return null;
    if (!currentLyrics?.synced || !Array.isArray(currentLyrics.lines)) return null;
    return currentLyrics;
  };

  const updateActiveLyric = (onlyWhenPlaying = false) => {
    const primary = activeSyncedLyrics();
    if (!primary) return;
    if (onlyWhenPlaying && !currentLounge.playback.isPlaying) return;
    const posMs = expectedPositionMs(currentLounge.playback);
    const nextIdx = findActiveLyricIndex(primary.lines, posMs);
    if (nextIdx === activeLyricIdx) return;
    if (activeLyricIdx >= 0) lyricLineEls[activeLyricIdx].classList.remove("is-active");
    if (nextIdx >= 0) lyricLineEls[nextIdx].classList.add("is-active");
    activeLyricIdx = nextIdx;
  };

  const renderLyrics = () => {
    if (!lyricsOpen) return;
    lyricsBody.textContent = "";
    lyricLineEls = [];
    activeLyricIdx = -1;
    const lines = Array.isArray(currentLyrics?.lines) ? currentLyrics.lines : [];
    if (!lines.length) {
      lyricsBody.appendChild(el("p", "subtle", "No lyrics available for this track."));
      return;
    }
    for (const line of lines) {
      const p = el("p", "lyric-line", line.value || " ");
      lyricsBody.appendChild(p);
      lyricLineEls.push(p);
    }
    updateActiveLyric();
  };

  const fetchTrackLyrics = async (entryId) => {
    try {
      const response = await fetch(
        `${base}/lyrics/${encodeURIComponent(entryId)}?guest=${encodeURIComponent(guestToken)}`,
      );
      if (!response.ok) return null;
      const body = await response.json();
      const lyrics = body?.lyrics;
      return lyrics && Array.isArray(lyrics.lines) ? lyrics : null;
    } catch {
      return null;
    }
  };

  const loadLyricsIfNeeded = async () => {
    const track = currentLounge?.playback?.currentTrack;
    if (!lyricsOpen || !guestToken || !track || !track.guestStreamable) {
      currentLyrics = null;
      lyricsEntryId = null;
      renderLyrics();
      return;
    }
    if (lyricsEntryId === track.entryId) return;
    const requestedEntryId = track.entryId;
    lyricsEntryId = requestedEntryId;
    lyricsBody.innerHTML = '<p class="subtle">Loading lyrics...</p>';
    const nextLyrics = await fetchTrackLyrics(requestedEntryId);
    if (lyricsEntryId !== requestedEntryId) return;
    currentLyrics = nextLyrics;
    renderLyrics();
  };

  const artUrlFor = (albumId, width = 128) =>
    albumId && guestToken
      ? `${base}/artwork/${encodeURIComponent(albumId)}?w=${width}&guest=${encodeURIComponent(guestToken)}`
      : null;

  const createSvgIcon = (pathD) => {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", pathD);
    svg.appendChild(path);
    return svg;
  };

  const createChevronRight = () => {
    const wrap = el("span", "chev");
    wrap.appendChild(createSvgIcon("m9 18 6-6-6-6"));
    return wrap;
  };

  const createChevronLeft = () => createSvgIcon("m15 18-6-6 6-6");

  const createMusicFallback = () => {
    const icon = el("span", "music-fallback-icon");
    icon.setAttribute("aria-hidden", "true");
    return icon;
  };

  const setThumb = (container, albumId, width = 128) => {
    container.replaceChildren(createMusicFallback());
    const url = artUrlFor(albumId, width);
    if (!url) return;
    const img = el("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.src = url;
    img.alt = "";
    img.addEventListener("error", () => container.replaceChildren(createMusicFallback()));
    container.replaceChildren(img);
  };

  const buildTrackRow = (albumId, titleText, metaNode, trailing) => {
    const li = el("li", "track-row");
    const thumb = el("div", "track-thumb");
    setThumb(thumb, albumId, 128);
    const info = el("div", "track-info");
    info.append(el("div", "track-title", titleText), metaNode);
    li.append(thumb, info, trailing);
    return li;
  };

  const isPlayerModeOpen = () => Boolean(playerMode && !playerMode.hidden);

  const updatePlayerModeContent = (track) => {
    if (!pmTitle) return;
    if (!track) {
      pmTitle.textContent = "Waiting for host";
      pmArtist.textContent = "Playback will sync automatically";
      setThumb(pmArt, null, 256);
      pmNotice.hidden = true;
      return;
    }
    pmTitle.textContent = track.title;
    pmArtist.textContent = track.album ? `${track.artist} · ${track.album}` : track.artist;
    setThumb(pmArt, track.libraryAlbumId, 256);
    pmNotice.hidden = Boolean(track.guestStreamable);
    if (!track.guestStreamable) {
      pmNotice.textContent = "Host is playing a track that can't be streamed to guests.";
    }
  };

  const syncPlayerModeProgress = () => {
    if (!isPlayerModeOpen() || !currentLounge) return;
    const playback = currentLounge.playback;
    const posMs = expectedPositionMs(playback);
    const trackDurationMs = playback?.currentTrack?.durationMs;
    const durationMs =
      trackDurationMs || (Number.isFinite(audio.duration) ? audio.duration * 1000 : 0);
    const pct = durationMs > 0 ? Math.min(100, Math.max(0, (posMs / durationMs) * 100)) : 0;
    pmProgressFill.style.width = `${pct}%`;
    pmTimeLabel.textContent = `${formatTime(posMs)} / ${formatTime(durationMs)}`;
  };

  const openPlayerMode = (opener) => {
    if (!playerMode || isPlayerModeOpen()) return;
    playerModeOpener = opener instanceof HTMLElement ? opener : playerOpenBtn;
    playerMode.hidden = false;
    document.body.style.overflow = "hidden";
    if (playerOpenBtn) playerOpenBtn.setAttribute("aria-expanded", "true");
    updatePlayerModeContent(currentLounge?.playback?.currentTrack || null);
    syncPlayerModeProgress();
    if (pmCloseBtn) pmCloseBtn.focus();
  };

  const closePlayerMode = () => {
    if (!playerMode || playerMode.hidden) return;
    playerMode.hidden = true;
    document.body.style.overflow = "";
    if (playerOpenBtn) playerOpenBtn.setAttribute("aria-expanded", "false");
    if (playerModeOpener instanceof HTMLElement) playerModeOpener.focus();
  };

  const renderNowPlaying = (track) => {
    updatePlayerModeContent(track);
    if (!track) {
      nowTitle.textContent = "Waiting for host";
      nowArtist.textContent = "Playback will sync automatically";
      nowArt.replaceChildren(createMusicFallback());
      nowNotice.hidden = true;
      return;
    }
    nowTitle.textContent = track.title;
    nowArtist.textContent = "";
    const canOpen =
      isBrowseSupported() &&
      Boolean(currentLounge?.guestQueueEnabled) &&
      Boolean(track.libraryAlbumId);
    if (track.album && canOpen) {
      nowArtist.append(el("span", "now-artist-text", `${track.artist} ·`));
      const albumBtn = el("button", "now-album-btn", track.album);
      albumBtn.type = "button";
      albumBtn.addEventListener("click", () => openAlbumView(track.libraryAlbumId, true));
      nowArtist.append(albumBtn);
    } else {
      const label = track.album ? `${track.artist} · ${track.album}` : track.artist;
      nowArtist.append(el("span", "now-artist-text", label));
    }
    setThumb(nowArt, track.libraryAlbumId, 256);
    nowNotice.hidden = Boolean(track.guestStreamable);
    if (!track.guestStreamable) {
      nowNotice.textContent = "Host is playing a track that can't be streamed to guests.";
    }
  };

  const focusFallbackControl = () => {
    const nextBtn = root.querySelector("button[data-queue-key]");
    if (nextBtn instanceof HTMLElement) {
      nextBtn.focus();
      return;
    }
    const backBtn = browseRegion.querySelector(".back-btn");
    if (backBtn instanceof HTMLElement) backBtn.focus();
  };

  const buildWhoTag = (addedBy) => {
    const dotClass = addedBy?.isHost ? "color-host" : `color-${addedBy?.colorSlot || 1}`;
    const name = addedBy?.participantId === selfParticipantId ? "You" : addedBy?.name || "Host";
    const who = el("span", "who");
    who.append(el("span", `color-dot ${dotClass}`), el("span", "who-name", name));
    return who;
  };

  const canManageQueue = () => Boolean(currentLounge?.guestManageQueueEnabled);

  const showManageError = (message) => {
    if (!queueManageError || !queueManageErrorText) return;
    queueManageErrorText.textContent = message;
    queueManageError.hidden = false;
  };

  const hideManageError = () => {
    if (queueManageError) queueManageError.hidden = true;
  };

  const setManageButtonsDisabled = (disabled) => {
    queueList.querySelectorAll("button[data-manage-action]").forEach((btn) => {
      btn.disabled = disabled;
    });
  };

  const removeQueuedEntry = async (entryId) => {
    if (!guestToken) return;
    setManageButtonsDisabled(true);
    hideManageError();
    try {
      const res = await fetch(`${base}/queue/${encodeURIComponent(entryId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showManageError(data?.message || "Couldn't remove that track.");
        return;
      }
      if (data.lounge) currentLounge = data.lounge;
      renderState();
    } catch {
      showManageError("Couldn't reach the host's server.");
    } finally {
      setManageButtonsDisabled(false);
    }
  };

  const moveQueuedEntry = async (entryId, direction) => {
    if (!guestToken || !currentLounge) return;
    const queue = currentLounge.queue || [];
    const index = queue.findIndex((item) => item.entryId === entryId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= queue.length) return;
    const entryIds = queue.map((item) => item.entryId);
    [entryIds[index], entryIds[target]] = [entryIds[target], entryIds[index]];
    setManageButtonsDisabled(true);
    hideManageError();
    try {
      const res = await fetch(`${base}/queue/reorder`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${guestToken}`,
        },
        body: JSON.stringify({ entryIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showManageError(data?.message || "Couldn't reorder the queue.");
        return;
      }
      if (data.lounge) currentLounge = data.lounge;
      renderState();
    } catch {
      showManageError("Couldn't reach the host's server.");
    } finally {
      setManageButtonsDisabled(false);
    }
  };

  const buildManageActions = (item, index, total) => {
    const wrap = el("span", "queue-actions");
    const mk = (action, label, text, disabled) => {
      const btn = el("button", "queue-action-btn", text);
      btn.type = "button";
      btn.dataset.manageAction = action;
      btn.dataset.entryId = item.entryId;
      btn.setAttribute("aria-label", label);
      btn.title = label;
      btn.disabled = disabled;
      btn.addEventListener("click", () => {
        if (action === "remove") {
          void removeQueuedEntry(item.entryId);
          return;
        }
        void moveQueuedEntry(item.entryId, action === "up" ? -1 : 1);
      });
      return btn;
    };
    wrap.append(
      mk("up", `Move ${item.title} up`, "↑", index <= 0),
      mk("down", `Move ${item.title} down`, "↓", index >= total - 1),
      mk("remove", `Remove ${item.title} from queue`, "×", false),
    );
    return wrap;
  };

  const buildQueueRow = (item, canBrowse, index = 0, total = 1) => {
    const li = el("li", "queue-row");
    const interactive = canBrowse && Boolean(item.libraryAlbumId);
    const main = interactive ? el("button", "queue-row-main") : el("div", "queue-row-main");
    if (interactive) {
      main.type = "button";
      main.addEventListener("click", () => openAlbumView(item.libraryAlbumId, true));
    } else {
      main.dataset.static = "true";
    }
    const thumb = el("span", "track-thumb");
    setThumb(thumb, item.libraryAlbumId, 128);
    const info = el("span", "track-info");
    const metaText = item.album ? `${item.artist} · ${item.album}` : item.artist;
    info.append(el("span", "track-title", item.title), el("span", "track-meta", metaText));
    main.append(thumb, info);
    const side = el("span", "queue-side");
    if (item.durationMs > 0) {
      side.append(el("span", "queue-duration", formatTime(item.durationMs)));
    }
    side.append(buildWhoTag(item.addedBy));
    if (canManageQueue()) side.append(buildManageActions(item, index, total));
    li.append(main, side);
    return li;
  };

  const renderQueueItems = (queue) => {
    queueList.textContent = "";
    queueEmpty.hidden = queue.length > 0;
    const hasMore = queue.length > QUEUE_COLLAPSE_LIMIT;
    if (!hasMore) queueExpanded = false;
    queueToggle.hidden = !hasMore;
    if (hasMore) {
      queueToggle.textContent = queueExpanded ? "Show less" : `Show all · ${queue.length}`;
      queueToggle.setAttribute("aria-expanded", String(queueExpanded));
    }
    const visible = queueExpanded ? queue : queue.slice(0, QUEUE_COLLAPSE_LIMIT);
    const canBrowse = isBrowseSupported() && Boolean(currentLounge?.guestQueueEnabled);
    visible.forEach((item, index) => {
      queueList.appendChild(buildQueueRow(item, canBrowse, index, queue.length));
    });
  };

  queueToggle.addEventListener("click", () => {
    queueExpanded = !queueExpanded;
    if (currentLounge) renderQueueItems(currentLounge.queue);
    queueToggle.focus();
  });

  const clearSearchUi = () => {
    searchResultsEl.hidden = true;
    searchResultsEl.textContent = "";
    searchLoading.hidden = true;
    searchEmpty.hidden = true;
    searchError.hidden = true;
    queueError.hidden = true;
  };

  const syncVisibleQueueButtons = () => {
    const buttons = root.querySelectorAll("button[data-queue-key]");
    for (const btn of buttons) {
      const albumId = Number(btn.dataset.albumId);
      const trackId = Number(btn.dataset.trackId);
      if (!isTrackQueued(albumId, trackId)) continue;
      const wasFocused = document.activeElement === btn;
      btn.replaceWith(el("span", "q-status", "Queued"));
      if (wasFocused) focusFallbackControl();
    }
  };

  const syncBrowseSection = (guestQueueEnabled) => {
    addBody.hidden = !guestQueueEnabled;
    queueLocked.hidden = guestQueueEnabled;
    if (!guestQueueEnabled) {
      searchSeq += 1;
      clearTimeout(searchTimer);
      abortPendingSearch();
      searchInput.value = "";
      clearSearchUi();
      resetBrowseState();
      return;
    }
    if (!isBrowseSupported()) return;
    browseRegion.hidden = Boolean(searchInput.value.trim());
    if (recentState.status === "idle") {
      void loadRecentAlbums();
    } else if (
      !searchInput.value.trim() &&
      !browseStack.length &&
      !browseRegion.childElementCount
    ) {
      renderBrowseView();
    }
  };

  const renderState = () => {
    if (!currentLounge) return;
    const { playback, queue, participants, guestQueueEnabled, hostName } = currentLounge;
    roomTitle.textContent = `${hostName}'s Lounge`;
    topStatus.textContent = `${participants.length} ${playback?.currentTrack && playback?.isPlaying ? "listening" : "in room"}`;
    renderNowPlaying(playback?.currentTrack);

    listenersEl.textContent = "";
    for (const person of participants) {
      const chip = el("span", "listener-item");
      const dotClass = person.kind === "host" ? "color-host" : `color-${person.colorSlot}`;
      const nameText = person.kind === "host" ? `${person.name} (Host)` : person.name;
      chip.append(el("span", `color-dot ${dotClass}`), el("span", "", nameText));
      listenersEl.appendChild(chip);
    }

    syncBrowseSection(guestQueueEnabled);
    renderQueueItems(queue);
    syncVisibleQueueButtons();
    syncAudioToState();
    void loadLyricsIfNeeded();
    updateActiveLyric();
  };

  const startTickLoop = () => {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      if (!currentLounge) return;
      const track = currentLounge.playback?.currentTrack;
      const posMs = expectedPositionMs(currentLounge.playback);
      const durationMs =
        track?.durationMs || (Number.isFinite(audio.duration) ? audio.duration * 1000 : 0);
      const pct = durationMs > 0 ? Math.min(100, Math.max(0, (posMs / durationMs) * 100)) : 0;
      progressFill.style.width = `${pct.toFixed(2)}%`;
      timeLabel.textContent = `${formatTime(posMs)} / ${formatTime(durationMs)}`;
      syncPlayerModeProgress();
      syncAudioToState();
      updateActiveLyric(true);
    }, 500);
  };

  const connectEvents = () => {
    if (eventSource) eventSource.close();
    streamConnected = true;
    eventSource = new EventSource(`${base}/events?guest=${encodeURIComponent(guestToken)}`);
    eventSource.addEventListener("state", (event) => {
      try {
        currentLounge = JSON.parse(event.data);
        streamConnected = true;
        setSyncStatus("");
        renderState();
      } catch {}
    });
    eventSource.addEventListener("error", () => {
      if (!guestToken) return;
      streamConnected = false;
      audio.playbackRate = 1;
      setSyncStatus("Reconnecting...");
    });
    eventSource.addEventListener("ended", (event) => {
      let body = null;
      try {
        body = JSON.parse(event.data);
      } catch {}
      if (!currentLounge && body?.error === "unauthorized") {
        resetToGate();
        return;
      }
      showEnded(body?.reason || "ended");
    });
  };

  joinForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    joinError.hidden = true;
    const code = codeInput.value.replace(/\s+/g, "");
    const displayName = nameInput.value.trim() || "Guest";
    if (!code) {
      joinError.textContent = "Enter the 4-digit access code.";
      joinError.hidden = false;
      codeInput.focus();
      return;
    }
    joinSubmit.disabled = true;
    try {
      const response = await fetch(`${base}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, displayName }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        joinError.textContent = body?.message || "Couldn't join this Lounge.";
        joinError.hidden = false;
        return;
      }
      try {
        localStorage.setItem(NAME_KEY, displayName);
      } catch {}
      guestToken = body.guestToken;
      selfParticipantId = body.participant?.id || null;
      saveSession(guestToken, selfParticipantId);
      currentLounge = body.lounge;
      gateSection.hidden = true;
      roomSection.hidden = false;
      await syncClock();
      streamConnected = true;
      renderState();
      connectEvents();
      startTickLoop();
    } catch {
      joinError.textContent = "Couldn't reach the host's server.";
      joinError.hidden = false;
    } finally {
      joinSubmit.disabled = false;
    }
  });

  resumeAudioBtn.addEventListener("click", () => {
    syncAudioToState();
    tryPlay();
  });

  leaveBtn.addEventListener("click", async () => {
    if (guestToken) {
      fetch(`${base}/leave`, {
        method: "POST",
        headers: { Authorization: `Bearer ${guestToken}` },
      }).catch(() => {});
    }
    showEnded("ended");
    endedTitle.textContent = "You left the Lounge";
    endedMessage.textContent = "Refresh the page if you want to rejoin.";
  });

  muteBtn.addEventListener("click", () => {
    audio.muted = !audio.muted;
    muteBtn.textContent = audio.muted ? "Unmute" : "Mute";
  });

  volumeSlider.addEventListener("input", () => {
    audio.volume = Number(volumeSlider.value);
    if (audio.muted && audio.volume > 0) {
      audio.muted = false;
      muteBtn.textContent = "Mute";
    }
  });

  if (playerOpenBtn) {
    playerOpenBtn.addEventListener("click", () => openPlayerMode(playerOpenBtn));
  }
  nowArt.addEventListener("click", () => openPlayerMode(nowArt));
  if (pmCloseBtn) pmCloseBtn.addEventListener("click", () => closePlayerMode());
  if (pmLeaveBtn) pmLeaveBtn.addEventListener("click", () => leaveBtn.click());
  if (pmMuteBtn) {
    pmMuteBtn.addEventListener("click", () => {
      muteBtn.click();
      pmMuteBtn.textContent = muteBtn.textContent;
    });
  }
  if (pmVolumeSlider) {
    pmVolumeSlider.addEventListener("input", () => {
      audio.volume = Number(pmVolumeSlider.value);
      volumeSlider.value = pmVolumeSlider.value;
      if (audio.muted && audio.volume > 0) {
        audio.muted = false;
        muteBtn.textContent = "Mute";
        if (pmMuteBtn) pmMuteBtn.textContent = "Mute";
      }
    });
  }
  if (pmLyricsBtn) {
    pmLyricsBtn.addEventListener("click", () => {
      closePlayerMode();
      if (!lyricsOpen) lyricsToggle.click();
      lyricsPanel.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isPlayerModeOpen()) closePlayerMode();
  });

  lyricsToggle.addEventListener("click", () => {
    lyricsOpen = !lyricsOpen;
    lyricsPanel.hidden = !lyricsOpen;
    lyricsToggle.setAttribute("aria-expanded", String(lyricsOpen));
    if (lyricsOpen) void loadLyricsIfNeeded();
  });

  const showSearchError = (message) => {
    searchErrorText.textContent = message;
    searchError.hidden = false;
    queueError.hidden = true;
    searchLoading.hidden = true;
    searchEmpty.hidden = true;
    searchResultsEl.hidden = true;
  };

  const showQueueError = (message) => {
    queueErrorText.textContent = message;
    queueError.hidden = false;
  };

  const enqueueSearchItem = async (item, btn, isStale) => {
    btn.disabled = true;
    btn.textContent = "Adding...";
    queueError.hidden = true;
    try {
      const res = await fetch(`${base}/queue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${guestToken}`,
        },
        body: JSON.stringify({ albumId: item.albumId, trackId: item.trackId }),
      });
      const data = await res.json().catch(() => ({}));
      if (isStale()) return;
      if (!res.ok) {
        showQueueError(data?.message || "Couldn't add that track.");
        btn.textContent = "Retry";
        btn.disabled = false;
        return;
      }
      const wasFocused = document.activeElement === btn;
      btn.replaceWith(el("span", "q-status", "Queued"));
      if (wasFocused) focusFallbackControl();
    } catch {
      if (isStale()) return;
      showQueueError("Couldn't reach the host's server.");
      btn.textContent = "Retry";
      btn.disabled = false;
    }
  };

  const buildQueueControl = (item, isStale) => {
    if (isTrackQueued(item.albumId, item.trackId)) {
      return el("span", "q-status", "Queued");
    }
    const btn = el("button", "btn btn-secondary btn-sm btn-q", "+ Queue");
    btn.type = "button";
    btn.dataset.queueKey = `${item.albumId}:${item.trackId}`;
    btn.dataset.albumId = String(item.albumId);
    btn.dataset.trackId = String(item.trackId);
    btn.addEventListener("click", () => void enqueueSearchItem(item, btn, isStale));
    return btn;
  };

  const buildSearchResultRow = (item, isStale) =>
    buildTrackRow(
      item.albumId,
      item.title,
      el("div", "track-meta", `${item.artist} · ${item.album}`),
      buildQueueControl(item, isStale),
    );

  const buildBrowseAlbumRow = (album) => {
    const li = el("li");
    const btn = el("button", "track-row row-btn");
    btn.type = "button";
    const thumb = el("span", "track-thumb");
    setThumb(thumb, album.albumId, 128);
    const info = el("span", "track-info");
    const meta = album.year ? `${album.artist} · ${album.year}` : album.artist;
    info.append(el("span", "track-title", album.title), el("span", "track-meta", meta));
    btn.append(thumb, info, createChevronRight());
    btn.addEventListener("click", () => openAlbumView(album.albumId, false));
    li.appendChild(btn);
    return li;
  };

  const buildBrowseArtistSearchRow = (artist) => {
    const li = el("li");
    const btn = el("button", "track-row text-only row-btn");
    btn.type = "button";
    const info = el("span", "track-info");
    const countText = `${artist.albumCount} album${artist.albumCount === 1 ? "" : "s"}`;
    info.append(el("span", "track-title", artist.name), el("span", "track-meta", countText));
    btn.append(info, createChevronRight());
    btn.addEventListener("click", () => openArtistView(artist.artistId));
    li.appendChild(btn);
    return li;
  };

  const buildAlbumCard = (album, metaText) => {
    const btn = el("button", "card");
    btn.type = "button";
    const cover = el("span", "card-cover");
    setThumb(cover, album.albumId, 256);
    const text = el("span", "card-text");
    text.append(
      el("span", "card-title", album.title),
      el("span", "card-meta", metaText ?? album.artist),
    );
    btn.append(cover, text);
    btn.addEventListener("click", () => openAlbumView(album.albumId, false));
    return btn;
  };

  const buildBackBar = (onBack) => {
    const bar = el("div", "back-bar");
    const btn = el("button", "back-btn");
    btn.type = "button";
    btn.append(createChevronLeft(), el("span", "", "Back"));
    btn.addEventListener("click", onBack);
    bar.appendChild(btn);
    return bar;
  };

  const fetchGuestJson = async (path, signal) => {
    const sep = path.includes("?") ? "&" : "?";
    const response = await fetch(`${base}${path}${sep}guest=${encodeURIComponent(guestToken)}`, {
      signal,
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, body };
  };

  const pushBrowseEntry = (entry) => {
    browseStack.push(entry);
    pushedHistoryDepth += 1;
    try {
      history.pushState({ loungeBrowseDepth: browseStack.length }, "");
    } catch {}
  };

  const popBrowseView = () => {
    if (searchInput.value.trim()) {
      searchInput.value = "";
      searchSeq += 1;
      clearTimeout(searchTimer);
      abortPendingSearch();
      clearSearchUi();
      if (isBrowseSupported()) {
        browseRegion.hidden = false;
        renderBrowseView();
      }
      return;
    }
    if (!browseStack.length) return;
    if (pushedHistoryDepth > 0) {
      history.back();
      return;
    }
    browseStack.pop();
    browseViewError = "";
    browseViewLoading = false;
    renderBrowseView();
  };

  window.addEventListener("popstate", () => {
    if (pushedHistoryDepth > 0) pushedHistoryDepth -= 1;
    if (!browseStack.length) return;
    browseStack.pop();
    browseSeq += 1;
    abortPendingBrowse();
    browseViewError = "";
    browseViewLoading = false;
    renderBrowseView();
  });

  const runBrowseRequest = async (path, onResult, onFail) => {
    if (!guestToken || !currentLounge?.guestQueueEnabled) return;
    const seq = ++browseSeq;
    abortPendingBrowse();
    const controller = new AbortController();
    browseAbort = controller;
    try {
      const { ok, body } = await fetchGuestJson(path, controller.signal);
      if (seq !== browseSeq) return;
      onResult(ok, body);
      renderBrowseView();
    } catch (error) {
      if (error?.name !== "AbortError" && seq === browseSeq) {
        onFail("Couldn't reach the host's server.");
        renderBrowseView();
      }
    } finally {
      if (browseAbort === controller) browseAbort = null;
    }
  };

  const loadRecentAlbums = async () => {
    if (!isBrowseSupported()) return;
    recentState = { status: "loading", albums: [], error: "" };
    renderBrowseView();
    await runBrowseRequest(
      "/albums?offset=0&limit=12",
      (ok, body) => {
        recentState = ok
          ? { status: "ready", albums: Array.isArray(body?.albums) ? body.albums : [], error: "" }
          : {
              status: "error",
              albums: [],
              error: body?.message || "Couldn't load the host's Library.",
            };
      },
      (message) => {
        recentState = { status: "error", albums: [], error: message };
      },
    );
  };

  const loadArtistsPage = async (offset, append) => {
    artistsState = append
      ? { ...artistsState, loadingMore: true }
      : { ...createArtistsState(), status: "loading" };
    renderBrowseView();
    await runBrowseRequest(
      `/artists?offset=${offset}&limit=24`,
      (ok, body) => {
        if (!ok) {
          artistsState = {
            ...artistsState,
            status: append ? "ready" : "error",
            loadingMore: false,
            error: body?.message || "Couldn't load artists.",
          };
          return;
        }
        const nextItems = Array.isArray(body?.artists) ? body.artists : [];
        artistsState = {
          status: "ready",
          artists: append ? [...artistsState.artists, ...nextItems] : nextItems,
          nextOffset: typeof body?.nextOffset === "number" ? body.nextOffset : Number.NaN,
          loadingMore: false,
          error: "",
        };
      },
      (message) => {
        artistsState = {
          ...artistsState,
          status: append ? "ready" : "error",
          loadingMore: false,
          error: message,
        };
      },
    );
  };

  const openArtistsView = () => {
    if (!currentLounge?.guestQueueEnabled) return;
    searchInput.value = "";
    clearSearchUi();
    browseRegion.hidden = false;
    pushBrowseEntry({ type: "artists" });
    if (artistsState.status === "ready") {
      renderBrowseView();
    } else {
      void loadArtistsPage(0, false);
    }
  };

  const loadArtistDetail = async (artistId) => {
    browseViewLoading = true;
    browseViewError = "";
    renderBrowseView();
    await runBrowseRequest(
      `/artists/${artistId}/albums`,
      (ok, body) => {
        browseViewLoading = false;
        if (!ok || !body?.artist) {
          browseViewError = body?.message || "Couldn't load this artist.";
          return;
        }
        artistCache.set(artistId, {
          artist: body.artist,
          albums: Array.isArray(body.albums) ? body.albums : [],
        });
      },
      (message) => {
        browseViewLoading = false;
        browseViewError = message;
      },
    );
  };

  const openArtistView = (artistId) => {
    if (!currentLounge?.guestQueueEnabled || !artistId) return;
    searchInput.value = "";
    clearSearchUi();
    browseRegion.hidden = false;
    pushBrowseEntry({ type: "artist", id: artistId });
    browseViewError = "";
    if (artistCache.has(artistId)) {
      browseViewLoading = false;
      renderBrowseView();
    } else {
      void loadArtistDetail(artistId);
    }
  };

  const loadAlbumDetail = async (albumId) => {
    browseViewLoading = true;
    browseViewError = "";
    renderBrowseView();
    await runBrowseRequest(
      `/albums/${albumId}`,
      (ok, body) => {
        browseViewLoading = false;
        if (!ok || !body?.album) {
          browseViewError = body?.message || "Couldn't load this album.";
          return;
        }
        albumCache.set(albumId, {
          album: body.album,
          tracks: Array.isArray(body.tracks) ? body.tracks : [],
        });
      },
      (message) => {
        browseViewLoading = false;
        browseViewError = message;
      },
    );
  };

  const openAlbumView = (albumId, scrollToAdd) => {
    if (!currentLounge?.guestQueueEnabled || !albumId || !isBrowseSupported()) return;
    searchInput.value = "";
    clearSearchUi();
    browseRegion.hidden = false;
    const top = browseStack[browseStack.length - 1];
    if (top?.type !== "album" || top.id !== albumId) {
      pushBrowseEntry({ type: "album", id: albumId });
    }
    browseViewError = "";
    if (albumCache.has(albumId)) {
      browseViewLoading = false;
      renderBrowseView();
    } else {
      void loadAlbumDetail(albumId);
    }
    if (scrollToAdd) {
      searchSection.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  };

  const renderBrowseError = (message, onRetry) => {
    const row = el("div", "inline-error");
    row.setAttribute("role", "alert");
    row.append(el("span", "", message));
    const retry = el("button", "btn btn-ghost btn-sm", "Try again");
    retry.type = "button";
    retry.addEventListener("click", onRetry);
    row.appendChild(retry);
    return row;
  };

  const renderBrowseLanding = () => {
    const hostName = currentLounge?.hostName || hostNameFallback;
    if (recentState.status === "loading" || recentState.status === "idle") {
      searchBox.hidden = false;
      browseRegion.appendChild(el("p", "muted", "Loading Library..."));
      return;
    }
    if (recentState.status === "error") {
      searchBox.hidden = false;
      browseRegion.appendChild(renderBrowseError(recentState.error, () => void loadRecentAlbums()));
      return;
    }
    if (!recentState.albums.length) {
      searchBox.hidden = true;
      browseRegion.appendChild(el("p", "muted", `No tracks in ${hostName}'s Library yet.`));
      return;
    }
    searchBox.hidden = false;
    const wrap = el("div", "stack");
    wrap.appendChild(el("h3", "group-heading", "Recently added"));
    const grid = el("div", "recent-grid");
    for (const album of recentState.albums) {
      grid.appendChild(buildAlbumCard(album));
    }
    wrap.appendChild(grid);
    const azBtn = el("button", "az-entry");
    azBtn.type = "button";
    azBtn.append(el("span", "", "Artists A–Z"), createChevronRight());
    azBtn.addEventListener("click", openArtistsView);
    wrap.appendChild(azBtn);
    browseRegion.appendChild(wrap);
  };

  const renderBrowseArtists = () => {
    searchBox.hidden = false;
    const wrap = el("div", "stack");
    wrap.appendChild(buildBackBar(popBrowseView));
    wrap.appendChild(el("h3", "group-heading", "Artists A–Z"));
    if (artistsState.status === "loading") {
      wrap.appendChild(el("p", "muted", "Loading artists..."));
      browseRegion.appendChild(wrap);
      return;
    }
    if (artistsState.status === "error") {
      wrap.appendChild(renderBrowseError(artistsState.error, () => void loadArtistsPage(0, false)));
      browseRegion.appendChild(wrap);
      return;
    }
    if (!artistsState.artists.length) {
      wrap.appendChild(el("p", "muted", "No artists found."));
      browseRegion.appendChild(wrap);
      return;
    }
    const list = el("ul", "az");
    let lastLetter = "";
    for (const artist of artistsState.artists) {
      const first = (artist.name || "#").charAt(0).toUpperCase();
      const letter = /[A-Z]/.test(first) ? first : "#";
      const show = letter !== lastLetter ? letter : "";
      lastLetter = letter;
      const li = el("li");
      const btn = el("button", "az-row");
      btn.type = "button";
      btn.append(
        el("span", "az-letter", show),
        el("span", "az-name", artist.name),
        el("span", "subtle", String(artist.albumCount)),
        createChevronRight(),
      );
      btn.addEventListener("click", () => openArtistView(artist.artistId));
      li.appendChild(btn);
      list.appendChild(li);
    }
    wrap.appendChild(list);
    if (Number.isFinite(artistsState.nextOffset)) {
      const more = el(
        "button",
        "browse-more",
        artistsState.loadingMore ? "Loading..." : "Show more",
      );
      more.type = "button";
      more.disabled = artistsState.loadingMore;
      more.addEventListener("click", () => void loadArtistsPage(artistsState.nextOffset, true));
      wrap.appendChild(more);
    }
    browseRegion.appendChild(wrap);
  };

  const renderBrowseArtistDetail = (artistId) => {
    searchBox.hidden = false;
    const wrap = el("div", "stack");
    wrap.appendChild(buildBackBar(popBrowseView));
    if (browseViewLoading) {
      wrap.appendChild(el("p", "muted", "Loading artist..."));
      browseRegion.appendChild(wrap);
      return;
    }
    if (browseViewError) {
      wrap.appendChild(renderBrowseError(browseViewError, () => void loadArtistDetail(artistId)));
      browseRegion.appendChild(wrap);
      return;
    }
    const data = artistCache.get(artistId);
    if (!data) return;
    const meta = el("div", "detail-meta");
    meta.append(
      el("h3", "detail-title", data.artist.name),
      el("p", "muted", `${data.albums.length} album${data.albums.length === 1 ? "" : "s"}`),
    );
    wrap.appendChild(meta);
    const grid = el("div", "cover-grid");
    for (const album of data.albums) {
      grid.appendChild(buildAlbumCard(album, album.year ? String(album.year) : ""));
    }
    wrap.appendChild(grid);
    browseRegion.appendChild(wrap);
  };

  const renderBrowseAlbumDetail = (albumId) => {
    searchBox.hidden = false;
    const wrap = el("div", "stack");
    wrap.appendChild(buildBackBar(popBrowseView));
    if (browseViewLoading) {
      wrap.appendChild(el("p", "muted", "Loading album..."));
      browseRegion.appendChild(wrap);
      return;
    }
    if (browseViewError) {
      wrap.appendChild(renderBrowseError(browseViewError, () => void loadAlbumDetail(albumId)));
      browseRegion.appendChild(wrap);
      return;
    }
    const data = albumCache.get(albumId);
    if (!data) return;
    const { album, tracks } = data;
    const head = el("div", "detail-head");
    const art = el("span", "detail-art");
    setThumb(art, album.albumId, 256);
    const meta = el("div", "detail-meta");
    meta.appendChild(el("h3", "detail-title", album.title));
    const sub = el("p", "muted");
    const artistBtn = el("button", "alink", album.artist);
    artistBtn.type = "button";
    artistBtn.addEventListener("click", () => openArtistView(album.artistId));
    sub.appendChild(artistBtn);
    const tail = [
      album.year ? String(album.year) : null,
      `${tracks.length} track${tracks.length === 1 ? "" : "s"}`,
    ]
      .filter(Boolean)
      .join(" · ");
    if (tail) sub.append(document.createTextNode(` · ${tail}`));
    meta.appendChild(sub);
    head.append(art, meta);
    wrap.appendChild(head);

    const list = el("ol", "track-list");
    const viewSeq = browseSeq;
    const isStale = () => viewSeq !== browseSeq || !guestToken || !currentLounge?.guestQueueEnabled;
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      const li = el("li", "track-row numbered");
      const num = track.trackNumber != null ? String(track.trackNumber) : String(i + 1);
      const info = el("span", "track-info");
      info.appendChild(el("span", "track-title", track.title));
      li.append(
        el("span", "tnum", num),
        info,
        el("span", "time-label", track.durationMs ? formatTime(track.durationMs) : ""),
        buildQueueControl(track, isStale),
      );
      list.appendChild(li);
    }
    wrap.appendChild(list);
    browseRegion.appendChild(wrap);
  };

  const renderBrowseView = () => {
    if (!isBrowseSupported() || !currentLounge?.guestQueueEnabled) {
      browseRegion.hidden = true;
      return;
    }
    if (searchInput.value.trim()) {
      browseRegion.hidden = true;
      return;
    }
    browseRegion.hidden = false;
    browseRegion.textContent = "";
    const top = browseStack[browseStack.length - 1];
    if (!top) {
      renderBrowseLanding();
      return;
    }
    if (top.type === "artists") {
      renderBrowseArtists();
      return;
    }
    if (top.type === "artist") {
      renderBrowseArtistDetail(top.id);
      return;
    }
    if (top.type === "album") {
      renderBrowseAlbumDetail(top.id);
    }
  };

  const appendSearchGroup = (container, heading, items, buildRow) => {
    if (!items.length) return;
    const group = el("div", "stack");
    group.appendChild(el("h3", "group-heading", heading));
    const list = el("ul", "track-list");
    for (const item of items) list.appendChild(buildRow(item));
    group.appendChild(list);
    container.appendChild(group);
  };

  const renderGroupedSearchResults = (body, isStale) => {
    searchError.hidden = true;
    queueError.hidden = true;
    searchLoading.hidden = true;
    searchResultsEl.textContent = "";
    const artists = Array.isArray(body?.artists) ? body.artists : [];
    const albums = Array.isArray(body?.albums) ? body.albums : [];
    const tracks = Array.isArray(body?.results) ? body.results : [];
    if (!artists.length && !albums.length && !tracks.length) {
      searchResultsEl.hidden = true;
      searchEmpty.hidden = false;
      return;
    }
    searchEmpty.hidden = true;
    if (!isBrowseSupported()) {
      for (const item of tracks) searchResultsEl.appendChild(buildSearchResultRow(item, isStale));
      searchResultsEl.hidden = false;
      return;
    }
    const container = el("li", "stack-lg");
    container.appendChild(buildBackBar(popBrowseView));
    appendSearchGroup(container, "Artists", artists, buildBrowseArtistSearchRow);
    appendSearchGroup(container, "Albums", albums, buildBrowseAlbumRow);
    appendSearchGroup(container, "Tracks", tracks, (track) => buildSearchResultRow(track, isStale));
    searchResultsEl.appendChild(container);
    searchResultsEl.hidden = false;
  };

  const isSearchStale = (seq, trimmed) =>
    seq !== searchSeq ||
    !guestToken ||
    !currentLounge?.guestQueueEnabled ||
    searchInput.value.trim() !== trimmed;

  const fetchSearchResults = async (trimmed, signal) => {
    const response = await fetch(
      `${base}/search?q=${encodeURIComponent(trimmed)}&limit=12&guest=${encodeURIComponent(guestToken)}`,
      { signal },
    );
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, body };
  };

  const setSearchLoading = () => {
    searchError.hidden = true;
    searchEmpty.hidden = true;
    browseRegion.hidden = true;
    searchLoading.hidden = !searchResultsEl.hidden;
  };

  const applySearchResponse = (ok, body, isStale) => {
    if (!ok) {
      showSearchError(body?.message || "Couldn't search the host's Library.");
      return;
    }
    renderGroupedSearchResults(body, isStale);
  };

  const runSearch = async (query) => {
    const trimmed = query.trim();
    const seq = ++searchSeq;
    abortPendingSearch();
    if (!trimmed || isSearchStale(seq, trimmed)) {
      clearSearchUi();
      if (isBrowseSupported()) renderBrowseView();
      return;
    }
    const controller = new AbortController();
    searchAbort = controller;
    const isStale = () => isSearchStale(seq, trimmed);
    setSearchLoading();
    try {
      const { ok, body } = await fetchSearchResults(trimmed, controller.signal);
      if (!isStale()) applySearchResponse(ok, body, isStale);
    } catch (error) {
      if (error?.name !== "AbortError" && !isStale()) {
        showSearchError("Couldn't reach the host's server.");
      }
    } finally {
      if (searchAbort === controller) searchAbort = null;
    }
  };

  searchRetry.addEventListener("click", () => void runSearch(searchInput.value));

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchSeq += 1;
    abortPendingSearch();
    if (!searchInput.value.trim()) {
      clearSearchUi();
      if (isBrowseSupported()) renderBrowseView();
      return;
    }
    setSearchLoading();
    searchTimer = setTimeout(() => void runSearch(searchInput.value), 220);
  });

  const restoreSession = async () => {
    const saved = readSavedSession();
    if (!saved) return prefillInviteCode();
    gateSection.hidden = true;
    guestToken = saved.guestToken;
    selfParticipantId = saved.participantId;
    const status = await syncClock();
    if (status !== 200) {
      if (status === 404) {
        showEnded("ended");
      } else {
        resetToGate();
      }
      return;
    }
    roomSection.hidden = false;
    connectEvents();
    startTickLoop();
  };

  void restoreSession();
}
