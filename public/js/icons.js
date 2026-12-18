/**
 * Crisp local inline SVG icons for Yxdkp Terminal (14–16px stroke icons).
 * Replaces emoji and inconsistent unicode symbols across topbar, chart tools, status badges, and modals.
 */

const SVG_BASE = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

export const ICONS = Object.freeze({
  search: `<svg ${SVG_BASE}><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>`,
  refresh: `<svg ${SVG_BASE}><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v2.8h-2.8"/></svg>`,
  settings: `<svg ${SVG_BASE}><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>`,
  soundOn: `<svg ${SVG_BASE}><path d="M2.5 6.2h2.6l3.2-2.7v9l-3.2-2.7H2.5z"/><path d="M11 5.6a3.5 3.5 0 0 1 0 4.8"/><path d="M12.9 3.8a6 6 0 0 1 0 8.4"/></svg>`,
  soundOff: `<svg ${SVG_BASE}><path d="M2.5 6.2h2.6l3.2-2.7v9l-3.2-2.7H2.5z"/><path d="m11 6 3 4M14 6l-3 4"/></svg>`,
  bookmark: `<svg ${SVG_BASE}><path d="M4 2.5h8v11l-4-2.6-4 2.6z"/></svg>`,
  star: `<svg ${SVG_BASE}><path d="m8 2.2 1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.2l.7-4-2.9-2.8 4-.6z"/></svg>`,
  starFilled: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="m8 2.2 1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.2l.7-4-2.9-2.8 4-.6z"/></svg>`,
  help: `<svg ${SVG_BASE}><circle cx="8" cy="8" r="6"/><path d="M6.2 6.2a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.7-.9 1.4"/><circle cx="8" cy="11.8" r="0.6" fill="currentColor" stroke="none"/></svg>`,
  close: `<svg ${SVG_BASE}><path d="m4 4 8 8M12 4l-8 8"/></svg>`,
  expand: `<svg ${SVG_BASE}><path d="M9.5 2.5h4v4M13.5 2.5 9.2 6.8M6.5 13.5h-4v-4M2.5 13.5l4.3-4.3"/></svg>`,
  compress: `<svg ${SVG_BASE}><path d="M13.5 6.5h-4v-4M9.5 6.5l4-4M2.5 9.5h4v4M6.5 9.5l-4 4"/></svg>`,
  cursor: `<svg ${SVG_BASE}><path d="M8 2v12M2 8h12"/><circle cx="8" cy="8" r="1.5"/></svg>`,
  hline: `<svg ${SVG_BASE}><path d="M2 8h12"/><circle cx="5" cy="8" r="1.4" fill="currentColor"/><circle cx="11" cy="8" r="1.4" fill="currentColor"/></svg>`,
  trend: `<svg ${SVG_BASE}><path d="M2.5 12.5 13.5 3.5"/><circle cx="3.2" cy="11.9" r="1.4" fill="currentColor"/><circle cx="12.8" cy="4.1" r="1.4" fill="currentColor"/></svg>`,
  measure: `<svg ${SVG_BASE}><rect x="2" y="5" width="12" height="6" rx="1"/><path d="M5 5v2.2M8 5v3M11 5v2.2"/></svg>`,
  fit: `<svg ${SVG_BASE}><path d="M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3"/><circle cx="8" cy="8" r="1.3"/></svg>`,
  trash: `<svg ${SVG_BASE}><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>`,
  panelLeft: `<svg ${SVG_BASE}><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6 2.5v11"/></svg>`,
  panelRight: `<svg ${SVG_BASE}><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M10 2.5v11"/></svg>`,
  layout1: `<svg ${SVG_BASE}><rect x="2.2" y="2.5" width="11.6" height="11" rx="1.4"/></svg>`,
  layout2: `<svg ${SVG_BASE}><rect x="2.2" y="2.5" width="11.6" height="11" rx="1.4"/><path d="M8 2.5v11"/></svg>`,
  layout4: `<svg ${SVG_BASE}><rect x="2.2" y="2.5" width="11.6" height="11" rx="1.4"/><path d="M8 2.5v11M2.2 8h11.6"/></svg>`,
  pause: `<svg ${SVG_BASE}><path d="M5.5 3.5v9M10.5 3.5v9"/></svg>`,
  play: `<svg ${SVG_BASE}><path d="M5 3.5 12.5 8 5 12.5z"/></svg>`,
  eye: `<svg ${SVG_BASE}><path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z"/><circle cx="8" cy="8" r="1.8"/></svg>`,
  eyeOff: `<svg ${SVG_BASE}><path d="M2.2 2.2 13.8 13.8"/><path d="M5.4 4.4A6.8 6.8 0 0 1 8 4c3.8 0 6.2 4 6.2 4a11 11 0 0 1-2.1 2.4M9.8 11.7A6.5 6.5 0 0 1 8 12c-3.8 0-6.2-4-6.2-4a11 11 0 0 1 2.3-2.6"/></svg>`,
  edit: `<svg ${SVG_BASE}><path d="M11.2 2.6 13.4 4.8 5.6 12.6H3.4v-2.2z"/></svg>`,
  sliders: `<svg ${SVG_BASE}><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="7" cy="11.5" r="1.4" fill="currentColor"/></svg>`,
  globe: `<svg ${SVG_BASE}><circle cx="8" cy="8" r="5.8"/><path d="M2.5 8h11M8 2.2c1.8 1.6 2.5 3.6 2.5 5.8S9.8 12.2 8 13.8M8 2.2C6.2 3.8 5.5 5.8 5.5 8s.7 4.2 2.5 5.8"/></svg>`,
  pulse: `<svg ${SVG_BASE}><path d="M1.5 8h2.8l1.6-4.2 2.6 8.4L10.3 8h4.2"/></svg>`,
  live: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><circle cx="6" cy="6" r="3.6"/></svg>`,
  delayed: `<svg ${SVG_BASE}><circle cx="8" cy="8" r="5.5"/><path d="M8 4.8v3.4l2.2 1.4"/></svg>`,
  cached: `<svg ${SVG_BASE}><ellipse cx="8" cy="4.2" rx="4.8" ry="1.9"/><path d="M3.2 4.2v7.6c0 1 2.1 1.9 4.8 1.9s4.8-.9 4.8-1.9V4.2"/><path d="M3.2 8c0 1 2.1 1.9 4.8 1.9s4.8-.9 4.8-1.9"/></svg>`,
  offline: `<svg ${SVG_BASE}><path d="M2.5 2.5 13.5 13.5"/><path d="M4.2 6.8a5.4 5.4 0 0 1 7.6 0"/><path d="M6.2 9.4a2.6 2.6 0 0 1 3.6 0"/><circle cx="8" cy="12" r="0.8" fill="currentColor" stroke="none"/></svg>`,
  bell: `<svg ${SVG_BASE}><path d="M4.2 6.8a3.8 3.8 0 0 1 7.6 0c0 3 1.2 4 1.2 4H3s1.2-1 1.2-4z"/><path d="M6.6 12.5a1.5 1.5 0 0 0 2.8 0"/></svg>`,
  reset: `<svg ${SVG_BASE}><path d="M3 7.5A5 5 0 1 1 4.5 11"/><path d="M3 3.5v4h4"/></svg>`,
  more: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>`
});

export function iconHtml(name, cls = "svg-ico") {
  const svg = ICONS[name] || "";
  return `<span class="${cls}" aria-hidden="true">${svg}</span>`;
}
