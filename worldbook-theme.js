import { THEME_KEY } from './state.js';

export const icons = Object.freeze({
  book: 'M4 19V5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1 0-4h14M8 7h8m-8 4h6',
  link: 'M10 13a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-6-5.5l-1.5 1.5m2.5 4.5a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 6 5.5l1.5-1.5',
  layers: 'M12 3 3 8l9 5 9-5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  sliders: 'M5 4v16m7-16v16m7-16v16M2 8h6m1 8h6m1-5h6',
  close: 'm6 6 12 12M18 6 6 18',
  gear: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0-5v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1',
  chevron: 'm9 6 6 6-6 6',
});

export function wbIcon(name) {
  const d = icons[name];
  return d ? '<svg class="kl-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>' : '';
}

export function resolveKelaodeTheme() {
  const pref = globalThis.localStorage?.getItem(THEME_KEY);
  if (pref === 'light' || pref === 'dark') return pref;
  const host = globalThis.document?.body;
  if (host) {
    const color = getComputedStyle(host).getPropertyValue('--SmartThemeBlurTintColor').trim();
    const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/i.exec(color);
    if (rgb) return (0.2126 * +rgb[1] + 0.7152 * +rgb[2] + 0.0722 * +rgb[3]) < 134 ? 'dark' : 'light';
  }
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyKelaodeTheme(node, theme = resolveKelaodeTheme()) {
  if (node) {
    node.classList.add('kl-themed');
    node.dataset.klTheme = theme;
  }
  return theme;
}
