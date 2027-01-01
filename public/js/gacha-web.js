/**
 * @fileoverview Minigame Mở Hòm CS:GO (Cyber Armory) trên Web — tương thích 100% Desktop PC (`gacha.js`):
 * - Chấm điểm đa tiêu chí 0–100 + nâng hạng theo phần trăm bể (Pool Percentile Boost)
 * - 5 bậc hiếm (GOLD / RED / PINK / PURPLE / BLUE) + Bảo hiểm 15 lượt (Pity)
 * - Băng chuyền 58 ô `translate3d` nội suy Monotone Cubic Hermite khớp 37 tiếng tách của `gacha-spin.mp3`
 * - Quay hàng loạt ×1 / ×5 / ×10 + Mở tất cả + Khói ảo GPU + SFX tải trễ (`preload = 'none'`)
 * - Tuân thủ nghiêm ngặt CSP: 0 inline event handler, 0 alert/confirm/prompt
 */

import { icon } from './icons-web.js';

export const GACHA_TIERS = [
  { id: 'GOLD', label: '★ CỰC HIẾM', rate: 0.03, color: '#fbbf24', bg: 'rgba(251, 191, 36, 0.16)' },
  { id: 'RED', label: 'ĐỎ COVERT', rate: 0.07, color: '#ef4444', bg: 'rgba(239, 68, 68, 0.16)' },
  { id: 'PINK', label: 'HỒNG CLASSIFIED', rate: 0.15, color: '#ec4899', bg: 'rgba(236, 72, 153, 0.16)' },
  { id: 'PURPLE', label: 'TÍM RESTRICTED', rate: 0.25, color: '#a855f7', bg: 'rgba(168, 85, 247, 0.16)' },
  { id: 'BLUE', label: 'XANH MIL-SPEC', rate: 0.5, color: '#3b82f6', bg: 'rgba(59, 130, 246, 0.16)' },
];

const TIER_ORDER = ['GOLD', 'RED', 'PINK', 'PURPLE', 'BLUE'];
const TIER_MAP = Object.fromEntries(GACHA_TIERS.map((t) => [t.id, t]));
const SLOT_PITCH = 164; // 156px + 8px gap
const WIN_INDEX = 48;
const TOTAL_SLOTS = 58;
const SPIN_DURATION_MS = 6820;
const SPIN_MULTI_DURATION_MS = 2650;
const SPIN_LAUNCH_MS = 598;
const HIGH_EFFICIENCY_CODECS = new Set(['hevc', 'h265', 'av1', 'vp9']);

const SPIN_TICK_TIMES_MS = [
  936, 983, 1041, 1110, 1197, 1255, 1354, 1424, 1482, 1551, 1638, 1737, 1824, 1912, 1980, 2067, 2166, 2253, 2332,
  2411, 2538, 2620, 2713, 2794, 2933, 3084, 3224, 3374, 3525, 3700, 3862, 4013, 4256, 4547, 4884, 5302, 5929,
];
const MULTI_TICK_TIMES_MS = SPIN_TICK_TIMES_MS.slice(-17).map(
  (t, _, arr) =>
    Math.round(((t - arr[0] + 180) / (SPIN_DURATION_MS - arr[0] + 180)) * (SPIN_MULTI_DURATION_MS - 360)) + 260
);

