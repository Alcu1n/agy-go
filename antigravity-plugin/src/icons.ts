/**
 * Unified 1.5px crisp linear SVG icon library + 5 rounded 3D Antigravity-inspired
 * desktop plugin icon styles (zero emoji stand-ins).
 */
export type DesktopPluginIconStyle = "color" | "monochrome" | "dark" | "indigo" | "minimal";

export interface DesktopPluginIconStyleOption {
  id: DesktopPluginIconStyle;
  label: string;
  description: string;
  badge: string;
}

export const DESKTOP_PLUGIN_ICON_STYLES: readonly DesktopPluginIconStyleOption[] = [
  {
    id: "color",
    label: "彩色",
    description: "陶瓷白底 · 柔彩微 3D 拱翼",
    badge: "默认",
  },
  {
    id: "monochrome",
    label: "黑白",
    description: "深炭黑底 · 银白立体浮雕",
    badge: "经典",
  },
  {
    id: "dark",
    label: "暗夜柔彩",
    description: "午夜曜石 · 发光柔彩微 3D",
    badge: "深色",
  },
  {
    id: "indigo",
    label: "电光靛蓝",
    description: "冰白底 · 蓝宝石液态玻璃",
    badge: "品牌",
  },
  {
    id: "minimal",
    label: "无底悬浮",
    description: "透明无框 · 纯净悬浮拱翼",
    badge: "轻盈",
  },
] as const;

const VALID_ICON_STYLES = new Set<string>(DESKTOP_PLUGIN_ICON_STYLES.map((s) => s.id));

export function normalizeDesktopPluginIconStyle(value: unknown): DesktopPluginIconStyle {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  return VALID_ICON_STYLES.has(s) ? (s as DesktopPluginIconStyle) : "color";
}

const ARCH_PATH_CARD =
  "M96.2 98.4C102.0 102.4 109.4 98.0 103.6 90.8C84.4 71.2 88.2 21.6 64 21.6C39.8 21.6 43.6 71.2 24.4 90.8C18.6 98.0 26.0 102.4 31.8 98.4C49.0 85.4 48.0 64.0 64 64.0C80.0 64.0 79.0 85.4 96.2 98.4Z";

const ARCH_PATH_FRAMELESS =
  "M102.6 104.6C109.4 109.2 118.0 104.0 111.2 95.6C88.5 72.4 93.0 14.0 64 14.0C35.0 14.0 39.5 72.4 16.8 95.6C10.0 104.0 18.6 109.2 25.4 104.6C46.0 89.2 44.8 63.8 64 63.8C83.2 63.8 82.0 89.2 102.6 104.6Z";

const INNER_VAULT_CARD =
  "M47.4 75.2C52.6 67.6 57.5 65.4 64 65.4C70.5 65.4 75.4 67.6 80.6 75.2";

const INNER_VAULT_FRAMELESS =
  "M44.2 77.0C50.4 67.9 56.3 65.3 64 65.3C71.7 65.3 77.6 67.9 83.8 77.0";

