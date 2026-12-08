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
  const searchSection = root.querySelector("[data-search-section]");
  const searchInput = root.querySelector("[data-search-input]");
  const searchError = root.querySelector("[data-search-error]");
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

  const tryPlay = () => {
    audio
      .play()
      .then(() => {
        autoplayBanner.hidden = true;
      })
      .catch(() => {
        autoplayBanner.hidden = false;
      });
  };

  const applyDrift = (expectedMs) => {
    if (audio.readyState < 1) return;
    const driftMs = expectedMs - audio.currentTime * 1000;
    const absDrift = Math.abs(driftMs);
    if (absDrift < DRIFT_NUDGE_MIN_MS) {
      audio.playbackRate = 1;
      syncLabel.textContent = "Synced";
      return;
    }
    if (absDrift >= DRIFT_SEEK_MS) {
      audio.playbackRate = 1;
      try {
        audio.currentTime = expectedMs / 1000;
      } catch {}
      syncLabel.textContent = "Syncing";
      return;
    }
    const ratio = (absDrift - DRIFT_NUDGE_MIN_MS) / (DRIFT_SEEK_MS - DRIFT_NUDGE_MIN_MS);
    const delta = Math.min(DRIFT_MAX_DELTA, 0.01 + ratio * 0.02);
    audio.playbackRate = Number((1 + (driftMs > 0 ? delta : -delta)).toFixed(4));
    syncLabel.textContent = "Synced";
  };

  const loadTrackEntry = (track, playback) => {
    loadedEntryId = track.entryId;
    audio.playbackRate = 1;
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
  };

  const pauseAt = (expectedMs) => {
    audio.playbackRate = 1;
    if (!audio.paused) audio.pause();
    if (audio.readyState >= 1 && Math.abs(audio.currentTime * 1000 - expectedMs) > 250) {
      try {
        audio.currentTime = expectedMs / 1000;
      } catch {}
    }
  };

  const syncAudioToState = () => {
    if (!currentLounge || !guestToken) return;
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

  const renderLyrics = () => {
    if (!lyricsOpen) return;
    lyricsBody.textContent = "";
    if (!currentLyrics || !currentLyrics.length) {
      const empty = document.createElement("p");
      empty.className = "subtle";
      empty.textContent = "No lyrics available for this track.";
      lyricsBody.appendChild(empty);
      return;
    }
    const primary = currentLyrics[0];
    const lines = Array.isArray(primary?.line) ? primary.line : [];
    const posMs = currentLounge ? expectedPositionMs(currentLounge.playback) : 0;
    let activeIdx = -1;
    if (primary.synced) {
      for (let i = 0; i < lines.length; i += 1) {
        if (typeof lines[i].start === "number" && lines[i].start <= posMs + (primary.offset || 0)) {
          activeIdx = i;
        }
      }
    }
    lines.forEach((line, index) => {
      const p = document.createElement("p");
      p.className = `lyric-line${index === activeIdx ? " is-active" : ""}`;
      p.textContent = line.value || " ";
      lyricsBody.appendChild(p);
    });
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
    lyricsEntryId = track.entryId;
    lyricsBody.innerHTML = '<p class="subtle">Loading lyrics...</p>';
    try {
      const response = await fetch(`${base}/lyrics/${encodeURIComponent(track.entryId)}`, {
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      if (!response.ok) {
        currentLyrics = [];
      } else {
        const body = await response.json();
        currentLyrics = Array.isArray(body?.lyrics) ? body.lyrics : [];
      }
    } catch {
      currentLyrics = [];
    }
    renderLyrics();
  };

  const artUrlFor = (albumId) =>
    albumId && guestToken
      ? `${base}/artwork/${encodeURIComponent(albumId)}?w=160&guest=${encodeURIComponent(guestToken)}`
      : null;

  const setThumb = (container, albumId) => {
    container.textContent = "";
    const url = artUrlFor(albumId);
    if (!url) {
      container.textContent = "♪";
      return;
    }
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.addEventListener("error", () => {
      container.textContent = "♪";
    });
    container.appendChild(img);
  };

  const renderNowPlaying = (track) => {
    if (!track) {
      nowTitle.textContent = "Waiting for host";
      nowArtist.textContent = "Playback will sync automatically";
      nowArt.textContent = "♪";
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
    topStatus.textContent = `${participants.length} listening`;
    renderNowPlaying(playback?.currentTrack);

    listenersEl.textContent = "";
    for (const person of participants) {
      const chip = document.createElement("span");
      chip.className = "listener-chip";
      const dot = document.createElement("span");
      dot.className = `color-dot ${person.kind === "host" ? "color-host" : `color-${person.colorSlot}`}`;
      chip.appendChild(dot);
      const label = document.createElement("span");
      label.textContent = person.kind === "host" ? `${person.name} (Host)` : person.name;
      chip.appendChild(label);
      listenersEl.appendChild(chip);
    }

    searchSection.hidden = !guestQueueEnabled;
    if (!guestQueueEnabled) {
      searchResultsEl.hidden = true;
      searchError.hidden = true;
    }

    renderQueueItems(queue);
    syncAudioToState();
    void loadLyricsIfNeeded();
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
      if (lyricsOpen && currentLyrics?.[0]?.synced) renderLyrics();
    }, 500);
  };

  const connectEvents = () => {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`${base}/events?guest=${encodeURIComponent(guestToken)}`);
    eventSource.addEventListener("state", (event) => {
      try {
        currentLounge = JSON.parse(event.data);
        renderState();
      } catch {}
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

  const runSearch = async (query) => {
    if (!guestToken || !query.trim()) {
      searchResultsEl.hidden = true;
      searchResultsEl.textContent = "";
      searchError.hidden = true;
      return;
    }
    try {
      const response = await fetch(
        `${base}/search?q=${encodeURIComponent(query.trim())}&limit=12`,
        { headers: { Authorization: `Bearer ${guestToken}` } },
      );
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        searchError.textContent = body?.message || "Couldn't search the host's Library.";
        searchError.hidden = false;
        searchResultsEl.hidden = true;
        return;
      }
      searchError.hidden = true;
      const results = Array.isArray(body?.results) ? body.results : [];
      searchResultsEl.textContent = "";
      if (!results.length) {
        searchResultsEl.hidden = true;
        return;
      }
      for (const item of results) {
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
        btn.className = "btn btn-primary btn-sm";
        btn.textContent = "+ Queue";
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          searchError.hidden = true;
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
            if (!res.ok) {
              searchError.textContent = data?.message || "Couldn't add that track.";
              searchError.hidden = false;
              btn.disabled = false;
              return;
            }
            btn.textContent = "Queued";
          } catch {
            searchError.textContent = "Couldn't reach the host's server.";
            searchError.hidden = false;
            btn.disabled = false;
          }
        });
        li.append(thumb, info, btn);
        searchResultsEl.appendChild(li);
      }
      searchResultsEl.hidden = false;
    } catch {
      searchError.textContent = "Couldn't reach the host's server.";
      searchError.hidden = false;
    }
  };

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void runSearch(searchInput.value), 220);
  });

  window.addEventListener("pagehide", () => {
    if (!guestToken) return;
    navigator.sendBeacon(`${base}/leave?guest=${encodeURIComponent(guestToken)}`, "");
  });
}