export function evaluateMediaTier(file) {
  if (!file) return { score: 0, rankScore: 0, tierId: 'BLUE', resLabel: '', mbps: 0 };
  const w = Number(file.width || 0);
  const h = Number(file.height || 0);
  const size = Number(file.original_size || 0);
  const dur = Number(file.duration_sec || 0);
  const isFav = Boolean(file.is_favorite);
  const hasCurated = Boolean(
    file.has_any_tag ||
      (Array.isArray(file.tag_ids) && file.tag_ids.length > 0) ||
      (Array.isArray(file.playlist_ids) && file.playlist_ids.length > 0)
  );
  const hasNotes = Boolean(file.notes && String(file.notes).trim());
  const isMirrored = Number(file.desired_replicas || 1) >= 2;

  let score = 0;
  let resLabel = '';
  let mbps = 0;
  let tieBonus = 0;

  if (file.media_kind === 'VIDEO') {
    const effRes = w > 0 && h > 0 ? Math.min(w, h) : Math.max(w, h);
    if (effRes >= 2160) { score += 34; resLabel = '4K'; }
    else if (effRes >= 1440) { score += 28; resLabel = '2K'; }
    else if (effRes >= 1080) { score += 22; resLabel = '1080p'; }
    else if (effRes >= 720) { score += 14; resLabel = '720p'; }
    else if (effRes >= 480) { score += 7; resLabel = `${effRes}p`; }
    else if (effRes > 0) { score += 3; resLabel = `${effRes}p`; }

    if (dur >= 3600) score += 22;
    else if (dur >= 1800) score += 18;
    else if (dur >= 900) score += 14;
    else if (dur >= 300) score += 10;
    else if (dur >= 60) score += 6;
    else if (dur > 0) score += 2;

    if (size > 0 && dur > 0) {
      mbps = (size * 8) / (dur * 1_000_000);
      const codec = String(file.video_codec || '').toLowerCase();
      const effMbps = mbps * (HIGH_EFFICIENCY_CODECS.has(codec) ? 1.35 : 1);
      if (effMbps >= 18) score += 14;
      else if (effMbps >= 10) score += 11;
      else if (effMbps >= 5) score += 8;
      else if (effMbps >= 2.5) score += 5;
      else if (effMbps >= 1) score += 3;
      else score += 1;
    }

    if (isFav) score += 16;
    if (Number(file.subtitle_count || 0) > 0) score += 5;
    if (hasCurated) score += 3;
    if (hasNotes) score += 3;
    if (isMirrored) score += 3;
    tieBonus = Math.min(2.99, dur / 7200 + Math.min(1, mbps / 25) + Math.min(0.99, effRes / 4320));
  } else {
    const pixels = w > 0 && h > 0 ? w * h : 0;
    const mp = pixels / 1_000_000;
    const maxSide = Math.max(w, h);
    if (mp >= 16 || maxSide >= 4500) { score += 38; resLabel = mp >= 16 ? `${Math.round(mp)}MP` : '4K+'; }
    else if (mp >= 8 || maxSide >= 3840) { score += 31; resLabel = '4K'; }
    else if (mp >= 4 || maxSide >= 2560) { score += 24; resLabel = '2K'; }
    else if (mp >= 2 || maxSide >= 1920) { score += 17; resLabel = 'FHD'; }
    else if (mp >= 0.9 || maxSide >= 1280) { score += 10; resLabel = 'HD'; }
    else if (maxSide > 0) { score += 4; resLabel = `${maxSide}px`; }

    if (size >= 8 * 1024 * 1024) score += 16;
    else if (size >= 3 * 1024 * 1024) score += 12;
    else if (size >= 1024 * 1024) score += 8;
    else if (size >= 300 * 1024) score += 4;
    else if (size > 0) score += 1;

    if (pixels > 0 && size > 0) {
      const bpp = (size * 8) / pixels;
      if (bpp >= 3.0) score += 16;
      else if (bpp >= 1.5) score += 12;
      else if (bpp >= 0.7) score += 8;
      else if (bpp >= 0.3) score += 4;
      else score += 1;
    }

    if (isFav) score += 18;
    if (hasCurated) score += 4;
    if (hasNotes) score += 4;
    if (isMirrored) score += 4;
    tieBonus = Math.min(2.99, mp / 24 + size / (20 * 1024 * 1024));
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const tierId =
    finalScore >= 74 ? 'GOLD' : finalScore >= 56 ? 'RED' : finalScore >= 38 ? 'PINK' : finalScore >= 22 ? 'PURPLE' : 'BLUE';
  return { score: finalScore, rankScore: score + tieBonus, tierId, resLabel, mbps };
}

export function assignPoolTiers(pool) {
  const result = new Map();
  if (!Array.isArray(pool) || !pool.length) return result;

  const ranked = pool.map((file, idx) => ({ file, idx, evalInfo: evaluateMediaTier(file) }));
  ranked.sort((a, b) => {
    if (b.evalInfo.rankScore !== a.evalInfo.rankScore) return b.evalInfo.rankScore - a.evalInfo.rankScore;
    const sd = Number(b.file.original_size || 0) - Number(a.file.original_size || 0);
    if (sd !== 0) return sd;
    return Number(b.file.duration_sec || 0) - Number(a.file.duration_sec || 0);
  });

  const n = ranked.length;
  const goldCut = n >= 4 ? Math.max(1, Math.round(n * 0.05)) : n >= 2 ? 1 : 0;
  const redCut = n >= 4 ? Math.max(goldCut + 1, Math.round(n * 0.15)) : n >= 2 ? 2 : 0;
  const pinkCut = n >= 4 ? Math.max(redCut + 1, Math.round(n * 0.35)) : n;
  const purpleCut = n >= 4 ? Math.max(pinkCut + 1, Math.round(n * 0.65)) : n;

  for (let i = 0; i < n; i++) {
    const { file, evalInfo } = ranked[i];
    let relTier = 'BLUE';
    if (i < goldCut) relTier = 'GOLD';
    else if (i < redCut) relTier = 'RED';
    else if (i < pinkCut) relTier = 'PINK';
    else if (i < purpleCut) relTier = 'PURPLE';

    const absIdx = TIER_ORDER.indexOf(evalInfo.tierId);
    const relIdx = TIER_ORDER.indexOf(relTier);
    const useRel = relIdx !== -1 && (absIdx === -1 || relIdx < absIdx);
    const tierId = useRel ? relTier : evalInfo.tierId;
    const topPct = Math.max(1, Math.ceil(((i + 1) / n) * 100));
    const key = file.file_id ?? file.object_id ?? i;
    result.set(key, {
      file,
      tierId,
      evalInfo,
      topPct,
      boosted: useRel && n > 1 && (tierId === 'GOLD' || tierId === 'RED'),
    });
  }
  return result;
}

function rollTierWithPity(pityCount, usePity = true) {
  if (usePity && pityCount >= 14) return Math.random() < 0.35 ? 'GOLD' : 'RED';
  const r = Math.random();
  let acc = 0;
  for (const t of GACHA_TIERS) {
    acc += t.rate;
    if (r <= acc) return t.id;
  }
  return 'BLUE';
}

export function pickBatchItems(pool, count = 1, initialPity = 0) {
  if (!Array.isArray(pool) || !pool.length) return { items: [], nextPity: initialPity };
  const assigned = assignPoolTiers(pool);
  const buckets = new Map(TIER_ORDER.map((id) => [id, []]));
  for (const entry of assigned.values()) buckets.get(entry.tierId)?.push(entry);

  let simPity = Number(initialPity) || 0;
  const inBatchIds = new Set();
  const pickedList = [];

  for (let i = 0; i < count; i++) {
    const rolledTier = rollTierWithPity(simPity, true);
    const startIdx = Math.max(0, TIER_ORDER.indexOf(rolledTier));
    const searchOrder = [...TIER_ORDER.slice(startIdx), ...TIER_ORDER.slice(0, startIdx).reverse()];

    let chosen = null;
    let chosenTier = 'BLUE';
    for (const candidateTier of searchOrder) {
      const candidates = buckets.get(candidateTier);
      if (!candidates?.length) continue;
      const fresh = candidates.filter((e) => !inBatchIds.has(e.file.file_id));
      if (!fresh.length) continue;
      chosen = fresh[Math.floor(Math.random() * fresh.length)];
      chosenTier = candidateTier;
      break;
    }
    if (!chosen) {
      for (const candidateTier of searchOrder) {
        const candidates = buckets.get(candidateTier);
        if (!candidates?.length) continue;
        chosen = candidates[Math.floor(Math.random() * candidates.length)];
        chosenTier = candidateTier;
        break;
      }
    }
    if (!chosen) {
      const f = pool[Math.floor(Math.random() * pool.length)];
      chosen = { file: f, evalInfo: evaluateMediaTier(f), topPct: 100, boosted: false };
      chosenTier = chosen.evalInfo.tierId;
    }

    simPity = chosenTier === 'GOLD' || chosenTier === 'RED' ? 0 : simPity + 1;
    if (chosen.file?.file_id !== undefined) inBatchIds.add(chosen.file.file_id);
    pickedList.push({
      file: chosen.file,
      tierId: chosenTier,
      evalInfo: chosen.evalInfo,
      topPct: chosen.topPct,
      boosted: chosen.boosted,
      unlocked: false,
    });
  }

  pickedList.sort((a, b) => {
    const td = TIER_ORDER.indexOf(a.tierId) - TIER_ORDER.indexOf(b.tierId);
    if (td !== 0) return td;
    return (b.evalInfo?.rankScore || 0) - (a.evalInfo?.rankScore || 0);
  });
  return { items: pickedList, nextPity: simPity };
}

function buildMonotoneSpline(times, values) {
  const n = times.length;
  const h = new Float64Array(n - 1);
  const d = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = Math.max(1, times[i + 1] - times[i]);
    d[i] = (values[i + 1] - values[i]) / h[i];
  }
  const m = new Float64Array(n);
  m[0] = 0;
  m[n - 1] = 0;
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  return { times, values, h, m };
}

function evalMonotoneSpline(sp, t, hintIdx = 0) {
  const { times, values, h, m } = sp;
  const n = times.length;
  if (t <= times[0]) return { x: values[0], idx: 0 };
  if (t >= times[n - 1]) return { x: values[n - 1], idx: n - 2 };
  let lo = Math.max(0, Math.min(n - 2, hintIdx));
  if (times[lo] > t) lo = 0;
  while (lo + 1 < n - 1 && times[lo + 1] <= t) lo += 1;
  const s = (t - times[lo]) / h[lo];
  const s2 = s * s;
  const s3 = s2 * s;
  return {
    x:
      (2 * s3 - 3 * s2 + 1) * values[lo] +
      (s3 - 2 * s2 + s) * h[lo] * m[lo] +
      (-2 * s3 + 3 * s2) * values[lo + 1] +
      (s3 - s2) * h[lo] * m[lo + 1],
    idx: lo,
  };
}

