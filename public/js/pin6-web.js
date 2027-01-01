/**
 * @fileoverview Component nhập đúng 6 chữ số PIN (Liquid Glass 6 ô nhập) cho Web App.
 */

export function mountPin6Web(container, { autoSubmit = true, onComplete = null } = {}) {
  if (!container) return null;
  const group = document.createElement('div');
  group.className = 'pin6-group';
  const cells = [];

  for (let i = 0; i < 6; i++) {
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.inputMode = 'numeric';
    inp.maxLength = 1;
    inp.className = 'pin6-cell';
    inp.autocomplete = 'one-time-code';
    inp.setAttribute('aria-label', `Chữ số thứ ${i + 1}`);
    group.appendChild(inp);
    cells.push(inp);
  }

  const getValue = () => cells.map((c) => c.value).join('');
  const sync = () => {
    for (const c of cells) c.classList.toggle('is-filled', c.value.length === 1);
    const v = getValue();
    if (autoSubmit && /^\d{6}$/.test(v)) onComplete?.(v);
  };
  const fill = (raw, startIdx = 0) => {
    const digits = String(raw || '').replace(/\D/g, '').slice(0, 6);
    if (!digits) return;
    let idx = digits.length === 6 ? 0 : startIdx;
    for (let i = 0; i < digits.length && idx < 6; i++, idx++) cells[idx].value = digits[i];
    cells[Math.min(5, idx)].focus();
    sync();
  };

  cells.forEach((cell, idx) => {
    cell.addEventListener('input', () => {
      const clean = cell.value.replace(/\D/g, '');
      if (clean.length > 1) return fill(clean, idx);
      cell.value = clean;
      if (clean && idx < 5) cells[idx + 1].focus();
      sync();
    });
    cell.addEventListener('keydown', (ev) => {
      if (ev.key === 'Backspace' && !cell.value && idx > 0) {
        ev.preventDefault();
        cells[idx - 1].value = '';
        cells[idx - 1].focus();
        sync();
      } else if (ev.key === 'ArrowLeft' && idx > 0) {
        ev.preventDefault();
        cells[idx - 1].focus();
      } else if (ev.key === 'ArrowRight' && idx < 5) {
        ev.preventDefault();
        cells[idx + 1].focus();
      }
    });
    cell.addEventListener('focus', () => cell.select());
    cell.addEventListener('paste', (ev) => {
      ev.preventDefault();
      fill(ev.clipboardData?.getData('text') || '', idx);
    });
  });

  container.replaceChildren(group);
  return {
    getValue,
    reset: () => {
      for (const c of cells) c.value = '';
      sync();
      cells[0].focus();
    },
    focus: () => cells[0].focus(),
    shake: () => {
      group.classList.remove('pin6-shake');
      void group.offsetWidth;
      group.classList.add('pin6-shake');
      setTimeout(() => group.classList.remove('pin6-shake'), 400);
    },
  };
}
