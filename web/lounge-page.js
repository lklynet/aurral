const root = document.querySelector("[data-lounge-base]");
if (root) {
  const base = root.dataset.loungeBase;
  const gateSection = root.querySelector("[data-gate]");
  const roomSection = root.querySelector("[data-room]");
  const endedSection = root.querySelector("[data-ended]");
  const joinForm = root.querySelector("[data-join-form]");
  const codeInput = root.querySelector("[data-code-input]");
  const nameInput = root.querySelector("[data-name-input]");
  const joinError = root.querySelector("[data-join-error]");
  const joinSubmit = root.querySelector("[data-join-submit]");
  const topStatus = document.querySelector("[data-top-status]");
  const roomTitle = root.querySelector("[data-room-title]");
  const syncLabel = root.querySelector("[data-sync-label]");
  const leaveBtn = root.querySelector("[data-leave-btn]");
  const autoplayBanner = root.querySelector("[data-autoplay-banner]");
  const resumeAudioBtn = root.querySelector("[data-resume-audio]");
  const nowArt = root.querySelector("[data-now-art]");
  const nowTitle = root.querySelector("[data-now-title]");
  const nowArtist = root.querySelector("[data-now-artist]");
  const nowNotice = root.querySelector("[data-now-notice]");
  const progressFill = root.querySelector("[data-progress-fill]");
  const timeLabel = root.querySelector("[data-time-label]");
  const lyricsToggle = root.querySelector("[data-lyrics-toggle]");
  const lyricsPanel = root.querySelector("[data-lyrics-panel]");
  const lyricsBody = root.querySelector("[data-lyrics-body]");
  const muteBtn = root.querySelector("[data-mute-btn]");
  const volumeSlider = root.querySelector("[data-volume-slider]");
  const listenersEl = root.querySelector("[data-listeners]");
  const searchBox = root.querySelector("[data-search-box]");
  const queueLocked = root.querySelector("[data-queue-locked]");
  const searchInput = root.querySelector("[data-search-input]");
  const searchError = root.querySelector("[data-search-error]");
  const searchErrorText = root.querySelector("[data-search-error-text]");
  const searchRetry = root.querySelector("[data-search-retry]");
  const queueError = root.querySelector("[data-queue-error]");
  const queueErrorText = root.querySelector("[data-queue-error-text]");
  const searchEmpty = root.querySelector("[data-search-empty]");
  const searchResultsEl = root.querySelector("[data-search-results]");
  const queueEmpty = root.querySelector("[data-queue-empty]");
  const queueList = root.querySelector("[data-queue-list]");
  const endedTitle = root.querySelector("[data-ended-title]");
  const endedMessage = root.querySelector("[data-ended-message]");

  const NAME_KEY = "aurral:lounge-guest-name";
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
  let tickTimer = null;

  try {
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) nameInput.value = savedName;
  } catch {}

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

  const showEnded = (reason) => {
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
    streamConnected = false;
    guestToken = null;
    currentLounge = null;
    gateSection.hidden = true;
    roomSection.hidden = true;
    endedSection.hidden = false;
    topStatus.textContent = "";
    if (reason === "kicked") {
      endedTitle.textContent = "Removed from Lounge";
      endedMessage.textContent = "The host removed you from this Lounge.";
    } else {
      endedTitle.textContent = "Lounge ended";
      endedMessage.textContent = "The host closed this Lounge.";
    }
  };

  const syncClock = async () => {
    if (!guestToken) return;
    try {
      const start = Date.now();
      const response = await fetch(`${base}/time`, {
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      if (!response.ok) return;
      const body = await response.json();
      const rtt = Date.now() - start;
      if (typeof body?.serverTimeMs === "number") {
        clockOffsetMs = body.serverTimeMs + rtt / 2 - Date.now();
      }
    } catch {}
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

  const findActiveLyricIndex = (lines, posMs, offset) => {
    let nextIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const start = lines[i]?.start;
      if (typeof start === "number" && start <= posMs + offset) nextIdx = i;
    }
    return nextIdx;
  };

  const activeSyncedLyrics = () => {
    if (!lyricsOpen || !lyricLineEls.length || !currentLounge) return null;
    const primary = currentLyrics ? currentLyrics[0] : null;
    if (!primary || !primary.synced || !Array.isArray(primary.line)) return null;
    return primary;
  };

  const updateActiveLyric = (onlyWhenPlaying = false) => {
    const primary = activeSyncedLyrics();
    if (!primary) return;
    if (onlyWhenPlaying && !currentLounge.playback.isPlaying) return;
    const posMs = expectedPositionMs(currentLounge.playback);
    const nextIdx = findActiveLyricIndex(primary.line, posMs, primary.offset || 0);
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
    if (!currentLyrics || !currentLyrics.length) {
      const empty = document.createElement("p");
      empty.className = "subtle";
      empty.textContent = "No lyrics available for this track.";
      lyricsBody.appendChild(empty);
      return;
    }
    const primary = currentLyrics[0];
    const lines = Array.isArray(primary?.line) ? primary.line : [];
    for (const line of lines) {
      const p = document.createElement("p");
      p.className = "lyric-line";
      p.textContent = line.value || " ";
      lyricsBody.appendChild(p);
      lyricLineEls.push(p);
    }
    updateActiveLyric();
  };

  const fetchTrackLyrics = async (entryId) => {
    try {
      const response = await fetch(`${base}/lyrics/${encodeURIComponent(entryId)}`, {
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      if (!response.ok) return [];
      const body = await response.json();
      return Array.isArray(body?.lyrics) ? body.lyrics : [];
    } catch {
      return [];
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
    const icon = document.createElement("span");
    icon.className = "music-fallback-icon";
    icon.setAttribute("aria-hidden", "true");
    return icon;
  };

  const setThumb = (container, albumId) => {
    container.replaceChildren(createMusicFallback());
    const url = artUrlFor(albumId);
    if (!url) return;
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.addEventListener("error", () => {
      container.replaceChildren(createMusicFallback());
    });
    container.replaceChildren(img);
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
      const li = document.createElement("li");
      li.className = "track-row";
      const thumb = document.createElement("div");
      thumb.className = "track-thumb";
      setThumb(thumb, item.libraryAlbumId);
      const info = document.createElement("div");
      info.className = "track-info";
      const title = document.createElement("div");
      title.className = "track-title";
      title.textContent = item.title;
      const meta = document.createElement("div");
      meta.className = "track-meta";
      const dot = document.createElement("span");
      dot.className = `color-dot ${item.addedBy?.isHost ? "color-host" : `color-${item.addedBy?.colorSlot || 1}`}`;
      meta.appendChild(dot);
      const who =
        item.addedBy?.participantId === selfParticipantId
          ? "Added by you"
          : `Added by ${item.addedBy?.name || "Host"}`;
      const metaText = document.createElement("span");
      metaText.textContent = `${item.artist} · ${who}`;
      meta.appendChild(metaText);
      info.append(title, meta);
      const dur = document.createElement("span");
      dur.className = "time-label";
      dur.textContent = formatTime(item.durationMs);
      li.append(thumb, info, dur);
      queueList.appendChild(li);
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
      const chip = document.createElement("span");
      chip.className = "listener-item";
      const dot = document.createElement("span");
      dot.className = `color-dot ${person.kind === "host" ? "color-host" : `color-${person.colorSlot}`}`;
      chip.appendChild(dot);
      const label = document.createElement("span");
      label.textContent = person.kind === "host" ? `${person.name} (Host)` : person.name;
      chip.appendChild(label);
      listenersEl.appendChild(chip);
    }

    searchBox.hidden = !guestQueueEnabled;
    queueLocked.hidden = guestQueueEnabled;
    if (!guestQueueEnabled) {
      searchSeq += 1;
      clearTimeout(searchTimer);
      searchResultsEl.hidden = true;
      searchResultsEl.textContent = "";
      searchEmpty.hidden = true;
      searchError.hidden = true;
      queueError.hidden = true;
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
      let reason = "ended";
      try {
        const body = JSON.parse(event.data);
        if (body?.reason) reason = body.reason;
      } catch {}
      showEnded(reason);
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
    searchEmpty.hidden = true;
    searchResultsEl.hidden = true;
  };

  const showQueueError = (message) => {
    queueErrorText.textContent = message;
    queueError.hidden = false;
  };

  const clearSearchUi = () => {
    searchResultsEl.hidden = true;
    searchResultsEl.textContent = "";
    searchEmpty.hidden = true;
    searchError.hidden = true;
    queueError.hidden = true;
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
    const li = document.createElement("li");
    li.className = "track-row";
    const thumb = document.createElement("div");
    thumb.className = "track-thumb";
    setThumb(thumb, item.albumId);
    const info = document.createElement("div");
    info.className = "track-info";
    const title = document.createElement("div");
    title.className = "track-title";
    title.textContent = item.title;
    const meta = document.createElement("div");
    meta.className = "track-meta";
    meta.textContent = `${item.artist} · ${item.album}`;
    info.append(title, meta);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary btn-sm";
    btn.textContent = "+ Queue";
    btn.addEventListener("click", () => void enqueueSearchItem(item, btn, isStale));
    li.append(thumb, info, btn);
    return li;
  };

  const renderSearchResults = (results, isStale) => {
    searchError.hidden = true;
    queueError.hidden = true;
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

  const fetchSearchResults = async (trimmed) => {
    const response = await fetch(`${base}/search?q=${encodeURIComponent(trimmed)}&limit=12`, {
      headers: { Authorization: `Bearer ${guestToken}` },
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, body };
  };

  const runSearch = async (query) => {
    const trimmed = query.trim();
    const seq = ++searchSeq;
    if (isSearchStale(seq, trimmed) || !trimmed) {
      clearSearchUi();
      return;
    }
    const isStale = () => isSearchStale(seq, trimmed);
    try {
      const { ok, body } = await fetchSearchResults(trimmed);
      if (isStale()) return;
      if (!ok) {
        showSearchError(body?.message || "Couldn't search the host's Library.");
        return;
      }
      renderSearchResults(Array.isArray(body?.results) ? body.results : [], isStale);
    } catch {
      if (!isStale()) showSearchError("Couldn't reach the host's server.");
    }
  };

  searchRetry.addEventListener("click", () => void runSearch(searchInput.value));

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchSeq += 1;
    clearSearchUi();
    if (!searchInput.value.trim()) return;
    searchTimer = setTimeout(() => void runSearch(searchInput.value), 220);
  });

  window.addEventListener("pagehide", () => {
    if (!guestToken) return;
    navigator.sendBeacon(`${base}/leave?guest=${encodeURIComponent(guestToken)}`, "");
  });
}