export function createWebGachaController({
  $,
  store,
  escapeHtml,
  formatDuration,
  formatBytes,
  getThumbUrl,
  loadThumbIntoEl,
  openFile,
  showToast,
  onMutated,
  openMultiPicker,
}) {
  let muted = localStorage.getItem('emv_web_gacha_muted') === '1';
  let skipAnim = localStorage.getItem('emv_web_gacha_skip') === '1';
  let noRepeat = localStorage.getItem('emv_web_gacha_norepeat') === '1';
  let unwatchedOnly = localStorage.getItem('emv_web_gacha_unwatched') === '1';
  let mediaKind = localStorage.getItem('emv_web_gacha_kind') || 'ALL';
  if (!['ALL', 'VIDEO', 'IMAGE'].includes(mediaKind)) mediaKind = 'ALL';
  let spinCount = Number(localStorage.getItem('emv_web_gacha_batch') || 1);
  if (![1, 5, 10].includes(spinCount)) spinCount = 1;

  const selectedTagIds = new Set();
  let untaggedFilter = false;
  let drawnIds = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem('emv_web_gacha_drawn') || '[]');
    if (Array.isArray(saved)) drawnIds = new Set(saved.map(String));
  } catch {}

  let stats = { total: 0, pity: 0, GOLD: 0, RED: 0, PINK: 0, PURPLE: 0, BLUE: 0 };
  try {
    const savedStats = JSON.parse(localStorage.getItem('emv_web_gacha_stats') || 'null');
    if (savedStats && typeof savedStats.total === 'number') stats = { ...stats, ...savedStats };
  } catch {}

  let history = [];
  try {
    const savedHist = JSON.parse(localStorage.getItem('emv_web_gacha_history') || '[]');
    if (Array.isArray(savedHist)) history = savedHist.filter((x) => !x?.is_hidden_vault).slice(0, 24);
  } catch {}

  // Lazy SFX (chỉ tải khi người dùng thực sự mở Hòm Gacha)
  let sfxLoaded = false;
  let sfxStart = null;
  let sfxSpin = null;
  let sfxReveal = null;
  function ensureSfx() {
    if (sfxLoaded) return;
    sfxLoaded = true;
    sfxStart = new Audio('./assets/sfx/gacha-start.mp3');
    sfxSpin = new Audio('./assets/sfx/gacha-spin.mp3');
    sfxReveal = new Audio('./assets/sfx/gacha-reveal.mp3');
    sfxStart.preload = 'auto';
    sfxSpin.preload = 'auto';
    sfxReveal.preload = 'auto';
    sfxStart.volume = 0.72;
    sfxSpin.volume = 0.75;
    sfxReveal.volume = 0.85;
  }
  function playSfx(audio) {
    if (muted || !audio) return;
    try {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    } catch {}
  }
  function stopSpinSfx() {
    [sfxStart, sfxSpin, sfxReveal].forEach((a) => {
      if (!a) return;
      try { a.pause(); a.currentTime = 0; } catch {}
    });
  }

  let spinning = false;
  let spinRafId = 0;
  let spinTimer = null;
  let startWaitTimer = null;
  let focusClearTimer = null;
  let pendingWin = null;
  let multiBatch = null;
  let cancelStartWait = null;

  function saveState() {
    localStorage.setItem('emv_web_gacha_stats', JSON.stringify(stats));
    const safeHist = history.filter((x) => !x.is_hidden_vault).slice(0, 24);
    localStorage.setItem('emv_web_gacha_history', JSON.stringify(safeHist));
    localStorage.setItem('emv_web_gacha_drawn', JSON.stringify([...drawnIds].slice(-500)));
  }

  function getPool({ silent = false } = {}) {
    const privOk = store.privateUnlocked;
    const tagIds = !untaggedFilter && selectedTagIds.size ? [...selectedTagIds] : null;
    let pool = store.queryFiles({
      excludeHidden: !privOk,
      mediaKind: mediaKind === 'ALL' ? '' : mediaKind,
      tagIds,
      untaggedOnly: untaggedFilter,
      sortBy: 'date',
      sortDir: 'desc',
    });
    if (unwatchedOnly) {
      pool = pool.filter((f) => !f.last_opened_at && (!f.resume_position_sec || f.resume_position_sec <= 3));
    }
    if (noRepeat && pool.length > 0) {
      const fresh = pool.filter((f) => !drawnIds.has(String(f.object_id)));
      if (fresh.length > 0) {
        pool = fresh;
      } else if (!silent) {
        drawnIds.clear();
        saveState();
        syncToggleButtons();
        showToast('Đã quay hết bể — tự động làm mới vòng mới!');
      }
    }
    return pool;
  }

  function refreshPoolBadge() {
    const badge = $('gacha-pool-badge');
    if (!badge) return;
    const pool = getPool({ silent: true });
    const unit = mediaKind === 'VIDEO' ? 'video' : mediaKind === 'IMAGE' ? 'ảnh' : 'tệp';
    badge.textContent = `Bể quay: ${pool.length.toLocaleString('vi-VN')} ${unit}`;
    badge.classList.toggle('empty', pool.length === 0);
    const scopeHint = store.privateUnlocked ? 'Toàn bộ Thư viện + Riêng tư' : 'Thư viện Thường (chưa tính Riêng tư)';
    if (pool.length > 0) {
      const tm = assignPoolTiers(pool);
      const cnt = { GOLD: 0, RED: 0, PINK: 0, PURPLE: 0, BLUE: 0 };
      for (const e of tm.values()) cnt[e.tierId] = (cnt[e.tierId] || 0) + 1;
      badge.title = `${scopeHint} · ★ Vàng: ${cnt.GOLD} · Đỏ: ${cnt.RED} · Hồng: ${cnt.PINK} · Tím: ${cnt.PURPLE} · Xanh: ${cnt.BLUE}`;
    } else {
      badge.title = `${scopeHint} · Không có ${unit} phù hợp`;
    }
  }

  function populateTagOptions() {
    const privOk = store.privateUnlocked;
    const tags = store.tags.filter((t) => t.key_scope === 'NORMAL' || (privOk && t.key_scope === 'HIDDEN'));
    const validIds = new Set(tags.map((t) => t.tag_id));
    for (const id of [...selectedTagIds]) {
      if (!validIds.has(id)) selectedTagIds.delete(id);
    }
    const listEl = $('gacha-tag-list');
    if (listEl) {
      const untaggedChip = `<button type="button" class="pick-chip ${untaggedFilter ? 'active' : ''}" data-tid="UNTAGGED" style="--chip-color:#94a3b8"><span class="chip-dot" style="background:#94a3b8"></span><span>Chưa gắn thẻ</span></button>`;
      const chips = tags
        .map((t) => {
          const on = !untaggedFilter && selectedTagIds.has(t.tag_id);
          return `<button type="button" class="pick-chip ${on ? 'active' : ''}" data-tid="${t.tag_id}" style="--chip-color:${escapeHtml(t.color_hex)}"><span class="chip-dot" style="background:${escapeHtml(t.color_hex)}"></span><span>${t.key_scope === 'HIDDEN' ? '🔒 ' : ''}#${escapeHtml(t.tag_name)}</span></button>`;
        })
        .join('');
      listEl.innerHTML = untaggedChip + chips;
    }
    const btn = $('btn-gacha-tags');
    if (btn) {
      if (untaggedFilter) { btn.textContent = 'Chưa gắn thẻ'; btn.classList.add('has-tags'); }
      else if (!selectedTagIds.size) { btn.textContent = 'Tất cả thẻ'; btn.classList.remove('has-tags'); }
      else if (selectedTagIds.size === 1) {
        const t = tags.find((x) => x.tag_id === [...selectedTagIds][0]);
        btn.textContent = t ? `#${t.tag_name}` : '1 thẻ';
        btn.classList.add('has-tags');
      } else {
        btn.textContent = `Đã chọn ${selectedTagIds.size} thẻ`;
        btn.classList.add('has-tags');
      }
    }
  }

  function renderIdleTrack() {
    const track = $('gacha-track');
    const viewport = $('gacha-viewport');
    if (!track) return;
    const idleTiers = ['BLUE', 'PURPLE', 'PINK', 'GOLD', 'RED', 'PURPLE', 'BLUE'];
    track.classList.remove('has-winner');
    track.classList.add('is-idle');
    track.style.transition = 'none';
    track.innerHTML = idleTiers
      .map((tierId) => {
        const t = TIER_MAP[tierId];
        return `<div class="gacha-slot" style="border-bottom:4px solid ${t.color};background:${t.bg}">
          <div class="gacha-slot-thumb">
            <div class="gacha-crate-cover">
              <span class="gacha-crate-sig">EMV // VAULT</span>
              <img class="gacha-crate-logo" src="./assets/vault-logo.webp" alt="" draggable="false" />
            </div>
          </div>
          <div class="gacha-slot-name"></div>
        </div>`;
      })
      .join('');
    const vpW = viewport?.clientWidth || 916;
    const offsetX = 3 * SLOT_PITCH + 78 - vpW / 2;
    track.style.transform = `translate3d(-${offsetX}px, 0, 0)`;
    $('gacha-idle-banner')?.classList.remove('hidden');
  }

  function renderStatsAndHistory() {
    const statsEl = $('gacha-stats');
    if (statsEl) {
      const total = Math.max(0, Number(stats.total || 0));
      const dist = total > 0
        ? TIER_ORDER.map((id) => {
            const pct = ((stats[id] || 0) / total) * 100;
            return pct > 0
              ? `<div class="gacha-dist-seg" style="width:${pct.toFixed(2)}%;background:${TIER_MAP[id].color}" title="${TIER_MAP[id].label}: ${stats[id] || 0} (${pct.toFixed(1)}%)"></div>`
              : '';
          }).join('')
        : '';
      statsEl.innerHTML = `
        <div class="gacha-stats-pills">
          <span class="gs-pill">Đã mở: <strong>${total}</strong></span>
          <span class="gs-pill" style="color:${TIER_MAP.GOLD.color}">★ ${stats.GOLD}</span>
          <span class="gs-pill" style="color:${TIER_MAP.RED.color}">Đỏ ${stats.RED}</span>
          <span class="gs-pill" style="color:${TIER_MAP.PINK.color}">Hồng ${stats.PINK}</span>
          <span class="gs-pill" style="color:${TIER_MAP.PURPLE.color}">Tím ${stats.PURPLE}</span>
          <span class="gs-pill" style="color:${TIER_MAP.BLUE.color}">Xanh ${stats.BLUE}</span>
        </div>
        ${total > 0 ? `<div class="gacha-dist-bar">${dist}</div>` : ''}`;
    }

    const histEl = $('gacha-history');
    if (histEl) {
      const visible = store.privateUnlocked ? history : history.filter((h) => !h.is_hidden_vault);
      if (!visible.length) {
        histEl.innerHTML = '<div class="gacha-empty">Chưa có lịch sử — nhấn Space hoặc bấm Mở hòm ngay.</div>';
        return;
      }
      histEl.innerHTML = visible
        .map((h) => {
          const t = TIER_MAP[h.tierId] || TIER_MAP.BLUE;
          const fileObj = store.files.find((x) => x.object_id === h.object_id && Boolean(x.is_hidden_vault) === Boolean(h.is_hidden_vault));
          const cached = fileObj ? getThumbUrl(fileObj) : '';
          return `<div class="gacha-hist-item" data-oid="${escapeHtml(h.object_id)}" data-priv="${h.is_hidden_vault ? 1 : 0}" style="border-bottom:3px solid ${t.color}" title="${escapeHtml(h.display_name)}">
            <img data-gacha-img="${escapeHtml(h.object_id)}" src="${escapeHtml(cached)}" class="${cached ? 'is-loaded' : ''}" loading="lazy" alt="" />
            <span class="gacha-hist-dot" style="background:${t.color}"></span>
            <div class="gacha-hist-name">${escapeHtml(h.display_name)}</div>
          </div>`;
        })
        .join('');
      histEl.querySelectorAll('img[data-gacha-img]').forEach((img) => {
        if (!img.src || !img.classList.contains('is-loaded')) {
          const f = store.files.find((x) => x.object_id === img.dataset.gachaImg);
          if (f) loadThumbIntoEl(img, f);
        }
      });
    }
  }

  function recordOpened(file, tierId, { save = true } = {}) {
    stats.total += 1;
    stats[tierId] = (stats[tierId] || 0) + 1;
    stats.pity = tierId === 'GOLD' || tierId === 'RED' ? 0 : stats.pity + 1;
    if (noRepeat) drawnIds.add(String(file.object_id));

    history = [
      {
        object_id: file.object_id,
        display_name: file.display_name,
        is_hidden_vault: Boolean(file.is_hidden_vault),
        tierId,
      },
      ...history.filter((x) => x.object_id !== file.object_id),
    ].slice(0, 24);
    if (save) saveState();
  }

  function formatMetaLine(file, evalInfo, meta = {}) {
    const scorePart = meta.boosted ? `★ ${evalInfo.score}/100 (Top ${meta.topPct}% bể)` : `★ ${evalInfo.score}/100`;
    const parts = [scorePart, file.media_kind === 'VIDEO' ? `Video · ${formatDuration(file.duration_sec)}` : 'Ảnh'];
    if (evalInfo.resLabel) parts.push(evalInfo.resLabel);
    if (file.media_kind === 'VIDEO' && evalInfo.mbps >= 0.5) parts.push(`${evalInfo.mbps.toFixed(1)} Mbps`);
    if (Number(file.desired_replicas || 1) >= 2) parts.push('2x Mirror');
    parts.push(formatBytes(file.original_size));
    return parts.join(' · ');
  }

  function renderWinnerStrip(file, tierId, meta = {}) {
    const t = TIER_MAP[tierId] || TIER_MAP.BLUE;
    const box = $('gacha-result');
    if (!box) return;
    const evalInfo = evaluateMediaTier(file);
    box.classList.remove('hidden');
    box.style.borderColor = t.color;
    box.innerHTML = `
      <div class="gacha-res-info">
        <div class="gacha-res-title">${escapeHtml(file.display_name)}</div>
        <div id="gacha-res-meta" class="gacha-res-meta">${escapeHtml(formatMetaLine(file, evalInfo, meta))}</div>
      </div>
      <div class="gacha-res-actions">
        <button type="button" id="btn-gacha-open-win" class="btn btn-sm btn-primary">${icon('play', 13)}<span>Xem ngay</span></button>
        <button type="button" id="btn-gacha-fav-win" class="btn btn-sm ${file.is_favorite ? 'active' : ''}">${icon(file.is_favorite ? 'starFill' : 'star', 13)}<span>${file.is_favorite ? 'Đã sao' : 'Gắn sao'}</span></button>
        <button type="button" id="btn-gacha-res-tags" class="btn btn-sm">${icon('tag', 13)}<span>Thẻ</span></button>
        <button type="button" id="btn-gacha-res-pl" class="btn btn-sm">${icon('playlist', 13)}<span>Playlist</span></button>
        ${store.privateUnlocked ? `<button type="button" id="btn-gacha-res-priv" class="btn btn-sm ${file.is_hidden_vault ? 'active' : ''}">${icon('lock', 13)}<span>${file.is_hidden_vault ? 'Bỏ Riêng tư' : 'Vào Riêng tư'}</span></button>` : ''}
        <button type="button" id="btn-gacha-res-trash" class="btn btn-sm">${icon('trash', 13)}<span>Xóa tạm</span></button>
        <button type="button" id="btn-gacha-respin" class="btn btn-sm">${icon('refresh', 13)}<span>Quay tiếp</span></button>
      </div>`;

    const refreshMeta = () => {
      const m = $('gacha-res-meta');
      if (m) m.textContent = formatMetaLine(file, evaluateMediaTier(file), meta);
    };

    $('btn-gacha-open-win').onclick = () => openFile(file);
    $('btn-gacha-fav-win').onclick = () => {
      const next = !file.is_favorite;
      store.setFilesFavorite([file.file_id], next);
      onMutated?.();
      const b = $('btn-gacha-fav-win');
      if (b) {
        b.classList.toggle('active', next);
        b.innerHTML = `${icon(next ? 'starFill' : 'star', 13)}<span>${next ? 'Đã sao' : 'Gắn sao'}</span>`;
      }
      refreshMeta();
    };
    $('btn-gacha-res-tags').onclick = () => openMultiPicker?.('tags', [file.file_id], refreshMeta);
    $('btn-gacha-res-pl').onclick = () => openMultiPicker?.('playlists', [file.file_id], refreshMeta);
    $('btn-gacha-res-priv')?.addEventListener('click', () => {
      const next = !file.is_hidden_vault;
      store.setFilesPrivate([file.file_id], next);
      onMutated?.();
      const b = $('btn-gacha-res-priv');
      if (b) {
        b.classList.toggle('active', next);
        b.innerHTML = `${icon('lock', 13)}<span>${next ? 'Bỏ Riêng tư' : 'Vào Riêng tư'}</span>`;
      }
      showToast(next ? 'Đã chuyển vào Kho Riêng tư' : 'Đã chuyển ra Thư viện Thường');
      refreshPoolBadge();
    });
    $('btn-gacha-res-trash').onclick = () => {
      store.softTrash([file.file_id]);
      history = history.filter((h) => h.object_id !== file.object_id);
      saveState();
      box.classList.add('hidden');
      renderStatsAndHistory();
      refreshPoolBadge();
      onMutated?.();
      showToast('Đã chuyển vào Thùng rác');
    };
    $('btn-gacha-respin').onclick = () => spinCase();
  }

  function updateMultiHeader() {
    if (!multiBatch) return;
    const total = multiBatch.items.length;
    const locked = multiBatch.items.filter((x) => !x.unlocked).length;
    const cnt = { GOLD: 0, RED: 0, PINK: 0, PURPLE: 0, BLUE: 0 };
    for (const item of multiBatch.items) if (item.unlocked) cnt[item.tierId] = (cnt[item.tierId] || 0) + 1;
    const sumEl = $('gacha-multi-summary');
    if (sumEl) {
      const chips = TIER_ORDER.filter((id) => cnt[id] > 0)
        .map((id) => `<span class="gs-pill" style="color:${TIER_MAP[id].color}">${TIER_MAP[id].label.split(' ')[0]} ${cnt[id]}</span>`)
        .join('');
      sumEl.innerHTML = `<span>Đã quay <strong>${total}</strong> hòm${locked > 0 ? ` · Còn ${locked} hòm chưa mở` : ' · Đã mở hết'}</span>${chips}`;
    }
    const revBtn = $('btn-gacha-reveal-all');
    if (revBtn) {
      revBtn.classList.toggle('hidden', locked === 0);
      revBtn.textContent = `Mở tất cả (${locked})`;
    }
  }

  function showMultiStage(batch) {
    multiBatch = { items: batch.items };
    pendingWin = null;
    spinning = false;
    if ($('btn-gacha-spin')) $('btn-gacha-spin').disabled = false;
    $('gacha-shell')?.classList.remove('focus-stage');
    $('gacha-viewport')?.classList.add('hidden');
    $('gacha-result')?.classList.add('hidden');
    $('gacha-multi-stage')?.classList.remove('hidden');

    const grid = $('gacha-multi-grid');
    if (!grid) return;
    grid.innerHTML = multiBatch.items
      .map((item, idx) => {
        const t = TIER_MAP[item.tierId] || TIER_MAP.BLUE;
        const f = item.file;
        const cached = getThumbUrl(f);
        return `<div class="gacha-mcard ${item.unlocked ? 'unlocked' : ''}" data-midx="${idx}" style="--tier-color:${t.color}">
          <div class="gacha-mcard-thumb">
            <img class="gacha-media-img ${cached ? 'is-loaded' : ''}" data-mcard-img="${idx}" src="${escapeHtml(cached)}" alt="" draggable="false" />
            <div class="gacha-crate-cover">
              <span class="gacha-crate-sig">EMV // #${idx + 1}</span>
              <img class="gacha-crate-logo" src="./assets/vault-logo.webp" alt="" draggable="false" />
              <span class="gacha-crate-hint">Bấm để mở</span>
            </div>
            <span class="gacha-mcard-badge" style="background:${t.color}">${t.label.split(' ')[0]}</span>
            <span class="gacha-mcard-score">★ ${item.evalInfo?.score ?? 0}</span>
          </div>
          <div class="gacha-mcard-name" title="${escapeHtml(f.display_name)}">${escapeHtml(f.display_name)}</div>
          <div class="gacha-mcard-acts">
            <button type="button" class="gacha-mbtn primary" data-mact="open">${icon('play', 11)}<span>Xem</span></button>
            <button type="button" class="gacha-mbtn ${f.is_favorite ? 'active' : ''}" data-mact="fav">${icon(f.is_favorite ? 'starFill' : 'star', 12)}</button>
            <button type="button" class="gacha-mbtn" data-mact="tag">${icon('tag', 12)}</button>
          </div>
          <div class="gacha-smoke-layer"></div>
        </div>`;
      })
      .join('');
    updateMultiHeader();
  }

  function unlockMultiCard(idx, { skipRefresh = false } = {}) {
    if (!multiBatch) return false;
    const item = multiBatch.items[idx];
    if (!item || item.unlocked) return false;
    item.unlocked = true;
    const card = $('gacha-multi-grid')?.querySelector(`.gacha-mcard[data-midx="${idx}"]`);
    if (card) {
      card.classList.add('smoke-burst', 'unlocked');
      const img = card.querySelector('img[data-mcard-img]');
      if (img && (!img.src || !img.classList.contains('is-loaded'))) loadThumbIntoEl(img, item.file);
    }
    recordOpened(item.file, item.tierId, { save: !skipRefresh });
    if (!skipRefresh) {
      playSfx(sfxReveal);
      syncToggleButtons();
      updateMultiHeader();
      renderStatsAndHistory();
      refreshPoolBadge();
    }
    return true;
  }

  function revealAllMulti() {
    if (!multiBatch) return;
    let opened = false;
    multiBatch.items.forEach((_, idx) => {
      if (unlockMultiCard(idx, { skipRefresh: true })) opened = true;
    });
    if (!opened) return;
    saveState();
    playSfx(sfxReveal);
    syncToggleButtons();
    updateMultiHeader();
    renderStatsAndHistory();
    refreshPoolBadge();
  }

  function slotHtml(s, idx) {
    const t = TIER_MAP[s.tierId] || TIER_MAP.BLUE;
    const isWin = idx === WIN_INDEX;
    const cached = isWin ? getThumbUrl(s.file) : '';
    return `<div class="gacha-slot ${isWin ? 'is-winner-slot' : ''}" style="border-bottom:4px solid ${t.color};background:${t.bg};--win-glow:${t.color}">
      <div class="gacha-slot-thumb">
        ${isWin ? `<img class="gacha-media-img ${cached ? 'is-loaded' : ''}" data-win-img="1" src="${escapeHtml(cached)}" decoding="async" alt="" draggable="false" />` : ''}
        <div class="gacha-crate-cover">
          <span class="gacha-crate-sig">EMV SIGNATURE</span>
          <img class="gacha-crate-logo" src="./assets/vault-logo.webp" alt="" draggable="false" />
          <span class="gacha-crate-hint">Bấm hoặc Space để mở</span>
        </div>
        <span class="gacha-slot-badge" style="background:${t.color}">${t.label}</span>
      </div>
      <div class="gacha-slot-name">${isWin ? escapeHtml(s.file.display_name) : ''}</div>
      ${isWin ? '<div class="gacha-smoke-layer"></div>' : ''}
    </div>`;
  }

  function onStopHighlightWinner(winFile, winTierId, winMeta) {
    spinning = false;
    clearTimeout(spinTimer);
    if ($('btn-gacha-spin')) $('btn-gacha-spin').disabled = false;
    pendingWin = { file: winFile, tierId: winTierId, unlocked: false, meta: winMeta };
    const track = $('gacha-track');
    track?.classList.add('has-winner');
    const winSlot = track?.querySelector('.is-winner-slot');
    winSlot?.classList.add('win-focus');
    const winImg = winSlot?.querySelector('img[data-win-img]');
    if (winImg && (!winImg.src || !winImg.classList.contains('is-loaded'))) loadThumbIntoEl(winImg, winFile);
  }

  function unlockWinnerCrate() {
    if (!pendingWin || pendingWin.unlocked) return;
    pendingWin.unlocked = true;
    const { file, tierId, meta } = pendingWin;
    const winSlot = $('gacha-track')?.querySelector('.is-winner-slot');
    if (winSlot) {
      winSlot.classList.add('smoke-burst', 'unlocked');
      winSlot.title = 'Bấm để xem ngay';
    }
    recordOpened(file, tierId, { save: true });
    playSfx(sfxReveal);
    clearTimeout(focusClearTimer);
    focusClearTimer = setTimeout(() => $('gacha-shell')?.classList.remove('focus-stage'), 500);
    syncToggleButtons();
    renderWinnerStrip(file, tierId, meta);
    renderStatsAndHistory();
    refreshPoolBadge();
  }

  function waitStartSfx() {
    if (cancelStartWait) cancelStartWait();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        sfxStart?.removeEventListener('ended', finish);
        clearTimeout(startWaitTimer);
        if (cancelStartWait === finish) cancelStartWait = null;
        resolve();
      };
      cancelStartWait = finish;
      if (muted || !sfxStart) {
        startWaitTimer = setTimeout(finish, 420);
        return;
      }
      sfxStart.addEventListener('ended', finish, { once: true });
      playSfx(sfxStart);
      const fb = Number.isFinite(sfxStart.duration) && sfxStart.duration > 0 ? Math.ceil(sfxStart.duration * 1000) + 60 : 1800;
      startWaitTimer = setTimeout(finish, fb);
    });
  }

  async function spinCase() {
    if (spinning) return;
    ensureSfx();
    $('gacha-opts-menu')?.classList.add('hidden');
    $('gacha-tag-menu')?.classList.add('hidden');

    const pool = getPool();
    if (!pool.length) {
      showToast('Không có ảnh/video phù hợp trong bể quay này');
      refreshPoolBadge();
      return;
    }

    const isMulti = spinCount > 1;
    let pickedBatch = null;
    let winFile;
    let winTierId;
    let winMeta;

    if (isMulti) {
      pickedBatch = pickBatchItems(pool, spinCount, stats.pity);
      const hero = pickedBatch.items[0];
      winFile = hero.file;
      winTierId = hero.tierId;
      winMeta = { topPct: hero.topPct, boosted: hero.boosted };
      if (skipAnim) {
        playSfx(sfxStart);
        showMultiStage(pickedBatch);
        return;
      }
    } else {
      const single = pickBatchItems(pool, 1, stats.pity).items[0];
      winFile = single.file;
      winTierId = single.tierId;
      winMeta = { topPct: single.topPct, boosted: single.boosted };
    }

    multiBatch = null;
    pendingWin = null;
    $('gacha-multi-stage')?.classList.add('hidden');
    $('gacha-viewport')?.classList.remove('hidden');
    $('gacha-result')?.classList.add('hidden');
    $('gacha-idle-banner')?.classList.add('hidden');

    const slots = [];
    for (let i = 0; i < TOTAL_SLOTS; i++) {
      slots.push(i === WIN_INDEX ? { file: winFile, tierId: winTierId } : { file: pool[0], tierId: rollTierWithPity(0, false) });
    }

    const track = $('gacha-track');
    const viewport = $('gacha-viewport');
    track.classList.remove('has-winner', 'is-idle');
    track.style.transition = 'none';
    track.innerHTML = slots.map((s, idx) => slotHtml(s, idx)).join('');
    const vpW = viewport?.clientWidth || 916;
    const centerTargetX = WIN_INDEX * SLOT_PITCH + 78 - vpW / 2;

    if (!isMulti && skipAnim) {
      playSfx(sfxStart);
      track.style.transform = `translate3d(-${centerTargetX}px, 0, 0)`;
      onStopHighlightWinner(winFile, winTierId, winMeta);
      return;
    }

    const tickTimes = isMulti ? MULTI_TICK_TIMES_MS : SPIN_TICK_TIMES_MS;
    const spinDuration = isMulti ? SPIN_MULTI_DURATION_MS : SPIN_DURATION_MS;
    const launchMs = isMulti ? 200 : SPIN_LAUNCH_MS;
    const tickCount = tickTimes.length;
    const firstBoundaryIdx = WIN_INDEX - (tickCount - 1);
    const launchStartX = (firstBoundaryIdx - 2) * SLOT_PITCH + 78 - vpW / 2;
    track.style.transform = `translate3d(-${launchStartX.toFixed(2)}px, 0, 0)`;

    spinning = true;
    $('btn-gacha-spin').disabled = true;
    stopSpinSfx();
    clearTimeout(focusClearTimer);
    $('gacha-shell')?.classList.add('focus-stage');

    await waitStartSfx();
    if (!spinning) return;

    playSfx(sfxSpin);
    const spinStopX = centerTargetX + Math.floor((Math.random() - 0.5) * 68);
    const splineTimes = [0, launchMs, ...tickTimes, spinDuration];
    const splineValues = [launchStartX, launchStartX];
    for (let k = 0; k < tickCount; k++) splineValues.push((firstBoundaryIdx + k) * SLOT_PITCH - 4 - vpW / 2);
    splineValues.push(spinStopX);
    const spline = buildMonotoneSpline(splineTimes, splineValues);

    const needle = document.querySelector('.gacha-needle');
    const startPerf = performance.now();
    let lastAudioSec = 0;
    let clockOffset = 0;
    let nextTickIdx = 0;
    let hintIdx = 0;
    let needleHitUntil = 0;
    let needleLit = false;

    if (spinRafId) cancelAnimationFrame(spinRafId);
    const step = (now) => {
      if (!spinning) { spinRafId = 0; return; }
      let elapsed = now - startPerf;
      if (!muted && sfxSpin && !sfxSpin.paused && sfxSpin.currentTime > 0) {
        const audioMs = sfxSpin.currentTime * 1000;
        if (sfxSpin.currentTime !== lastAudioSec) {
          lastAudioSec = sfxSpin.currentTime;
          clockOffset += (audioMs - elapsed - clockOffset) * 0.45;
        }
        elapsed = Math.max(0, elapsed + clockOffset);
      }

      const ev = evalMonotoneSpline(spline, elapsed, hintIdx);
      hintIdx = ev.idx;
      track.style.transform = `translate3d(-${ev.x.toFixed(2)}px, 0, 0)`;

      if (nextTickIdx < tickCount && elapsed >= tickTimes[nextTickIdx]) {
        while (nextTickIdx < tickCount && elapsed >= tickTimes[nextTickIdx]) nextTickIdx += 1;
        needleHitUntil = elapsed + 55;
        if (needle && !needleLit) { needle.classList.add('tick-hit'); needleLit = true; }
      } else if (needleLit && elapsed >= needleHitUntil) {
        needle?.classList.remove('tick-hit');
        needleLit = false;
      }

      if (elapsed < spinDuration) {
        spinRafId = requestAnimationFrame(step);
        return;
      }

      spinRafId = 0;
      if (needleLit) needle?.classList.remove('tick-hit');
      track.style.transform = `translate3d(-${spinStopX.toFixed(2)}px, 0, 0)`;
      if (isMulti) {
        try { sfxSpin?.pause(); if (sfxSpin) sfxSpin.currentTime = 0; } catch {}
        spinTimer = setTimeout(() => {
          track.style.transition = 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1)';
          track.style.transform = `translate3d(-${centerTargetX.toFixed(2)}px, 0, 0)`;
          track.classList.add('has-winner');
          track.querySelector('.is-winner-slot')?.classList.add('win-focus');
          spinTimer = setTimeout(() => showMultiStage(pickedBatch), 320);
        }, 35);
      } else {
        spinTimer = setTimeout(() => {
          track.style.transition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1)';
          track.style.transform = `translate3d(-${centerTargetX.toFixed(2)}px, 0, 0)`;
          onStopHighlightWinner(winFile, winTierId, winMeta);
        }, 45);
      }
    };
    spinRafId = requestAnimationFrame(step);
  }

  function syncToggleButtons() {
    if ($('btn-gacha-mute')) $('btn-gacha-mute').textContent = muted ? 'Âm thanh: Đang tắt' : 'Âm thanh: Đang bật';
    if ($('gacha-media-kind')) $('gacha-media-kind').value = mediaKind;
    if ($('gacha-unwatched')) $('gacha-unwatched').checked = unwatchedOnly;
    if ($('chk-gacha-skip')) $('chk-gacha-skip').checked = skipAnim;
    if ($('chk-gacha-norepeat')) $('chk-gacha-norepeat').checked = noRepeat;
    document.querySelectorAll('#gacha-batch-switch .gacha-batch-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.batch) === spinCount);
    });
    const spinBtn = $('btn-gacha-spin');
    const lbl = $('gacha-spin-label');
    if (spinBtn) spinBtn.classList.toggle('is-multi', spinCount > 1);
    if (lbl) lbl.textContent = spinCount > 1 ? `MỞ ${spinCount} HÒM NGAY` : 'MỞ HÒM NGAY';
    if ($('btn-gacha-reset-pool')) $('btn-gacha-reset-pool').textContent = `Làm mới bể không trùng (${drawnIds.size})`;
  }

  function bindEvents() {
    $('btn-gacha-spin')?.addEventListener('click', (ev) => { ev.currentTarget.blur(); spinCase(); });
    $('gacha-media-kind')?.addEventListener('change', (ev) => {
      mediaKind = ['ALL', 'VIDEO', 'IMAGE'].includes(ev.target.value) ? ev.target.value : 'ALL';
      localStorage.setItem('emv_web_gacha_kind', mediaKind);
      refreshPoolBadge();
    });
    $('gacha-unwatched')?.addEventListener('change', (ev) => {
      unwatchedOnly = ev.target.checked;
      localStorage.setItem('emv_web_gacha_unwatched', unwatchedOnly ? '1' : '0');
      refreshPoolBadge();
    });
    $('chk-gacha-norepeat')?.addEventListener('change', (ev) => {
      noRepeat = ev.target.checked;
      localStorage.setItem('emv_web_gacha_norepeat', noRepeat ? '1' : '0');
      refreshPoolBadge();
    });
    $('chk-gacha-skip')?.addEventListener('change', (ev) => {
      skipAnim = ev.target.checked;
      localStorage.setItem('emv_web_gacha_skip', skipAnim ? '1' : '0');
    });
    $('btn-gacha-mute')?.addEventListener('click', () => {
      muted = !muted;
      localStorage.setItem('emv_web_gacha_muted', muted ? '1' : '0');
      if (muted) stopSpinSfx();
      syncToggleButtons();
    });
    $('btn-gacha-reset-pool')?.addEventListener('click', () => {
      drawnIds.clear();
      saveState();
      syncToggleButtons();
      refreshPoolBadge();
      showToast('Đã làm mới bể quay không trùng');
    });
    $('btn-gacha-reset-stats')?.addEventListener('click', () => {
      stats = { total: 0, pity: 0, GOLD: 0, RED: 0, PINK: 0, PURPLE: 0, BLUE: 0 };
      saveState();
      renderStatsAndHistory();
      showToast('Đã đặt lại thống kê Gacha');
    });
    $('btn-gacha-clear-hist')?.addEventListener('click', () => {
      history = [];
      saveState();
      renderStatsAndHistory();
      showToast('Đã xóa lịch sử Gacha');
    });
    $('btn-gacha-opts')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      $('gacha-tag-menu')?.classList.add('hidden');
      $('gacha-opts-menu')?.classList.toggle('hidden');
    });
    $('btn-gacha-tags')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      $('gacha-opts-menu')?.classList.add('hidden');
      $('gacha-tag-menu')?.classList.toggle('hidden');
    });
    $('btn-gacha-tags-clear')?.addEventListener('click', () => {
      selectedTagIds.clear();
      untaggedFilter = false;
      populateTagOptions();
      refreshPoolBadge();
    });
    $('gacha-tag-list')?.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-tid]');
      if (!chip) return;
      const tid = chip.dataset.tid;
      if (tid === 'UNTAGGED') {
        untaggedFilter = !untaggedFilter;
        if (untaggedFilter) selectedTagIds.clear();
      } else {
        untaggedFilter = false;
        const idNum = Number(tid);
        if (selectedTagIds.has(idNum)) selectedTagIds.delete(idNum);
        else selectedTagIds.add(idNum);
      }
      populateTagOptions();
      refreshPoolBadge();
    });
    $('gacha-batch-switch')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.gacha-batch-btn[data-batch]');
      if (!btn || spinning) return;
      spinCount = Number(btn.dataset.batch) || 1;
      localStorage.setItem('emv_web_gacha_batch', String(spinCount));
      syncToggleButtons();
    });
    $('gacha-track')?.addEventListener('click', (ev) => {
      const slot = ev.target.closest('.is-winner-slot.win-focus');
      if (!slot || !pendingWin) return;
      if (!pendingWin.unlocked) unlockWinnerCrate();
      else openFile(pendingWin.file);
    });
    $('btn-gacha-reveal-all')?.addEventListener('click', revealAllMulti);
    $('btn-gacha-back-track')?.addEventListener('click', () => {
      multiBatch = null;
      $('gacha-multi-stage')?.classList.add('hidden');
      $('gacha-viewport')?.classList.remove('hidden');
      renderIdleTrack();
    });
    $('gacha-multi-grid')?.addEventListener('click', (ev) => {
      const card = ev.target.closest('.gacha-mcard[data-midx]');
      if (!card || !multiBatch) return;
      const idx = Number(card.dataset.midx);
      const item = multiBatch.items[idx];
      if (!item) return;
      if (!item.unlocked) { unlockMultiCard(idx); return; }
      const actBtn = ev.target.closest('[data-mact]');
      if (actBtn) {
        const act = actBtn.dataset.mact;
        if (act === 'open') openFile(item.file);
        else if (act === 'fav') {
          const next = !item.file.is_favorite;
          store.setFilesFavorite([item.file.file_id], next);
          onMutated?.();
          actBtn.classList.toggle('active', next);
          actBtn.innerHTML = icon(next ? 'starFill' : 'star', 12);
        } else if (act === 'tag') {
          openMultiPicker?.('tags', [item.file.file_id]);
        }
        return;
      }
      if (ev.target.closest('.gacha-mcard-thumb')) openFile(item.file);
    });
    $('gacha-history')?.addEventListener('click', (ev) => {
      const item = ev.target.closest('.gacha-hist-item[data-oid]');
      if (!item) return;
      const priv = item.dataset.priv === '1';
      const f = store.files.find((x) => x.object_id === item.dataset.oid && Boolean(x.is_hidden_vault) === priv);
      if (f) openFile(f);
      else showToast('Tệp không còn trong kho đang mở');
    });
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('.gacha-opts-wrap')) $('gacha-opts-menu')?.classList.add('hidden');
      if (!ev.target.closest('.gacha-tag-wrap')) $('gacha-tag-menu')?.classList.add('hidden');
    });
  }

  return {
    bindEvents,
    open() {
      ensureSfx();
      populateTagOptions();
      syncToggleButtons();
      renderStatsAndHistory();
      refreshPoolBadge();
      if (!spinning && !pendingWin && !multiBatch) {
        $('gacha-multi-stage')?.classList.add('hidden');
        $('gacha-viewport')?.classList.remove('hidden');
        renderIdleTrack();
      }
    },
    refresh() {
      populateTagOptions();
      syncToggleButtons();
      renderStatsAndHistory();
      refreshPoolBadge();
    },
    handleSpace() {
      if (spinning) return true;
      if (pendingWin && !pendingWin.unlocked) { unlockWinnerCrate(); return true; }
      if (multiBatch && multiBatch.items.some((x) => !x.unlocked)) { revealAllMulti(); return true; }
      spinCase();
      return true;
    },
    stop() {
      spinning = false;
      if (cancelStartWait) cancelStartWait();
      clearTimeout(startWaitTimer);
      clearTimeout(spinTimer);
      clearTimeout(focusClearTimer);
      if (spinRafId) { cancelAnimationFrame(spinRafId); spinRafId = 0; }
      stopSpinSfx();
      if ($('btn-gacha-spin')) $('btn-gacha-spin').disabled = false;
      $('gacha-shell')?.classList.remove('focus-stage');
    },
  };
}
