import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
    description: "陶瓷白底 · 柔彩微 3D 拱翼（与 iOS 图标一致）",
    badge: "默认"
  },
  {
    id: "monochrome",
    label: "黑白",
    description: "深炭黑底 · 银白立体浮雕（极简高对比）",
    badge: "经典"
  },
  {
    id: "dark",
    label: "暗夜柔彩",
    description: "午夜曜石底 · 发光柔彩微 3D（深色主题推荐）",
    badge: "深色"
  },
  {
    id: "indigo",
    label: "电光靛蓝",
    description: "冰白底 · 蓝宝石液态玻璃微虹彩",
    badge: "品牌"
  },
  {
    id: "minimal",
    label: "无底悬浮",
    description: "透明无外框 · 纯净悬浮柔彩拱翼",
    badge: "轻盈"
  }
] as const;

const VALID_STYLES = new Set<string>(DESKTOP_PLUGIN_ICON_STYLES.map((s) => s.id));

export function normalizeDesktopPluginIconStyle(value: unknown): DesktopPluginIconStyle {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (VALID_STYLES.has(s)) {
    return s as DesktopPluginIconStyle;
  }
  return "color";
}

// Smoothly rounded, optically balanced Antigravity levitating arch path in 128x128 viewBox.
// Derived from Google Antigravity's swept bell-curve arch with fuller, softer rounded wing tips.
const ARCH_PATH_CARD =
  "M96.2 98.4C102.0 102.4 109.4 98.0 103.6 90.8C84.4 71.2 88.2 21.6 64 21.6C39.8 21.6 43.6 71.2 24.4 90.8C18.6 98.0 26.0 102.4 31.8 98.4C49.0 85.4 48.0 64.0 64 64.0C80.0 64.0 79.0 85.4 96.2 98.4Z";

// Slightly larger optical scale when rendered frameless (transparent background)
const ARCH_PATH_FRAMELESS =
  "M102.6 104.6C109.4 109.2 118.0 104.0 111.2 95.6C88.5 72.4 93.0 14.0 64 14.0C35.0 14.0 39.5 72.4 16.8 95.6C10.0 104.0 18.6 109.2 25.4 104.6C46.0 89.2 44.8 63.8 64 63.8C83.2 63.8 82.0 89.2 102.6 104.6Z";

// Soft studio volumetric highlight & subtle inner-vault light
const INNER_VAULT_CARD =
  "M47.4 75.2C52.6 67.6 57.5 65.4 64 65.4C70.5 65.4 75.4 67.6 80.6 75.2";

const INNER_VAULT_FRAMELESS =
  "M44.2 77.0C50.4 67.9 56.3 65.3 64 65.3C71.7 65.3 77.6 67.9 83.8 77.0";

export function renderDesktopPluginIconSvg(
  style: DesktopPluginIconStyle,
  options: { idPrefix?: string; size?: number; className?: string } = {}
): string {
  const s = normalizeDesktopPluginIconStyle(style);
  const p = (options.idPrefix || `agy_${s}`).replace(/[^a-zA-Z0-9_-]/g, "_");
  const size = options.size ?? 128;
  const clsAttr = options.className ? ` class="${options.className}"` : "";

  if (s === "monochrome") {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}" fill="none"${clsAttr}>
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
    <clipPath id="${p}_clip">
      <path d="${ARCH_PATH_CARD}"/>
    </clipPath>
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
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}" fill="none"${clsAttr}>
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
    <clipPath id="${p}_clip">
      <path d="${ARCH_PATH_CARD}"/>
    </clipPath>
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
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}" fill="none"${clsAttr}>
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
    <clipPath id="${p}_clip">
      <path d="${ARCH_PATH_CARD}"/>
    </clipPath>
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
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}" fill="none"${clsAttr}>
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
    <clipPath id="${p}_clip">
      <path d="${ARCH_PATH_FRAMELESS}"/>
    </clipPath>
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

  // Default: "color" — porcelain white rounded badge + soft 3D Antigravity glass arch
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}" fill="none"${clsAttr}>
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
    <clipPath id="${p}_clip">
      <path d="${ARCH_PATH_CARD}"/>
    </clipPath>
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

export interface SyncDesktopPluginIconResult {
  style: DesktopPluginIconStyle;
  synced: boolean;
  writtenPaths: string[];
  error?: string;
}

/**
 * Synchronizes the chosen desktop plugin icon SVG to the installed Antigravity plugin
 * (`~/.gemini/config/plugins/agy-go/assets/logo.svg` by default) using atomic write-then-rename.
 */
export function syncDesktopPluginIcon(
  style: DesktopPluginIconStyle,
  opts: { pluginDir?: string } = {}
): SyncDesktopPluginIconResult {
  const normalized = normalizeDesktopPluginIconStyle(style);
  const svg = renderDesktopPluginIconSvg(normalized, { idPrefix: `agy_plugin_${normalized}`, size: 128 });
  const targetDir = opts.pluginDir ?? path.join(os.homedir(), ".gemini", "config", "plugins", "agy-go");
  const writtenPaths: string[] = [];

  try {
    const assetsDir = path.join(targetDir, "assets");
    if (!fs.existsSync(targetDir)) {
      return { style: normalized, synced: false, writtenPaths };
    }
    fs.mkdirSync(assetsDir, { recursive: true });
    const targetLogo = path.join(assetsDir, "logo.svg");
    const tmpLogo = `${targetLogo}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpLogo, svg, "utf8");
    fs.renameSync(tmpLogo, targetLogo);
    writtenPaths.push(targetLogo);
    return { style: normalized, synced: true, writtenPaths };
  } catch (err) {
    return {
      style: normalized,
      synced: false,
      writtenPaths,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
