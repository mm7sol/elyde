/* Elyde app theme: olympus (default), sable, dusk, or the original dark. Loaded in <head> so there is no flash. */
(() => {
  const THEMES = [['olympus', 'Olympus'], ['sable', 'Mint'], ['dusk', 'Deep'], ['', 'Dark']];
  const KEY = 'elyde-theme-2';
  let cur = 'olympus';
  try { const s = localStorage.getItem(KEY); if (s !== null && THEMES.some(([k]) => k === s)) cur = s; } catch {}
  const apply = (t) => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
  apply(cur);
  const label = (t) => THEMES.find(([k]) => k === t)[1];
  document.addEventListener('DOMContentLoaded', () => {
    const right = document.querySelector('.topbar-right');
    if (!right) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'theme-btn';
    const paint = () => { b.innerHTML = `<i aria-hidden="true"></i><span>${label(cur)}</span>`; b.title = `Theme: ${label(cur)} (click to change)`; b.setAttribute('aria-label', b.title); };
    paint();
    b.addEventListener('click', () => {
      const i = THEMES.findIndex(([k]) => k === cur);
      cur = THEMES[(i + 1) % THEMES.length][0];
      apply(cur); paint();
      try { localStorage.setItem(KEY, cur); } catch {}
      window.dispatchEvent(new Event('resize')); // let the terminal re-fit to its new frame
    });
    right.insertBefore(b, right.firstChild);
  });
})();
