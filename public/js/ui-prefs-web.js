/**
 * @fileoverview Cấu hình giao diện Apple Liquid Glass cho Web App (đồng bộ với Desktop v2.0.0):
 * - Chế độ Sáng / Tối / Hệ thống
 * - 4 màu nhấn: Orchid, Ocean Blue, Rose, Emerald
 * - 1 thanh trượt Độ trong suốt (0%..100%) tự động tính blur; 0% = tắt toàn bộ backdrop-filter (0% tải GPU kính)
 * - Mật độ lưới (S/M/L) & Reduced Motion
 */

export const UI_PREFS_STORAGE_KEY = 'emv.webUiPrefs';
export const COLOR_MODES = ['light', 'dark', 'system'];

export const ACCENT_PRESETS = [
  {
    id: 'orchid',
    name: 'Orchid',
    desc: 'Tím sáng tạo',
    primary: '#a838f5',
    secondary: '#d946ef',
    soft: 'rgba(168, 56, 245, 0.16)',
    glow: 'rgba(168, 56, 245, 0.34)',
  },
  {
    id: 'ocean',
    name: 'Ocean Blue',
    desc: 'Xanh đại dương sắc nét',
    primary: '#2563eb',
    secondary: '#38bdf8',
    soft: 'rgba(37, 99, 235, 0.16)',
    glow: 'rgba(37, 99, 235, 0.34)',
  },
  {
    id: 'rose',
    name: 'Rose',
    desc: 'Hồng ruby hiện đại',
    primary: '#e11d74',
    secondary: '#fb7185',
    soft: 'rgba(225, 29, 116, 0.16)',
    glow: 'rgba(225, 29, 116, 0.34)',
  },
  {
    id: 'emerald',
    name: 'Emerald',
    desc: 'Xanh lục bảo dịu mắt',
    primary: '#059669',
    secondary: '#34d399',
    soft: 'rgba(5, 150, 105, 0.16)',
    glow: 'rgba(5, 150, 105, 0.34)',
  },
];

export const GRID_DENSITIES = {
  compact: { id: 'compact', label: 'Nhỏ (Nhiều ô)', short: 'S', px: 175 },
  comfortable: { id: 'comfortable', label: 'Vừa (Mặc định)', short: 'M', px: 225 },
  large: { id: 'large', label: 'Lớn (Chi tiết)', short: 'L', px: 295 },
};

export const REDUCED_MOTION_MODES = ['system', 'full', 'on'];

export const DEFAULT_UI_PREFS = Object.freeze({
  colorMode: 'dark',
  accent: 'rose',
  glassOpacity: 45,
  glassBlur: 13,
  gridDensity: 'comfortable',
  reducedMotion: 'system',
});

const VALID_ACCENTS = new Set(ACCENT_PRESETS.map((x) => x.id));

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function computeLiquidGlassBlur(glassOpacity) {
  const op = clampInt(glassOpacity, 0, 100, DEFAULT_UI_PREFS.glassOpacity);
  if (op <= 0) return 0;
  if (op <= 60) return Math.round(2 + (op / 60) * 14);
  return Math.round(16 - ((op - 60) / 40) * 6);
}

export function resolveEffectiveColorMode(colorMode) {
  if (colorMode === 'dark') return 'dark';
  if (colorMode === 'light') return 'light';
  try {
    if (globalThis.window?.matchMedia?.('(prefers-color-scheme: light)')?.matches) {
      return 'light';
    }
  } catch {}
  return 'dark';
}

export function normalizeUiPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const colorMode = COLOR_MODES.includes(src.colorMode) ? src.colorMode : DEFAULT_UI_PREFS.colorMode;
  const accent = VALID_ACCENTS.has(src.accent) ? src.accent : DEFAULT_UI_PREFS.accent;
  const glassOpacity = clampInt(
    src.glassOpacity === undefined ? DEFAULT_UI_PREFS.glassOpacity : src.glassOpacity,
    0,
    100,
    DEFAULT_UI_PREFS.glassOpacity
  );
  const glassBlur = computeLiquidGlassBlur(glassOpacity);
  const gridDensity = Object.prototype.hasOwnProperty.call(GRID_DENSITIES, src.gridDensity)
    ? src.gridDensity
    : DEFAULT_UI_PREFS.gridDensity;
  const reducedMotion = REDUCED_MOTION_MODES.includes(src.reducedMotion)
    ? src.reducedMotion
    : DEFAULT_UI_PREFS.reducedMotion;
  return { colorMode, accent, glassOpacity, glassBlur, gridDensity, reducedMotion };
}

