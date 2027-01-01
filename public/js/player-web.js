/**
 * @fileoverview Trình phát Video Watch Stage (YouTube-style), Mini-Player (`I`), Bookmarks (`B`),
 * Lặp đoạn A–B (`[`/`]`/`\`) & Trình xem ảnh Full-Viewport Lightbox (Zoom/Pan/Xoay/Lật/Slideshow/Filmstrip).
 * Tuân thủ nghiêm ngặt CSP: 0 inline event handler, 0 alert/confirm/prompt.
 */

import { icon } from './icons-web.js';

export function createWebPlayerController({
  $,
  store,
  escapeHtml,
  formatDuration,
  formatBytes,
  getThumbUrl,
  loadThumbIntoEl,
  registerSwStream,
  downloadOriginalFile,
  showToast,
  onMutated,
  openMultiPicker,
  openPromptModal,
}) {
  let currentVideo = null;
  let currentImage = null;
  let queue = [];
  let queueShuffle = localStorage.getItem('emv_web_q_shuffle') === '1';
  let queueRepeat = localStorage.getItem('emv_web_q_repeat') === '1';
  let autoplayNext = localStorage.getItem('emv_web_autoplay') !== '0';
  let playbackSpeed = Number(localStorage.getItem('emv_web_speed') || 1);
  let loopVideo = false;
  let theaterMode = false;
  let miniActive = false;
  let resumeSaveTimer = null;

  // Bookmarks & A-B Loop
  let abA = null;
  let abB = null;
  let abActive = false;

  // Lightbox state
  let lbScale = 1;
  let lbTx = 0;
  let lbTy = 0;
  let lbRot = 0;
  let lbFlipX = 1;
  let lbDragging = false;
  let lbStartX = 0;
  let lbStartY = 0;
  let lbSlideTimer = null;
  let lbSlideSec = 0;
  let lbFilmstrip = false;
  let lbInfoOpen = false;
  let lbQueue = [];

  const getMainVideo = () => $('main-video');

  function renderAbAndBookmarks() {
    const v = getMainVideo();
    const dur = Number(v?.duration || currentVideo?.duration_sec || 0);
    const abBtn = $('btn-yt-abloop');
    if (abBtn) {
      if (abActive && abA !== null && abB !== null) {
        abBtn.classList.add('active');
        abBtn.innerHTML = `${icon('repeat', 14)}<span>${formatDuration(abA)}–${formatDuration(abB)}</span>`;
      } else if (abA !== null) {
        abBtn.classList.add('active');
        abBtn.innerHTML = `${icon('repeat', 14)}<span>A: ${formatDuration(abA)} → B</span>`;
      } else {
        abBtn.classList.remove('active');
        abBtn.innerHTML = `${icon('repeat', 14)}<span>Lặp A–B</span>`;
      }
    }

    const bar = $('yt-ab-overlay');
    if (bar) {
      if (abA === null || dur <= 0) {
        bar.classList.add('hidden');
      } else {
        const leftPct = Math.max(0, Math.min(100, (abA / dur) * 100));
        const widthPct = abActive && abB !== null && abB > abA ? Math.max(0.8, ((abB - abA) / dur) * 100) : 0.6;
        bar.style.left = `${leftPct}%`;
        bar.style.width = `${widthPct}%`;
        bar.classList.remove('hidden');
      }
    }

    const bms = currentVideo ? store.listBookmarks(currentVideo.object_id) : [];
    const strip = $('yt-bookmarks-bar');
    if (strip) {
      if (!bms.length) {
        strip.classList.add('hidden');
        strip.innerHTML = '';
      } else {
        strip.classList.remove('hidden');
        strip.innerHTML =
          `<span class="yt-bm-head">${icon('bookmark', 13)} Mốc (${bms.length}):</span>` +
          `<div class="yt-bm-chips">${bms
            .map(
              (bm) => `<div class="yt-bm-chip" data-bm-id="${bm.bookmark_id}">
                <button type="button" class="yt-bm-jump" data-seek-sec="${bm.time_sec}">
                  <span class="yt-bm-time">${formatDuration(bm.time_sec)}</span>
                  <span>${escapeHtml(bm.label)}</span>
                </button>
                <button type="button" class="yt-bm-edit" data-bm-id="${bm.bookmark_id}" title="Đổi tên">${icon('edit', 11)}</button>
                <button type="button" class="yt-bm-del" data-bm-id="${bm.bookmark_id}" title="Xóa">${icon('x', 11)}</button>
              </div>`
            )
            .join('')}</div>`;
      }
    }
  }

  function renderVideoInfoCard() {
    const panel = $('player-side-panel');
    if (!panel || !currentVideo) return;
    const f = currentVideo;
    const tagChips = (f.tag_ids || [])
      .map((id) => store.tags.find((t) => t.tag_id === id))
      .filter(Boolean)
      .map((t) => `<span class="chip-mini" style="border-color:${escapeHtml(t.color_hex)}">#${escapeHtml(t.tag_name)}</span>`)
      .join('');
    const plChips = (f.playlist_ids || [])
      .map((id) => store.playlists.find((p) => p.playlist_id === id))
      .filter(Boolean)
      .map((p) => `<span class="chip-mini">♫ ${escapeHtml(p.title)}</span>`)
      .join('');

    panel.innerHTML = `
      <div class="info-meta-row">
        <span>${formatBytes(f.original_size)}</span>
        ${f.width ? `<span>· ${f.width}×${f.height}</span>` : ''}
        ${f.video_codec ? `<span>· ${escapeHtml(f.video_codec.toUpperCase())}</span>` : ''}
        <span>· ${escapeHtml(f.virtual_folder)}</span>
        ${f.desired_replicas >= 2 ? '<span class="badge badge-ok">2x Mirror</span>' : ''}
      </div>
      <div class="info-chips-row">${tagChips}${plChips}</div>
      <div class="info-notes-wrap">
        <textarea id="yt-notes-input" class="input" rows="2" placeholder="Ghi chú cho video này...">${escapeHtml(f.notes || '')}</textarea>
        <button type="button" id="btn-yt-save-notes" class="btn btn-sm">Lưu ghi chú</button>
      </div>`;
    panel.querySelector('#btn-yt-save-notes')?.addEventListener('click', () => {
      store.setFileNotes(f.file_id, panel.querySelector('#yt-notes-input')?.value || '');
      onMutated?.();
      showToast('Đã lưu ghi chú');
    });
  }

  function renderUpNext() {
    const listEl = $('yt-upnext-list');
    if (!listEl) return;
    const q = ($('upnext-filter')?.value || '').trim().toLowerCase();
    const filtered = queue.filter(
      (f) => f.media_kind === 'VIDEO' && (!q || f.display_name.toLowerCase().includes(q))
    );
    if (!filtered.length) {
      listEl.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px">Không có video khác trong danh sách.</div>';
      return;
    }
    listEl.innerHTML = filtered
      .map((f) => {
        const active = currentVideo && f.file_id === currentVideo.file_id;
        const cached = getThumbUrl(f);
        return `<button type="button" class="yt-up-item ${active ? 'active' : ''}" data-up-fid="${f.file_id}">
          <div class="yt-up-thumb">
            <img data-up-img="${f.file_id}" src="${escapeHtml(cached)}" class="${cached ? 'is-loaded' : ''}" alt="" />
            <span class="yt-up-dur">${formatDuration(f.duration_sec)}</span>
          </div>
          <div class="yt-up-info">
            <div class="yt-up-title">${escapeHtml(f.display_name)}</div>
            <div class="yt-up-meta">${formatBytes(f.original_size)} · ${escapeHtml(f.virtual_folder)}</div>
          </div>
        </button>`;
      })
      .join('');
    listEl.querySelectorAll('img[data-up-img]').forEach((img) => {
      if (!img.classList.contains('is-loaded')) {
        const f = store.fileById.get(Number(img.dataset.upImg));
        if (f) loadThumbIntoEl(img, f);
      }
    });
  }

  function syncVideoActionPills() {
    if (!currentVideo) return;
    const favBtn = $('btn-yt-fav');
    if (favBtn) {
      favBtn.classList.toggle('active', Boolean(currentVideo.is_favorite));
      favBtn.innerHTML = `${icon(currentVideo.is_favorite ? 'starFill' : 'star', 15)}<span>${currentVideo.is_favorite ? 'Đã thích' : 'Yêu thích'}</span>`;
    }
    const privBtn = $('btn-yt-priv');
    if (privBtn) {
      privBtn.classList.toggle('hidden', !store.privateUnlocked);
      privBtn.classList.toggle('active', Boolean(currentVideo.is_hidden_vault));
      privBtn.innerHTML = `${icon(currentVideo.is_hidden_vault ? 'lock' : 'unlock', 15)}<span>${currentVideo.is_hidden_vault ? 'Bỏ Riêng tư' : 'Riêng tư'}</span>`;
    }
    $('btn-queue-shuffle')?.classList.toggle('active', queueShuffle);
    $('btn-queue-repeat')?.classList.toggle('active', queueRepeat);
    if ($('chk-autoplay-next')) $('chk-autoplay-next').checked = autoplayNext;
    $('btn-loop-video')?.classList.toggle('active', loopVideo);
    if ($('btn-loop-video')) $('btn-loop-video').textContent = loopVideo ? 'Bật' : 'Tắt';
    document.querySelectorAll('#sg-speed-pills .sg-pill').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.speed) === playbackSpeed);
    });
    $('yt-watch-grid')?.classList.toggle('theater', theaterMode);
  }

  function playStep(delta) {
    const vids = queue.filter((f) => f.media_kind === 'VIDEO');
    if (!vids.length || !currentVideo) return;
    if (queueShuffle && delta > 0 && vids.length > 1) {
      const others = vids.filter((x) => x.file_id !== currentVideo.file_id);
      openVideo(others[Math.floor(Math.random() * others.length)], queue);
      return;
    }
    const idx = vids.findIndex((x) => x.file_id === currentVideo.file_id);
    if (idx === -1) return;
    let nextIdx = idx + delta;
    if (nextIdx >= vids.length) nextIdx = queueRepeat ? 0 : -1;
    if (nextIdx < 0) nextIdx = queueRepeat ? vids.length - 1 : -1;
    if (nextIdx >= 0) openVideo(vids[nextIdx], queue);
  }

  function setMiniPlayer(active) {
    const v = getMainVideo();
    const modal = $('player-modal');
    const mini = $('yt-mini-player');
    const miniSlot = $('yt-mini-stage-slot');
    const fullSlot = $('video-stage-slot');
    if (!v || !modal || !mini || !miniSlot || !fullSlot) return;

    miniActive = Boolean(active && currentVideo);
    if (miniActive) {
      miniSlot.appendChild(v);
      $('yt-mini-title').textContent = currentVideo.display_name;
      modal.classList.add('hidden');
      mini.classList.remove('hidden');
      document.body.classList.remove('media-stage-open');
    } else {
      fullSlot.prepend(v);
      mini.classList.add('hidden');
      if (currentVideo) {
        modal.classList.remove('hidden');
        document.body.classList.add('media-stage-open');
      }
    }
  }

  async function openVideo(file, contextList = null) {
    if (!file) return;
    const dekHex = store.getMediaDekHex(file);
    if (!dekHex) return showToast('Chưa có khóa giải mã cho video này');
    closeLightbox();
    currentVideo = file;
    queue = Array.isArray(contextList) && contextList.length ? contextList : store.files.filter((f) => !f.is_trashed && f.is_hidden_vault === file.is_hidden_vault);
    abA = null;
    abB = null;
    abActive = false;
    store.touchOpened(file.file_id);

    await registerSwStream(file, dekHex);
    const v = getMainVideo();
    if (miniActive) setMiniPlayer(false);

    $('player-title').textContent = file.display_name;
    $('player-top-label').textContent = `${file.virtual_folder} / ${file.display_name}`;
    const metaBadge = $('player-meta-badge');
    if (metaBadge) {
      metaBadge.textContent = file.desired_replicas >= 2 ? 'DIRECT 206 · 2x' : 'DIRECT 206';
    }

    const resumeAt = file.resume_position_sec > 3 && (!file.duration_sec || file.resume_position_sec < file.duration_sec - 12)
      ? file.resume_position_sec
      : 0;
    v.src = `/sw-stream/${encodeURIComponent(file.object_id)}?v=${Date.now()}`;
    v.playbackRate = playbackSpeed;
    v.loop = loopVideo;
    v.onloadedmetadata = () => {
      if (resumeAt > 0 && resumeAt < (v.duration || Infinity)) {
        v.currentTime = resumeAt;
      }
      renderAbAndBookmarks();
      v.play().catch(() => {});
    };

    syncVideoActionPills();
    renderVideoInfoCard();
    renderUpNext();
    renderAbAndBookmarks();
    $('player-modal').classList.remove('hidden');
    document.body.classList.add('media-stage-open');

    clearInterval(resumeSaveTimer);
    resumeSaveTimer = setInterval(() => {
      if (currentVideo && !v.paused && v.currentTime > 3) {
        store.saveResumePosition(currentVideo.file_id, v.currentTime);
        onMutated?.({ silent: true });
      }
    }, 8000);
  }

  function closeVideo() {
    clearInterval(resumeSaveTimer);
    resumeSaveTimer = null;
    const v = getMainVideo();
    if (currentVideo && v && v.currentTime > 3) {
      store.saveResumePosition(currentVideo.file_id, v.currentTime);
      onMutated?.({ silent: true });
    }
    if (v) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    if (miniActive) {
      const fullSlot = $('video-stage-slot');
      if (fullSlot && v) fullSlot.prepend(v);
      miniActive = false;
    }
    currentVideo = null;
    $('player-modal')?.classList.add('hidden');
    $('yt-mini-player')?.classList.add('hidden');
    document.body.classList.remove('media-stage-open');
  }

  // ==================== LIGHTBOX ẢNH FULL-VIEWPORT ====================

  function applyLbTransform() {
    const img = $('lightbox-img');
    if (!img) return;
    img.style.transform = `translate3d(${lbTx}px, ${lbTy}px, 0) scale(${lbScale}) rotate(${lbRot}deg) scaleX(${lbFlipX})`;
  }

  function resetLbTransform() {
    lbScale = 1;
    lbTx = 0;
    lbTy = 0;
    lbRot = 0;
    lbFlipX = 1;
    applyLbTransform();
  }

  function setLbSlideshow(sec) {
    clearInterval(lbSlideTimer);
    lbSlideTimer = null;
    lbSlideSec = Number(sec) || 0;
    document.querySelectorAll('#lb-slideshow-pills .sg-pill').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.sec) === lbSlideSec);
    });
    if (lbSlideSec > 0) {
      lbSlideTimer = setInterval(() => lbStep(1), lbSlideSec * 1000);
    }
  }

  function renderLbFilmstrip() {
    const strip = $('lightbox-filmstrip');
    if (!strip) return;
    strip.classList.toggle('hidden', !lbFilmstrip);
    if (!lbFilmstrip) return;
    strip.innerHTML = lbQueue
      .slice(0, 60)
      .map((f) => {
        const active = currentImage && f.file_id === currentImage.file_id;
        const cached = getThumbUrl(f);
        return `<button type="button" class="lb-strip-item ${active ? 'active' : ''}" data-lb-fid="${f.file_id}">
          <img data-lb-img="${f.file_id}" src="${escapeHtml(cached)}" class="${cached ? 'is-loaded' : ''}" alt="" />
        </button>`;
      })
      .join('');
    strip.querySelectorAll('img[data-lb-img]').forEach((img) => {
      if (!img.classList.contains('is-loaded')) {
        const f = store.fileById.get(Number(img.dataset.lbImg));
        if (f) loadThumbIntoEl(img, f);
      }
    });
  }

  function renderLbInfo() {
    const side = $('lightbox-side-panel');
    if (!side || !currentImage) return;
    side.classList.toggle('hidden', !lbInfoOpen);
    if (!lbInfoOpen) return;
    const f = currentImage;
    side.innerHTML = `
      <div class="dp-title">${escapeHtml(f.display_name)}</div>
      <div class="dp-sub">${formatBytes(f.original_size)} ${f.width ? `· ${f.width}×${f.height}` : ''}</div>
      <div class="dp-kv"><span>Thư mục</span><span>${escapeHtml(f.virtual_folder)}</span></div>
      <div class="dp-kv"><span>Định dạng</span><span>${escapeHtml(f.mime_type)}</span></div>
      <div class="dp-kv"><span>Sao lưu</span><span>${f.desired_replicas >= 2 ? '2x Mirror' : '1x Drive'}</span></div>
      <div style="margin-top:10px">
        <button type="button" id="btn-lb-side-tags" class="btn btn-sm" style="width:100%">Gắn / Sửa thẻ</button>
      </div>`;
    side.querySelector('#btn-lb-side-tags')?.addEventListener('click', () => openMultiPicker?.('tags', [f.file_id]));
  }

  function lbStep(delta) {
    if (!lbQueue.length || !currentImage) return;
    const idx = lbQueue.findIndex((x) => x.file_id === currentImage.file_id);
    if (idx === -1) return;
    const nextIdx = (idx + delta + lbQueue.length) % lbQueue.length;
    openImage(lbQueue[nextIdx], lbQueue);
  }

  async function openImage(file, contextList = null) {
    if (!file) return;
    const dekHex = store.getMediaDekHex(file);
    if (!dekHex) return showToast('Chưa có khóa giải mã cho ảnh này');
    closeVideo();
    currentImage = file;
    lbQueue = (Array.isArray(contextList) && contextList.length
      ? contextList
      : store.files.filter((f) => !f.is_trashed && f.is_hidden_vault === file.is_hidden_vault)
    ).filter((f) => f.media_kind === 'IMAGE');
    store.touchOpened(file.file_id);
    resetLbTransform();

    await registerSwStream(file, dekHex);
    $('lightbox-title').textContent = file.display_name;
    const img = $('lightbox-img');
    const spin = $('lightbox-spinner');
    spin?.classList.remove('hidden');
    img.onload = () => spin?.classList.add('hidden');
    img.onerror = () => {
      spin?.classList.add('hidden');
      showToast('Không giải mã được ảnh từ Google Drive');
    };
    img.src = `/sw-image/${encodeURIComponent(file.object_id)}?v=${Date.now()}`;
    $('btn-lb-fav')?.classList.toggle('active', Boolean(file.is_favorite));
    renderLbFilmstrip();
    renderLbInfo();
    $('lightbox-modal').classList.remove('hidden');
    document.body.classList.add('media-stage-open');
  }

  function closeLightbox() {
    setLbSlideshow(0);
    currentImage = null;
    const img = $('lightbox-img');
    if (img) img.removeAttribute('src');
    $('lightbox-modal')?.classList.add('hidden');
    if (!currentVideo || miniActive) document.body.classList.remove('media-stage-open');
  }

  function addInstantBookmark() {
    const v = getMainVideo();
    if (!currentVideo || !v) return;
    const bm = store.addBookmark(currentVideo.object_id, v.currentTime || 0);
    onMutated?.();
    renderAbAndBookmarks();
    showToast(`Đã gắn mốc ${formatDuration(bm.time_sec)}`);
  }

  function bindEvents() {
    const v = getMainVideo();
    $('btn-back-player')?.addEventListener('click', closeVideo);
    $('btn-prev-video')?.addEventListener('click', () => playStep(-1));
    $('btn-next-video')?.addEventListener('click', () => playStep(1));
    $('btn-yt-theater')?.addEventListener('click', () => { theaterMode = !theaterMode; syncVideoActionPills(); });
    $('btn-yt-mini')?.addEventListener('click', () => setMiniPlayer(true));
    $('btn-mini-expand')?.addEventListener('click', () => setMiniPlayer(false));
    $('btn-mini-close')?.addEventListener('click', closeVideo);
    $('btn-mini-prev')?.addEventListener('click', () => playStep(-1));
    $('btn-mini-next')?.addEventListener('click', () => playStep(1));
    $('btn-yt-fs')?.addEventListener('click', () => {
      const stage = $('video-stage');
      if (!document.fullscreenElement) stage?.requestFullscreen?.().catch(() => {});
      else document.exitFullscreen?.().catch(() => {});
    });
    $('btn-os-pip')?.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (v?.requestPictureInPicture) await v.requestPictureInPicture();
      } catch {}
    });
    $('btn-yt-fav')?.addEventListener('click', () => {
      if (!currentVideo) return;
      store.setFilesFavorite([currentVideo.file_id], !currentVideo.is_favorite);
      onMutated?.();
      syncVideoActionPills();
    });
    $('btn-yt-priv')?.addEventListener('click', () => {
      if (!currentVideo || !store.privateUnlocked) return;
      const next = !currentVideo.is_hidden_vault;
      store.setFilesPrivate([currentVideo.file_id], next);
      onMutated?.();
      syncVideoActionPills();
      showToast(next ? 'Đã chuyển vào Riêng tư' : 'Đã chuyển ra Thường');
    });
    $('btn-yt-bookmark')?.addEventListener('click', addInstantBookmark);
    $('btn-yt-abloop')?.addEventListener('click', () => {
      if (!currentVideo || !v) return;
      const cur = v.currentTime || 0;
      if (abA === null) { abA = cur; showToast(`Điểm A: ${formatDuration(cur)}`); }
      else if (!abActive) {
        if (cur <= abA + 0.25) return showToast('Điểm B phải lớn hơn Điểm A');
        abB = cur;
        abActive = true;
        showToast(`Lặp A–B: ${formatDuration(abA)} → ${formatDuration(abB)}`);
      } else {
        abA = null; abB = null; abActive = false;
        showToast('Đã tắt lặp A–B');
      }
      renderAbAndBookmarks();
    });
    $('btn-yt-tags')?.addEventListener('click', () => {
      if (currentVideo) openMultiPicker?.('tags', [currentVideo.file_id], renderVideoInfoCard);
    });
    $('btn-yt-playlist')?.addEventListener('click', () => {
      if (currentVideo) openMultiPicker?.('playlists', [currentVideo.file_id], renderVideoInfoCard);
    });
    $('btn-yt-download')?.addEventListener('click', () => {
      if (currentVideo) downloadOriginalFile(currentVideo);
    });
    $('btn-queue-shuffle')?.addEventListener('click', () => {
      queueShuffle = !queueShuffle;
      localStorage.setItem('emv_web_q_shuffle', queueShuffle ? '1' : '0');
      syncVideoActionPills();
    });
    $('btn-queue-repeat')?.addEventListener('click', () => {
      queueRepeat = !queueRepeat;
      localStorage.setItem('emv_web_q_repeat', queueRepeat ? '1' : '0');
      syncVideoActionPills();
    });
    $('chk-autoplay-next')?.addEventListener('change', (ev) => {
      autoplayNext = ev.target.checked;
      localStorage.setItem('emv_web_autoplay', autoplayNext ? '1' : '0');
    });
    $('btn-loop-video')?.addEventListener('click', () => {
      loopVideo = !loopVideo;
      if (v) v.loop = loopVideo;
      syncVideoActionPills();
    });
    $('sg-speed-pills')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.sg-pill[data-speed]');
      if (!btn) return;
      playbackSpeed = Number(btn.dataset.speed) || 1;
      localStorage.setItem('emv_web_speed', String(playbackSpeed));
      if (v) v.playbackRate = playbackSpeed;
      syncVideoActionPills();
    });
    $('upnext-filter')?.addEventListener('input', renderUpNext);
    $('yt-upnext-list')?.addEventListener('click', (ev) => {
      const item = ev.target.closest('.yt-up-item[data-up-fid]');
      if (!item) return;
      const f = store.fileById.get(Number(item.dataset.upFid));
      if (f) openVideo(f, queue);
    });
    $('yt-bookmarks-bar')?.addEventListener('click', (ev) => {
      const jump = ev.target.closest('.yt-bm-jump[data-seek-sec]');
      if (jump && v) { v.currentTime = Number(jump.dataset.seekSec || 0); return; }
      const del = ev.target.closest('.yt-bm-del[data-bm-id]');
      if (del) {
        store.deleteBookmark(Number(del.dataset.bmId));
        onMutated?.();
        renderAbAndBookmarks();
        return;
      }
      const edit = ev.target.closest('.yt-bm-edit[data-bm-id]');
      if (edit && currentVideo) {
        const id = Number(edit.dataset.bmId);
        const bm = store.listBookmarks(currentVideo.object_id).find((x) => x.bookmark_id === id);
        if (!bm) return;
        openPromptModal?.({
          title: `Đổi tên mốc (${formatDuration(bm.time_sec)})`,
          label: 'Ghi chú mốc thời gian',
          value: bm.label,
          onConfirm: (val) => {
            store.updateBookmark(id, val);
            onMutated?.();
            renderAbAndBookmarks();
          },
        });
      }
    });

    if (v) {
      v.addEventListener('timeupdate', () => {
        if (abActive && abA !== null && abB !== null && !v.paused && v.currentTime >= abB) {
          v.currentTime = abA;
        }
      });
      v.addEventListener('ended', () => {
        if (currentVideo) store.saveResumePosition(currentVideo.file_id, 0);
        if (autoplayNext && !loopVideo) playStep(1);
      });
    }

    // Lightbox events
    $('btn-close-lightbox')?.addEventListener('click', closeLightbox);
    $('btn-prev-image')?.addEventListener('click', () => lbStep(-1));
    $('btn-next-image')?.addEventListener('click', () => lbStep(1));
    $('btn-lb-rotate')?.addEventListener('click', () => { lbRot = (lbRot + 90) % 360; applyLbTransform(); });
    $('btn-lb-flip')?.addEventListener('click', () => { lbFlipX *= -1; applyLbTransform(); });
    $('btn-lb-reset')?.addEventListener('click', resetLbTransform);
    $('btn-lb-filmstrip')?.addEventListener('click', () => { lbFilmstrip = !lbFilmstrip; renderLbFilmstrip(); });
    $('btn-lb-info')?.addEventListener('click', () => { lbInfoOpen = !lbInfoOpen; renderLbInfo(); });
    $('btn-lb-fav')?.addEventListener('click', () => {
      if (!currentImage) return;
      store.setFilesFavorite([currentImage.file_id], !currentImage.is_favorite);
      onMutated?.();
      $('btn-lb-fav')?.classList.toggle('active', Boolean(currentImage.is_favorite));
    });
    $('btn-lb-download')?.addEventListener('click', () => {
      if (currentImage) downloadOriginalFile(currentImage);
    });
    $('btn-lb-fs')?.addEventListener('click', () => {
      const stage = $('lightbox-stage');
      if (!document.fullscreenElement) stage?.requestFullscreen?.().catch(() => {});
      else document.exitFullscreen?.().catch(() => {});
    });
    $('lb-slideshow-pills')?.addEventListener('click', (ev) => {
      const b = ev.target.closest('.sg-pill[data-sec]');
      if (b) setLbSlideshow(Number(b.dataset.sec));
    });
    $('lightbox-filmstrip')?.addEventListener('click', (ev) => {
      const item = ev.target.closest('.lb-strip-item[data-lb-fid]');
      if (!item) return;
      const f = store.fileById.get(Number(item.dataset.lbFid));
      if (f) openImage(f, lbQueue);
    });

    const lbStage = $('lightbox-stage');
    lbStage?.addEventListener('wheel', (ev) => {
      if (!currentImage) return;
      ev.preventDefault();
      const delta = ev.deltaY > 0 ? -0.18 : 0.18;
      lbScale = Math.max(0.5, Math.min(6, lbScale + delta));
      applyLbTransform();
    }, { passive: false });
    lbStage?.addEventListener('mousedown', (ev) => {
      if (ev.target.closest('button, .lb-strip, .lb-controls')) return;
      lbDragging = true;
      lbStartX = ev.clientX - lbTx;
      lbStartY = ev.clientY - lbTy;
    });
    window.addEventListener('mousemove', (ev) => {
      if (!lbDragging) return;
      lbTx = ev.clientX - lbStartX;
      lbTy = ev.clientY - lbStartY;
      applyLbTransform();
    });
    window.addEventListener('mouseup', () => { lbDragging = false; });
  }

  function handleKeyDown(ev) {
    if (currentVideo && !miniActive && !$('player-modal')?.classList.contains('hidden')) {
      const v = getMainVideo();
      if (ev.code === 'Escape') { closeVideo(); return true; }
      if (ev.code === 'KeyB') { addInstantBookmark(); return true; }
      if (ev.code === 'BracketLeft' && v) { abA = v.currentTime || 0; renderAbAndBookmarks(); showToast(`Điểm A: ${formatDuration(abA)}`); return true; }
      if (ev.code === 'BracketRight' && v) {
        if (abA === null) abA = 0;
        if ((v.currentTime || 0) > abA + 0.25) { abB = v.currentTime; abActive = true; renderAbAndBookmarks(); showToast(`Lặp A–B: ${formatDuration(abA)} → ${formatDuration(abB)}`); }
        return true;
      }
      if (ev.code === 'Backslash') { abA = null; abB = null; abActive = false; renderAbAndBookmarks(); showToast('Đã tắt lặp A–B'); return true; }
      if (ev.code === 'KeyI') { setMiniPlayer(true); return true; }
      if (ev.code === 'KeyT') { theaterMode = !theaterMode; syncVideoActionPills(); return true; }
      if (ev.code === 'KeyF') { $('btn-yt-fs')?.click(); return true; }
      if (ev.code === 'KeyK' || ev.code === 'Space') { ev.preventDefault(); if (v?.paused) v.play(); else v?.pause(); return true; }
      if (ev.code === 'KeyM' && v) { v.muted = !v.muted; return true; }
      if (ev.code === 'ArrowLeft' && v) { v.currentTime = Math.max(0, v.currentTime - 5); return true; }
      if (ev.code === 'ArrowRight' && v) { v.currentTime = Math.min(v.duration || 0, v.currentTime + 5); return true; }
      return false;
    }
    if (currentImage && !$('lightbox-modal')?.classList.contains('hidden')) {
      if (ev.code === 'Escape') { closeLightbox(); return true; }
      if (ev.code === 'ArrowLeft') { lbStep(-1); return true; }
      if (ev.code === 'ArrowRight') { lbStep(1); return true; }
      if (ev.code === 'KeyR') { lbRot = (lbRot + 90) % 360; applyLbTransform(); return true; }
      if (ev.code === 'Digit0') { resetLbTransform(); return true; }
      if (ev.code === 'KeyG') { lbFilmstrip = !lbFilmstrip; renderLbFilmstrip(); return true; }
      if (ev.code === 'KeyF') { $('btn-lb-fs')?.click(); return true; }
      return false;
    }
    return false;
  }

  return {
    bindEvents,
    openVideo,
    openImage,
    closeAll() { closeVideo(); closeLightbox(); },
    pauseForCurtain() { getMainVideo()?.pause?.(); setLbSlideshow(0); },
    isOpen() { return Boolean((currentVideo && !miniActive) || currentImage); },
    handleKeyDown,
  };
}