export function renderBrandIconSvg(
  style: DesktopPluginIconStyle = "color",
  size = 28,
  idPrefix = "agy_brand"
): string {
  const s = normalizeDesktopPluginIconStyle(style);
  const p = `${idPrefix}_${s}`.replace(/[^a-zA-Z0-9_-]/g, "_");

  if (s === "monochrome") {
    return `<svg class="brand-svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="${p}_bg" x1="16" y1="8" x2="112" y2="122" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#22252C"/>
          <stop offset="55%" stop-color="#14161B"/>
          <stop offset="100%" stop-color="#0B0C10"/>
        </linearGradient>
        <radialGradient id="${p}_bgGlow" cx="64" cy="54" r="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.10"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="${p}_body" x1="28" y1="22" x2="96" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FFFFFF"/>
          <stop offset="38%" stop-color="#E4E8EE"/>
          <stop offset="72%" stop-color="#BAC2CE"/>
          <stop offset="100%" stop-color="#8F98A6"/>
        </linearGradient>
        <radialGradient id="${p}_dome" cx="56" cy="36" r="52" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.92"/>
          <stop offset="48%" stop-color="#DCE2EA" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#5D6470" stop-opacity="0.24"/>
        </radialGradient>
        <radialGradient id="${p}_spec" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.92"/>
          <stop offset="52%" stop-color="#FFFFFF" stop-opacity="0.42"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_shadow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.26"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <clipPath id="${p}_clip"><path d="${ARCH_PATH_CARD}"/></clipPath>
      </defs>
      <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bg)"/>
      <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bgGlow)"/>
      <rect x="2.75" y="2.75" width="122.5" height="122.5" rx="27.25" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="1.5"/>
      <ellipse cx="64" cy="109" rx="34" ry="5.5" fill="url(#${p}_shadow)"/>
      <g clip-path="url(#${p}_clip)">
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_body)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_dome)"/>
        <ellipse cx="56" cy="36" rx="18" ry="26" transform="rotate(-14 56 36)" fill="url(#${p}_spec)"/>
        <path d="${ARCH_PATH_CARD}" stroke="#FFFFFF" stroke-opacity="0.56" stroke-width="2.6"/>
      </g>
      <path d="${INNER_VAULT_CARD}" stroke="#FFFFFF" stroke-opacity="0.72" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }

  if (s === "dark") {
    return `<svg class="brand-svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="${p}_bg" x1="16" y1="6" x2="114" y2="122" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#171E2E"/>
          <stop offset="55%" stop-color="#101522"/>
          <stop offset="100%" stop-color="#0A0D15"/>
        </linearGradient>
        <radialGradient id="${p}_bgGlow" cx="64" cy="52" r="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#4B7BFF" stop-opacity="0.15"/>
          <stop offset="100%" stop-color="#0A0D15" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="${p}_tri" x1="24" y1="98" x2="104" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FA5B52"/>
          <stop offset="30%" stop-color="#F6CA44"/>
          <stop offset="66%" stop-color="#3E82FF"/>
          <stop offset="100%" stop-color="#22C98A"/>
        </linearGradient>
        <radialGradient id="${p}_blueCrown" cx="72" cy="36" r="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#4B8BFF" stop-opacity="0.95"/>
          <stop offset="55%" stop-color="#3B79F6" stop-opacity="0.55"/>
          <stop offset="100%" stop-color="#3B79F6" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_greenWing" cx="98" cy="94" r="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#24D48F" stop-opacity="0.96"/>
          <stop offset="55%" stop-color="#19BD7F" stop-opacity="0.58"/>
          <stop offset="100%" stop-color="#19BD7F" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_redWing" cx="28" cy="96" r="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FF5F56" stop-opacity="0.96"/>
          <stop offset="58%" stop-color="#FA7D4A" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#FA7D4A" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_spec" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
          <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.32"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_shL" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FF5E57" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#FF5E57" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_shR" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#1FD08C" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#1FD08C" stop-opacity="0"/>
        </radialGradient>
        <clipPath id="${p}_clip"><path d="${ARCH_PATH_CARD}"/></clipPath>
      </defs>
      <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bg)"/>
      <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bgGlow)"/>
      <rect x="2.75" y="2.75" width="122.5" height="122.5" rx="27.25" stroke="#8FB0FF" stroke-opacity="0.16" stroke-width="1.5"/>
      <ellipse cx="36" cy="109" rx="22" ry="5.5" fill="url(#${p}_shL)"/>
      <ellipse cx="92" cy="109" rx="22" ry="5.5" fill="url(#${p}_shR)"/>
      <g clip-path="url(#${p}_clip)">
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_tri)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_blueCrown)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_greenWing)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_redWing)"/>
        <ellipse cx="56" cy="36" rx="18" ry="26" transform="rotate(-14 56 36)" fill="url(#${p}_spec)"/>
        <path d="${ARCH_PATH_CARD}" stroke="#FFFFFF" stroke-opacity="0.46" stroke-width="2.4"/>
      </g>
      <path d="${INNER_VAULT_CARD}" stroke="#FFFFFF" stroke-opacity="0.65" stroke-width="1.9" stroke-linecap="round"/>
    </svg>`;
  }

  if (s === "indigo") {
    return `<svg class="brand-svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="${p}_bg" x1="12" y1="6" x2="116" y2="122" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FBFCFF"/>
          <stop offset="60%" stop-color="#F2F5FC"/>
          <stop offset="100%" stop-color="#E7EEF9"/>
        </linearGradient>
        <linearGradient id="${p}_body" x1="48" y1="20" x2="88" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#76A9FF"/>
          <stop offset="46%" stop-color="#3F6CF7"/>
          <stop offset="100%" stop-color="#2952DF"/>
        </linearGradient>
        <radialGradient id="${p}_mint" cx="98" cy="94" r="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#48E0BE" stop-opacity="0.72"/>
          <stop offset="60%" stop-color="#38C9D8" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#38C9D8" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_coral" cx="30" cy="88" r="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FF9E92" stop-opacity="0.58"/>
          <stop offset="60%" stop-color="#B088FF" stop-opacity="0.26"/>
          <stop offset="100%" stop-color="#B088FF" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_spec" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.90"/>
          <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_shadow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#365DE0" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#365DE0" stop-opacity="0"/>
        </radialGradient>
        <clipPath id="${p}_clip"><path d="${ARCH_PATH_CARD}"/></clipPath>
      </defs>
      <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bg)"/>
      <rect x="2.75" y="2.75" width="122.5" height="122.5" rx="27.25" stroke="#2D4A8C" stroke-opacity="0.10" stroke-width="1.5"/>
      <ellipse cx="64" cy="109" rx="34" ry="5.5" fill="url(#${p}_shadow)"/>
      <g clip-path="url(#${p}_clip)">
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_body)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_mint)"/>
        <path d="${ARCH_PATH_CARD}" fill="url(#${p}_coral)"/>
        <ellipse cx="56" cy="36" rx="18" ry="26" transform="rotate(-14 56 36)" fill="url(#${p}_spec)"/>
        <path d="${ARCH_PATH_CARD}" stroke="#FFFFFF" stroke-opacity="0.52" stroke-width="2.4"/>
      </g>
      <path d="${INNER_VAULT_CARD}" stroke="#FFFFFF" stroke-opacity="0.72" stroke-width="1.9" stroke-linecap="round"/>
    </svg>`;
  }

  if (s === "minimal") {
    return `<svg class="brand-svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="${p}_tri" x1="16" y1="104" x2="112" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FA5C52"/>
          <stop offset="30%" stop-color="#FFD048"/>
          <stop offset="64%" stop-color="#3E82FF"/>
          <stop offset="100%" stop-color="#1AC283"/>
        </linearGradient>
        <radialGradient id="${p}_blueCrown" cx="72" cy="30" r="52" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#4585FF" stop-opacity="0.96"/>
          <stop offset="56%" stop-color="#3877F5" stop-opacity="0.52"/>
          <stop offset="100%" stop-color="#3877F5" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_greenWing" cx="104" cy="100" r="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#1ECA87" stop-opacity="0.96"/>
          <stop offset="58%" stop-color="#17B57A" stop-opacity="0.54"/>
          <stop offset="100%" stop-color="#17B57A" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_redWing" cx="22" cy="102" r="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FF5D54" stop-opacity="0.96"/>
          <stop offset="56%" stop-color="#FA7C47" stop-opacity="0.44"/>
          <stop offset="100%" stop-color="#FA7C47" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_spec" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
          <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.32"/>
          <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${p}_shadow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#1E2B44" stop-opacity="0.18"/>
          <stop offset="100%" stop-color="#1E2B44" stop-opacity="0"/>
        </radialGradient>
        <clipPath id="${p}_clip"><path d="${ARCH_PATH_FRAMELESS}"/></clipPath>
      </defs>
      <ellipse cx="64" cy="116" rx="38" ry="5.5" fill="url(#${p}_shadow)"/>
      <g clip-path="url(#${p}_clip)">
        <path d="${ARCH_PATH_FRAMELESS}" fill="url(#${p}_tri)"/>
        <path d="${ARCH_PATH_FRAMELESS}" fill="url(#${p}_blueCrown)"/>
        <path d="${ARCH_PATH_FRAMELESS}" fill="url(#${p}_greenWing)"/>
        <path d="${ARCH_PATH_FRAMELESS}" fill="url(#${p}_redWing)"/>
        <ellipse cx="55" cy="31" rx="21" ry="30" transform="rotate(-14 55 31)" fill="url(#${p}_spec)"/>
        <path d="${ARCH_PATH_FRAMELESS}" stroke="#FFFFFF" stroke-opacity="0.48" stroke-width="2.6"/>
      </g>
      <path d="${INNER_VAULT_FRAMELESS}" stroke="#FFFFFF" stroke-opacity="0.68" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }

  return `<svg class="brand-svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="${p}_bg" x1="12" y1="6" x2="116" y2="122" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#FFFFFF"/>
        <stop offset="58%" stop-color="#F5F7FC"/>
        <stop offset="100%" stop-color="#E9EFF8"/>
      </linearGradient>
      <linearGradient id="${p}_tri" x1="24" y1="98" x2="104" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#FA5D54"/>
        <stop offset="30%" stop-color="#FBD04C"/>
        <stop offset="65%" stop-color="#4082FA"/>
        <stop offset="100%" stop-color="#1AC284"/>
      </linearGradient>
      <radialGradient id="${p}_blueCrown" cx="72" cy="36" r="46" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#4485FF" stop-opacity="0.96"/>
        <stop offset="56%" stop-color="#3A78F5" stop-opacity="0.54"/>
        <stop offset="100%" stop-color="#3A78F5" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_greenWing" cx="98" cy="94" r="40" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1ECA87" stop-opacity="0.96"/>
        <stop offset="58%" stop-color="#18B77C" stop-opacity="0.55"/>
        <stop offset="100%" stop-color="#18B77C" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_redWing" cx="28" cy="96" r="38" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#FA5B52" stop-opacity="0.96"/>
        <stop offset="56%" stop-color="#FB7D4B" stop-opacity="0.42"/>
        <stop offset="100%" stop-color="#FB7D4B" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_spec" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.90"/>
        <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_shL" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#D96B66" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#D96B66" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_shC" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#4A6491" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="#4A6491" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${p}_shR" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#22A87A" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#22A87A" stop-opacity="0"/>
      </radialGradient>
      <clipPath id="${p}_clip"><path d="${ARCH_PATH_CARD}"/></clipPath>
    </defs>
    <rect x="2" y="2" width="124" height="124" rx="28" fill="url(#${p}_bg)"/>
    <rect x="2.75" y="2.75" width="122.5" height="122.5" rx="27.25" stroke="#1E2C47" stroke-opacity="0.09" stroke-width="1.5"/>
    <ellipse cx="36" cy="109" rx="20" ry="5" fill="url(#${p}_shL)"/>
    <ellipse cx="64" cy="109.5" rx="28" ry="5" fill="url(#${p}_shC)"/>
    <ellipse cx="92" cy="109" rx="20" ry="5" fill="url(#${p}_shR)"/>
    <g clip-path="url(#${p}_clip)">
      <path d="${ARCH_PATH_CARD}" fill="url(#${p}_tri)"/>
      <path d="${ARCH_PATH_CARD}" fill="url(#${p}_blueCrown)"/>
      <path d="${ARCH_PATH_CARD}" fill="url(#${p}_greenWing)"/>
      <path d="${ARCH_PATH_CARD}" fill="url(#${p}_redWing)"/>
      <ellipse cx="56" cy="36" rx="18" ry="26" transform="rotate(-14 56 36)" fill="url(#${p}_spec)"/>
      <path d="${ARCH_PATH_CARD}" stroke="#FFFFFF" stroke-opacity="0.54" stroke-width="2.4"/>
    </g>
    <path d="${INNER_VAULT_CARD}" stroke="#FFFFFF" stroke-opacity="0.72" stroke-width="1.9" stroke-linecap="round"/>
  </svg>`;
}

const svg = (paths: string, size = 15, cls = "") =>
  `<svg class="ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const Icons = {
  brand: (style: DesktopPluginIconStyle = "color", size = 28, idPrefix = "agy_brand") =>
    renderBrandIconSvg(style, size, idPrefix),
  settings: (s = 14) =>
    svg(
      `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>`,
      s
    ),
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