export function loadUiPrefs(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    const raw = storage?.getItem?.(UI_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    return normalizeUiPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function saveUiPrefs(patch, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const next = normalizeUiPrefs({
    ...loadUiPrefs(storage),
    ...(patch && typeof patch === 'object' ? patch : {}),
  });
  try {
    storage?.setItem?.(UI_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function formatGlassStrengthLabel(opacity) {
  const op = Number(opacity) || 0;
  if (op <= 0) return '0% · Đục đặc';
  if (op <= 35) return `${op}% · Kính mờ nhẹ`;
  if (op <= 74) return `${op}% · Kính nổi 3D`;
  return `${op}% · Kính trong`;
}

export function applyUiPrefs(prefs, doc = typeof document !== 'undefined' ? document : null) {
  const norm = normalizeUiPrefs(prefs);
  if (!doc?.documentElement) return norm;
  const root = doc.documentElement;
  const mode = resolveEffectiveColorMode(norm.colorMode);
  const preset = ACCENT_PRESETS.find((t) => t.id === norm.accent) || ACCENT_PRESETS[0];
  const forceOpaque = root.dataset?.forceOpaque === '1';
  const effPct = forceOpaque ? 0 : norm.glassOpacity;
  const isOff = effPct === 0;
  const t = effPct / 100;

  root.dataset.theme = mode;
  root.dataset.colorMode = mode;
  root.dataset.accent = norm.accent;
  root.dataset.density = norm.gridDensity;
  root.dataset.glassOff = isOff ? '1' : '0';

  const set = (k, v) => root.style?.setProperty?.(k, v);
  const px = GRID_DENSITIES[norm.gridDensity]?.px || 225;
  set('--grid-min-col', `${px}px`);
  set('--glass-blur', `${isOff ? 0 : norm.glassBlur}px`);
  set('--glass-saturate', isOff ? '100%' : `${Math.round(115 + t * 65)}%`);
  set('--glass-sheen', isOff ? '0.12' : (0.28 + t * 0.56).toFixed(3));
  set('--accent', preset.primary);
  set('--accent-2', preset.secondary);
  set('--accent-soft', preset.soft);
  set('--accent-glow', preset.glow);
  set('--accent-gradient', `linear-gradient(135deg, ${preset.primary}, ${preset.secondary})`);

  if (mode === 'light') {
    set('--bg', '#f2f1f7');
    set('--text', '#110e1c');
    set('--text-sec', '#433d59');
    set('--muted', '#6b6480');
    set('--sidebar-bg', `rgba(21, 18, 30, ${isOff ? '1' : (0.95 - t * 0.14).toFixed(3)})`);
    set('--header-bg', `rgba(244, 243, 249, ${isOff ? '1' : (0.92 - t * 0.24).toFixed(3)})`);
    set('--card-bg', `rgba(255, 255, 255, ${isOff ? '1' : (0.94 - t * 0.22).toFixed(3)})`);
    set('--elevated-bg', `rgba(255, 255, 255, ${isOff ? '1' : (0.97 - t * 0.18).toFixed(3)})`);
    set('--popover-bg', `rgba(255, 255, 255, ${isOff ? '1' : '0.96'})`);
    set('--input-bg', '#ffffff');
    set('--border', 'rgba(17, 14, 28, 0.11)');
    set('--rim', 'rgba(255, 255, 255, 0.92)');
    set('--shadow-card', '0 8px 24px rgba(17, 14, 28, 0.08)');
    set('--shadow-pop', '0 20px 52px rgba(17, 14, 28, 0.18)');
  } else {
    set('--bg', '#0c0b14');
    set('--text', '#f8fafc');
    set('--text-sec', '#d2cee3');
    set('--muted', '#9b95b3');
    set('--sidebar-bg', `rgba(15, 13, 24, ${isOff ? '1' : (0.94 - t * 0.28).toFixed(3)})`);
    set('--header-bg', `rgba(18, 16, 29, ${isOff ? '1' : (0.88 - t * 0.28).toFixed(3)})`);
    set('--card-bg', `rgba(26, 23, 39, ${isOff ? '1' : (0.88 - t * 0.28).toFixed(3)})`);
    set('--elevated-bg', `rgba(34, 30, 50, ${isOff ? '1' : (0.92 - t * 0.24).toFixed(3)})`);
    set('--popover-bg', `rgba(22, 19, 34, ${isOff ? '1' : '0.95'})`);
    set('--input-bg', 'rgba(14, 12, 22, 0.88)');
    set('--border', 'rgba(255, 255, 255, 0.11)');
    set('--rim', `rgba(255, 255, 255, ${(0.12 + t * 0.18).toFixed(3)})`);
    set('--shadow-card', '0 10px 28px rgba(0, 0, 0, 0.34)');
    set('--shadow-pop', '0 24px 60px rgba(0, 0, 0, 0.66)');
  }

  if (doc.body?.classList) {
    doc.body.classList.toggle('reduced-motion', norm.reducedMotion === 'on');
  }
  return norm;
}
