/**
 * Unified 1.5px crisp linear SVG icon library (zero emoji stand-ins).
 */
const svg = (paths: string, size = 15, cls = "") =>
  `<svg class="ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const Icons = {
  brand: () =>
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="5.5" stroke="currentColor" stroke-width="1.8"/>
      <path d="M8.5 14.8L12 7.8l3.5 7M9.7 12.6h4.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="17.2" cy="7.4" r="1.4" fill="currentColor"/>
    </svg>`,
  plus: (s = 15) => svg(`<path d="M12 5v14M5 12h14"/>`, s),
  search: (s = 14) => svg(`<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>`, s),
  refresh: (s = 14) => svg(`<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>`, s),
  qr: (s = 15) =>
    svg(
      `<rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><path d="M14 14h3v3h-3zM20 14v3M14 20h7"/>`,
      s
    ),
  chevronDown: (s = 13) => svg(`<path d="M6 9l6 6 6-6"/>`, s),
  chevronRight: (s = 13) => svg(`<path d="M9 6l6 6-6 6"/>`, s),
  folder: (s = 14) => svg(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`, s),
  folderPlus: (s = 14) => svg(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6M9 14h6"/>`, s),
  at: (s = 14) => svg(`<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>`, s),
  slash: (s = 14) => svg(`<path d="M16 4L8 20"/>`, s),
  plug: (s = 13) => svg(`<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z"/>`, s),
  book: (s = 13) => svg(`<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`, s),
  arrowUp: (s = 13) => svg(`<path d="M12 19V5M5 12l7-7 7 7"/>`, s),
  branch: (s = 12) => svg(`<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="8" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M6 8.2v7.6M18 10.2c0 4-5.5 3.2-12 5.6"/>`, s),
  pin: (s = 12) => svg(`<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1h1V4H7v2h1a1 1 0 0 1 1 1z"/>`, s),
  edit: (s = 13) => svg(`<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>`, s),
  trash: (s = 13) => svg(`<path d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>`, s),
  terminal: (s = 14) => svg(`<path d="M4 17l6-5-6-5M12 19h8"/>`, s),
  exportDesktop: (s = 14) => svg(`<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="M12 8v5M9.5 10.5L12 8l2.5 2.5"/>`, s),
  diff: (s = 14) => svg(`<path d="M12 3v18M5 8h4M7 6v4M15 16h4"/>`, s),
  chat: (s = 14) => svg(`<path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.9-.9L3 21l1.4-5.2A8.5 8.5 0 1 1 21 12z"/>`, s),
  send: (s = 15) => svg(`<path d="M12 19V5M6 11l6-6 6 6"/>`, s),
  stop: (s = 14) => `<svg class="ico" width="${s}" height="${s}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>`,
  image: (s = 15) => svg(`<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5-8 8"/>`, s),
  copy: (s = 13) => svg(`<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`, s),
  check: (s = 13) => svg(`<path d="M20 6L9 17l-5-5"/>`, s),
  x: (s = 14) => svg(`<path d="M18 6L6 18M6 6l12 12"/>`, s),
  menu: (s = 16) => svg(`<path d="M4 7h16M4 12h16M4 17h16"/>`, s),
  spark: (s = 13) => svg(`<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>`, s),
  file: (s = 13) => svg(`<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>`, s),
  shield: (s = 15) => svg(`<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M12 8v4M12 15.5h.01"/>`, s),
  arrowDown: (s = 14) => svg(`<path d="M12 5v14M6 13l6 6 6-6"/>`, s),
  phone: (s = 13) => svg(`<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M11 18h2"/>`, s),
  cpu: (s = 13) => svg(`<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>`, s),
  toolCategory: (cat: string) => {
    switch (cat) {
      case "read":
        return svg(`<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>`, 13);
      case "edit":
        return svg(`<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>`, 13);
      case "command":
        return svg(`<path d="M4 17l6-5-6-5M12 19h8"/>`, 13);
      case "search":
        return svg(`<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>`, 13);
      case "mcp":
        return svg(`<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4"/>`, 13);
      default:
        return svg(`<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>`, 13);
    }
  },
};
