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
  const listenersEl = q("listeners");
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
  const queueEmpty = q("queue-empty");
  const queueList = q("queue-list");
  const endedTitle = q("ended-title");
  const endedMessage = q("ended-message");

  const NAME_KEY = "aurral:lounge-guest-name";
  const SESSION_KEY = `aurral:lounge-session:${base}`;
  const DRIFT_NUDGE_MIN_MS = 80;
  const DRIFT_SEEK_MS = 450;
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
  let tickTimer = null;

  const abortPendingSearch = () => {
    if (!searchAbort) return;
    searchAbort.abort();
    searchAbort = null;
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

  const resetToGate = () => {
    teardownRoom();
    roomSection.hidden = true;
    endedSection.hidden = true;
    gateSection.hidden = false;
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

  const artUrlFor = (albumId) =>
    albumId && guestToken
      ? `${base}/artwork/${encodeURIComponent(albumId)}?w=160&guest=${encodeURIComponent(guestToken)}`
      : null;

  const createMusicFallback = () => {
    const icon = el("span", "music-fallback-icon");
    icon.setAttribute("aria-hidden", "true");
    return icon;
  };

  const setThumb = (container, albumId) => {
    container.replaceChildren(createMusicFallback());
    const url = artUrlFor(albumId);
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
    setThumb(thumb, albumId);
    const info = el("div", "track-info");
    info.append(el("div", "track-title", titleText), metaNode);
    li.append(thumb, info, trailing);
    return li;
  };

  const renderNowPlaying = (track) => {
    if (!track) {
      nowTitle.textContent = "Waiting for host";
      nowArtist.textContent = "Playback will sync automatically";
      nowArt.replaceChildren(createMusicFallback());
      nowNotice.hidden = true;
      return;
    }
    nowTitle.textContent = track.title;
    nowArtist.textContent = track.album ? `${track.artist} · ${track.album}` : track.artist;
    setThumb(nowArt, track.libraryAlbumId);
    nowNotice.hidden = Boolean(track.guestStreamable);
    if (!track.guestStreamable) {
      nowNotice.textContent = "Host is playing a track that can't be streamed to guests.";
    }
  };

  const renderQueueItems = (queue) => {
    queueList.textContent = "";
    queueEmpty.hidden = queue.length > 0;
    for (const item of queue) {
      const meta = el("div", "track-meta");
      const dotClass = item.addedBy?.isHost
        ? "color-host"
        : `color-${item.addedBy?.colorSlot || 1}`;
      const who =
        item.addedBy?.participantId === selfParticipantId
          ? "Added by you"
          : `Added by ${item.addedBy?.name || "Host"}`;
      meta.append(el("span", `color-dot ${dotClass}`), el("span", "", `${item.artist} · ${who}`));
      queueList.appendChild(
        buildTrackRow(
          item.libraryAlbumId,
          item.title,
          meta,
          el("span", "time-label", formatTime(item.durationMs)),
        ),
      );
    }
  };

  const clearSearchUi = () => {
    searchResultsEl.hidden = true;
    searchResultsEl.textContent = "";
    searchLoading.hidden = true;
    searchEmpty.hidden = true;
    searchError.hidden = true;
    queueError.hidden = true;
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

    searchBox.hidden = !guestQueueEnabled;
    queueLocked.hidden = guestQueueEnabled;
    if (!guestQueueEnabled) {
      searchSeq += 1;
      clearTimeout(searchTimer);
      abortPendingSearch();
      clearSearchUi();
    }

    renderQueueItems(queue);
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
      btn.textContent = "Queued";
    } catch {
      if (isStale()) return;
      showQueueError("Couldn't reach the host's server.");
      btn.textContent = "Retry";
      btn.disabled = false;
    }
  };

  const buildSearchResultRow = (item, isStale) => {
    const btn = el("button", "btn btn-secondary btn-sm", "+ Queue");
    btn.type = "button";
    btn.addEventListener("click", () => void enqueueSearchItem(item, btn, isStale));
    return buildTrackRow(
      item.albumId,
      item.title,
      el("div", "track-meta", `${item.artist} · ${item.album}`),
      btn,
    );
  };

  const renderSearchResults = (results, isStale) => {
    searchError.hidden = true;
    queueError.hidden = true;
    searchLoading.hidden = true;
    searchResultsEl.textContent = "";
    if (!results.length) {
      searchResultsEl.hidden = true;
      searchEmpty.hidden = false;
      return;
    }
    searchEmpty.hidden = true;
    for (const item of results) {
      searchResultsEl.appendChild(buildSearchResultRow(item, isStale));
    }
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
    searchLoading.hidden = !searchResultsEl.hidden;
  };

  const applySearchResponse = (ok, body, isStale) => {
    if (!ok) {
      showSearchError(body?.message || "Couldn't search the host's Library.");
      return;
    }
    renderSearchResults(Array.isArray(body?.results) ? body.results : [], isStale);
  };

  const runSearch = async (query) => {
    const trimmed = query.trim();
    const seq = ++searchSeq;
    abortPendingSearch();
    if (!trimmed || isSearchStale(seq, trimmed)) {
      clearSearchUi();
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
      return;
    }
    setSearchLoading();
    searchTimer = setTimeout(() => void runSearch(searchInput.value), 220);
  });

  const restoreSession = async () => {
    const saved = readSavedSession();
    if (!saved) return;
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
