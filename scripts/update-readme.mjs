import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const OWNER = process.env.GITHUB_REPOSITORY_OWNER || "pubuduishan";
const MEDIUM_USER = process.env.MEDIUM_USER || "pubuduishan";
const REPO_LIMIT = Number(process.env.REPO_LIMIT || 6);
const POST_LIMIT = Number(process.env.POST_LIMIT || 4);
const TOKEN = process.env.GITHUB_TOKEN;
const README = "README.md";
const GENERATED_DIR = path.join("assets", "generated");
const REPOS_DIR = path.join(GENERATED_DIR, "repos");
const MEDIUM_DIR = path.join(GENERATED_DIR, "medium");

const baseHeaders = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 (compatible; profile-readme-updater/1.0)",
};

const ghHeaders = {
  ...baseHeaders,
  Accept: "application/vnd.github+json",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

// ---------- helpers ----------

function decodeEntities(text) {
  return (text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function escapeXml(text) {
  return (text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripRssQuery(url) {
  try {
    const u = new URL(url.trim());
    u.searchParams.delete("source");
    return u.toString();
  } catch {
    return (url || "").split("?")[0].trim();
  }
}

function formatDate(dateStr) {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatShortDay(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function wrapTitle(title, maxChars = 37, maxLines = 2) {
  const words = title.split(/\s+/);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }

  if (lines.length < maxLines && current) {
    const consumed = lines.join(" ").split(/\s+/).filter(Boolean).length;
    const remaining = words.slice(consumed).join(" ");
    if (remaining.length > maxChars) {
      lines.push(remaining.slice(0, maxChars - 1).trimEnd() + "…");
    } else {
      lines.push(remaining);
    }
  }

  return lines.slice(0, maxLines);
}

function replaceSection(readme, name, content, { required = false } = {}) {
  const start = `<!--${name}:START-->`;
  const end = `<!--${name}:END-->`;
  const startIdx = readme.indexOf(start);
  const endIdx = readme.indexOf(end);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    if (required) throw new Error(`Markers for ${name} not found in ${README}`);
    console.log(`Skipping ${name}: markers not found.`);
    return readme;
  }

  return (
    readme.slice(0, startIdx + start.length) +
    "\n" +
    content +
    "\n" +
    readme.slice(endIdx)
  );
}

// ---------- GitHub data fetching (REST + Public Contributions Calendar) ----------

async function fetchUserProfile() {
  const res = await fetch(`https://api.github.com/users/${OWNER}`, {
    headers: ghHeaders,
  });
  if (!res.ok) {
    throw new Error(`GitHub user API responded ${res.status}`);
  }
  return await res.json();
}

async function fetchAllRepos() {
  const url =
    `https://api.github.com/users/${OWNER}/repos` +
    `?type=owner&sort=pushed&direction=desc&per_page=100`;

  const res = await fetch(url, { headers: ghHeaders });
  if (!res.ok) {
    throw new Error(`GitHub repos API responded ${res.status}: ${await res.text()}`);
  }
  return await res.json();
}

function parseContributionHtml(html) {
  const idToDate = new Map();
  for (const m of html.matchAll(
    /data-date="(\d{4}-\d{2}-\d{2})"[^>]*id="(contribution-day-component-\d+-\d+)"/g
  )) {
    idToDate.set(m[2], m[1]);
  }
  // Also handle reversed attribute order if GitHub ever flips it
  for (const m of html.matchAll(
    /id="(contribution-day-component-\d+-\d+)"[^>]*data-date="(\d{4}-\d{2}-\d{2})"/g
  )) {
    if (!idToDate.has(m[1])) idToDate.set(m[1], m[2]);
  }

  const days = new Map();
  for (const m of html.matchAll(
    /for="(contribution-day-component-\d+-\d+)"[^>]*>([^<]+)</g
  )) {
    const date = idToDate.get(m[1]);
    if (!date) continue;
    const countMatch = m[2].trim().match(/^(\d+)\s+contribution/i);
    days.set(date, countMatch ? Number(countMatch[1]) : 0);
  }
  return days;
}

async function fetchContributionHistory(createdAt) {
  const startYear = Math.max(2015, new Date(createdAt || "2021-01-01").getUTCFullYear());
  const currentYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = startYear; y <= currentYear; y++) years.push(y);

  const allDays = new Map();
  let lastYearTotal = 0;

  const htmlHeaders = {
    "User-Agent": baseHeaders["User-Agent"],
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };

  // Fetch rolling last-year view + each historical calendar year in parallel
  const requests = [
    fetch(`https://github.com/users/${OWNER}/contributions`, { headers: htmlHeaders })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const tm = html.match(/([\d,]+)\s+contributions?\s+in\s+the\s+last\s+year/i);
        if (tm) lastYearTotal = Number(tm[1].replace(/,/g, ""));
        for (const [d, c] of parseContributionHtml(html)) allDays.set(d, c);
      })
      .catch(() => {}),
    ...years.map((y) =>
      fetch(`https://github.com/users/${OWNER}/contributions?from=${y}-01-01&to=${y}-12-31`, {
        headers: htmlHeaders,
      })
        .then((r) => (r.ok ? r.text() : ""))
        .then((html) => {
          for (const [d, c] of parseContributionHtml(html)) {
            allDays.set(d, Math.max(allDays.get(d) || 0, c));
          }
        })
        .catch(() => {})
    ),
  ];

  await Promise.all(requests);

  const todayIso = new Date().toISOString().slice(0, 10);
  const sorted = [...allDays.entries()]
    .filter(([d]) => d <= todayIso)
    .sort((a, b) => a[0].localeCompare(b[0]));

  const totalAllTime = sorted.reduce((acc, [, c]) => acc + c, 0);

  // Compute longest & current streaks
  let longestStreak = 0;
  let running = 0;
  for (const [, count] of sorted) {
    if (count > 0) {
      running++;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  let currentStreak = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const [date, count] = sorted[i];
    if (count > 0) {
      currentStreak++;
    } else if (i === sorted.length - 1 && date === todayIso) {
      // Allow today to still have 0 contributions without breaking yesterday's active streak
      continue;
    } else {
      break;
    }
  }

  const last31 = sorted.slice(-31);
  return {
    totalAllTime: totalAllTime || lastYearTotal,
    lastYearTotal: lastYearTotal || totalAllTime,
    currentStreak,
    longestStreak,
    last31,
  };
}

async function fetchLanguageStats(repos) {
  const nonForks = repos.filter((r) => !r.fork && !r.private);
  const totals = new Map();

  // Fetch exact byte counts for up to 25 recent non-fork repos; fallback to primary language
  const batch = nonForks.slice(0, 25);
  const results = await Promise.all(
    batch.map(async (r) => {
      try {
        const res = await fetch(r.languages_url, { headers: ghHeaders });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    })
  );

  let anyBytes = false;
  for (const langObj of results) {
    if (!langObj || typeof langObj !== "object") continue;
    for (const [lang, bytes] of Object.entries(langObj)) {
      if (typeof bytes === "number" && bytes > 0) {
        anyBytes = true;
        totals.set(lang, (totals.get(lang) || 0) + bytes);
      }
    }
  }

  if (!anyBytes) {
    for (const r of nonForks) {
      if (r.language) totals.set(r.language, (totals.get(r.language) || 0) + 1);
    }
  }

  const grandTotal = [...totals.values()].reduce((a, b) => a + b, 0) || 1;
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, bytes]) => ({
      name,
      bytes,
      pct: (bytes / grandTotal) * 100,
    }));

  return {
    totalLanguages: totals.size,
    top: ranked.slice(0, 6),
  };
}

// ---------- Spatial OS Themes ----------

const CARD_THEMES = [
  { accent: "#00F0FF", soft: "#7DD3FC", pillBg: "#092136", border: "#1B3B5E" },
  { accent: "#C084FC", soft: "#E9D5FF", pillBg: "#1A1034", border: "#3B2464" },
  { accent: "#00FFA3", soft: "#6EE7B7", pillBg: "#082422", border: "#154A42" },
  { accent: "#60A5FA", soft: "#BFDBFE", pillBg: "#101E3A", border: "#243B6B" },
];

const LANG_COLORS = {
  TypeScript: "#3B82F6",
  JavaScript: "#FACC15",
  Dart: "#00F0FF",
  Flutter: "#00F0FF",
  Go: "#22D3EE",
  Python: "#00FFA3",
  Java: "#F97316",
  PHP: "#C084FC",
  Kotlin: "#A855F7",
  "C++": "#F43F5E",
  CMake: "#EF4444",
  C: "#94A3B8",
  HTML: "#FB923C",
  CSS: "#818CF8",
  Vue: "#34D399",
  Blade: "#E879F9",
  Shell: "#10B981",
};

const LANG_THEMES = {
  TypeScript: { accent: "#60A5FA", soft: "#BFDBFE", pillBg: "#101E3A", border: "#243B6B" },
  JavaScript: { accent: "#FACC15", soft: "#FEF08A", pillBg: "#211D0C", border: "#4A3E14" },
  Dart: { accent: "#00F0FF", soft: "#7DD3FC", pillBg: "#092136", border: "#1B3B5E" },
  Flutter: { accent: "#00F0FF", soft: "#7DD3FC", pillBg: "#092136", border: "#1B3B5E" },
  Go: { accent: "#22D3EE", soft: "#A5F3FC", pillBg: "#08242C", border: "#154A58" },
  Python: { accent: "#00FFA3", soft: "#6EE7B7", pillBg: "#082422", border: "#154A42" },
  PHP: { accent: "#C084FC", soft: "#E9D5FF", pillBg: "#1A1034", border: "#3B2464" },
  Kotlin: { accent: "#A855F7", soft: "#E9D5FF", pillBg: "#1A1034", border: "#3B2464" },
  Vue: { accent: "#34D399", soft: "#A7F3D0", pillBg: "#082422", border: "#154A42" },
  Java: { accent: "#FB923C", soft: "#FED7AA", pillBg: "#24160B", border: "#4E2E16" },
  HTML: { accent: "#FB923C", soft: "#FED7AA", pillBg: "#24160B", border: "#4E2E16" },
  CSS: { accent: "#818CF8", soft: "#C7D2FE", pillBg: "#141838", border: "#2D346B" },
};

function getRepoTheme(lang, index) {
  if (lang && LANG_THEMES[lang]) return LANG_THEMES[lang];
  return CARD_THEMES[index % CARD_THEMES.length];
}

// ---------- Telemetry Dashboard SVG Generator (1000 x 584) ----------

function rankFromThreshold(val, tiers) {
  for (const [min, label] of tiers) {
    if (val >= min) return label;
  }
  return "B";
}

function buildTelemetryDashboardSvg({ user, repos, contrib, langs }) {
  const nonForks = repos.filter((r) => !r.fork);
  const totalStars = repos.reduce((sum, r) => sum + Number(r.stargazers_count || 0), 0);
  const totalForks = repos.reduce((sum, r) => sum + Number(r.forks_count || 0), 0);
  const sinceYear = new Date(user.created_at || "2021-06-30").getUTCFullYear();
  const yearsActive = Math.max(1, new Date().getUTCFullYear() - sinceYear);

  // ---- Language Spectrum Panel ----
  const topLangs = langs.top.length > 0 ? langs.top : [{ name: "TypeScript", pct: 100 }];
  const spectrumW = 384;
  let segX = 42;
  const spectrumSegments = [];
  const langRows = [];

  const totalTopPct = topLangs.reduce((s, l) => s + l.pct, 0) || 100;
  topLangs.forEach((l, i) => {
    const color = LANG_COLORS[l.name] || CARD_THEMES[i % CARD_THEMES.length].accent;
    const w =
      i === topLangs.length - 1
        ? Math.max(4, 42 + spectrumW - segX)
        : Math.max(6, Math.round((l.pct / totalTopPct) * spectrumW));
    spectrumSegments.push(
      `<rect x="${segX}" y="206" width="${w}" height="10" fill="${color}"/>`
    );
    segX += w;

    const ry = 242 + i * 28;
    const barMax = 186;
    const barW = Math.max(6, Math.round((Math.min(100, l.pct) / 100) * barMax));
    langRows.push(`
      <circle cx="48" cy="${ry}" r="4" fill="${color}"/>
      <text x="60" y="${ry + 4}" class="display" font-size="12" font-weight="600" fill="#E2E8F0">${escapeXml(l.name)}</text>
      <rect x="172" y="${ry - 3.5}" width="${barMax}" height="7" rx="3.5" fill="#101A2E"/>
      <rect x="172" y="${ry - 3.5}" width="${barW}" height="7" rx="3.5" fill="${color}" fill-opacity="0.9"/>
      <text x="426" y="${ry + 4}" text-anchor="end" class="mono" font-size="11" font-weight="700" fill="#94A3B8">${l.pct.toFixed(1)}%</text>
    `);
  });

  // ---- 31-Day Contribution Velocity Chart ----
  const days =
    contrib.last31.length > 0
      ? contrib.last31
      : Array.from({ length: 31 }, (_, i) => [`Day ${i + 1}`, 0]);
  const counts = days.map(([, c]) => c);
  const maxDay = Math.max(4, ...counts);
  const total31 = counts.reduce((a, b) => a + b, 0);
  const peakDay = Math.max(0, ...counts);

  const chartL = 508;
  const chartR = 954;
  const chartT = 212;
  const chartB = 374;
  const chartW = chartR - chartL;
  const chartH = chartB - chartT;

  const points = days.map(([date, c], i) => {
    const x = chartL + (days.length > 1 ? (i / (days.length - 1)) * chartW : 0);
    const y = chartB - (c / maxDay) * chartH;
    return { x, y, date, c };
  });

  // Smooth Catmull-Rom / quadratic-like SVG path
  let lineD = `M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const midX = ((prev.x + curr.x) / 2).toFixed(1);
    lineD += ` C ${midX},${prev.y.toFixed(1)} ${midX},${curr.y.toFixed(1)} ${curr.x.toFixed(1)},${curr.y.toFixed(1)}`;
  }
  const areaD = `${lineD} L ${chartR},${chartB} L ${chartL},${chartB} Z`;

  const dotNodes = points
    .filter((p) => p.c > 0)
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.c === peakDay ? 4 : 2.8}" fill="${
          p.c === peakDay ? "#00FFA3" : "#00F0FF"
        }" stroke="#05070E" stroke-width="1"/>`
    )
    .join("\n      ");

  const tickIndices = [0, 10, 20, days.length - 1].filter((idx) => idx < days.length);
  const xTicks = tickIndices
    .map((idx) => {
      const p = points[idx];
      const anchor = idx === 0 ? "start" : idx === days.length - 1 ? "end" : "middle";
      return `<text x="${p.x.toFixed(1)}" y="394" text-anchor="${anchor}" class="mono" font-size="9" fill="#64748B">${escapeXml(
        formatShortDay(p.date)
      )}</text>`;
    })
    .join("\n      ");

  // ---- Dynamic Achievement Medals ----
  const medals = [
    {
      title: "CONTRIBUTOR",
      value: `${formatNumber(contrib.totalAllTime)} total`,
      rank: rankFromThreshold(contrib.totalAllTime, [
        [2000, "S+"],
        [1000, "S"],
        [500, "A+"],
        [150, "A"],
      ]),
      accent: "#00F0FF",
      bg: "#071E30",
    },
    {
      title: "SHIPPER",
      value: `${user.public_repos} repos`,
      rank: rankFromThreshold(user.public_repos, [
        [30, "S"],
        [15, "A+"],
        [8, "A"],
      ]),
      accent: "#C084FC",
      bg: "#190F32",
    },
    {
      title: "STREAK",
      value: `${contrib.longestStreak}d best`,
      rank: rankFromThreshold(contrib.longestStreak, [
        [30, "S"],
        [14, "A+"],
        [7, "A"],
      ]),
      accent: "#00FFA3",
      bg: "#072220",
    },
    {
      title: "POLYGLOT",
      value: `${langs.totalLanguages} languages`,
      rank: rankFromThreshold(langs.totalLanguages, [
        [10, "S"],
        [6, "A+"],
        [4, "A"],
      ]),
      accent: "#60A5FA",
      bg: "#0C1B38",
    },
    {
      title: "VETERAN",
      value: `Since ${sinceYear}`,
      rank: rankFromThreshold(yearsActive, [
        [5, "S"],
        [3, "A+"],
        [1, "A"],
      ]),
      accent: "#F59E0B",
      bg: "#21190B",
    },
  ];

  const medalCards = medals
    .map((m, i) => {
      const mx = 42 + i * 186;
      return `
    <g transform="translate(${mx}, 468)">
      <rect x="0" y="0" width="174" height="74" rx="12" fill="#090F1E" stroke="${m.accent}" stroke-opacity="0.32" stroke-width="1"/>
      <!-- Hex Rank Badge -->
      <g transform="translate(32, 37)">
        <polygon points="0,-20 17,-10 17,10 0,20 -17,10 -17,-10" fill="${m.bg}" stroke="${m.accent}" stroke-width="1.3"/>
        <text x="0" y="5" text-anchor="middle" class="mono" font-size="13" font-weight="800" fill="${m.accent}">${m.rank}</text>
      </g>
      <text x="60" y="31" class="mono" font-size="9.5" font-weight="700" fill="${m.accent}" letter-spacing="1">${m.title}</text>
      <text x="60" y="50" class="display" font-size="13" font-weight="600" fill="#E2E8F0">${escapeXml(m.value)}</text>
    </g>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 568" width="1000" height="568" role="img" aria-label="GitHub Telemetry Dashboard: ${contrib.totalAllTime} total contributions, ${contrib.currentStreak} day current streak, ${contrib.longestStreak} day longest streak, ${user.public_repos} public repositories">
  <defs>
    <linearGradient id="td-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#05070E"/>
      <stop offset="100%" stop-color="#090E1C"/>
    </linearGradient>
    <linearGradient id="td-rim" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#C084FC" stop-opacity="0.45"/>
      <stop offset="50%" stop-color="#1E293B" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#00FFA3" stop-opacity="0.45"/>
    </linearGradient>
    <linearGradient id="td-area" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#00F0FF" stop-opacity="0.34"/>
      <stop offset="60%" stop-color="#A855F7" stop-opacity="0.12"/>
      <stop offset="100%" stop-color="#05070E" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="td-line" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00F0FF"/>
      <stop offset="55%" stop-color="#C084FC"/>
      <stop offset="100%" stop-color="#00FFA3"/>
    </linearGradient>
    <clipPath id="spec-clip">
      <rect x="42" y="206" width="${spectrumW}" height="10" rx="5"/>
    </clipPath>
    <filter id="td-glow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="2.5" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>
  <style>
    .display { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', Helvetica, Arial, sans-serif; }
    .mono { font-family: 'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Consolas, Menlo, monospace; }
    .spin-ring { animation: tdSpin 14s linear infinite; }
    .pulse-dot { animation: tdPulse 2.4s ease-in-out infinite; }
    @keyframes tdSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes tdPulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) {
      .spin-ring, .pulse-dot { animation: none !important; }
    }
  </style>

  <!-- Outer Spatial Container -->
  <rect x="1.5" y="1.5" width="997" height="565" rx="22" fill="url(#td-bg)" stroke="url(#td-rim)" stroke-width="1.3"/>

  <!-- ================= ROW 1: 4 LIVE KPI TELEMETRY CARDS ================= -->

  <!-- KPI 1: TOTAL CONTRIBUTIONS -->
  <g transform="translate(22, 22)">
    <rect x="0" y="0" width="228" height="112" rx="16" fill="#0A1121" stroke="#183252" stroke-width="1.1"/>
    <rect x="28" y="0" width="172" height="2" rx="1" fill="#00F0FF" fill-opacity="0.8"/>
    <text x="18" y="28" class="mono" font-size="9.5" font-weight="700" fill="#00F0FF" letter-spacing="1.2">CONTRIBUTIONS</text>
    <text x="18" y="68" class="display" font-size="32" font-weight="800" fill="#F8FAFC" letter-spacing="-1">${escapeXml(formatNumber(contrib.totalAllTime))}</text>
    <text x="18" y="92" class="mono" font-size="9.5" fill="#64748B">${escapeXml(formatNumber(contrib.lastYearTotal))} IN LAST 12M</text>
    <!-- Animated Telemetry Ring -->
    <g transform="translate(190, 58)">
      <circle cx="0" cy="0" r="20" fill="none" stroke="#132640" stroke-width="3"/>
      <g class="spin-ring">
        <circle cx="0" cy="0" r="20" fill="none" stroke="#00F0FF" stroke-width="3" stroke-dasharray="48 78" stroke-linecap="round"/>
      </g>
      <circle class="pulse-dot" cx="0" cy="0" r="4" fill="#00F0FF" filter="url(#td-glow)"/>
    </g>
  </g>

  <!-- KPI 2: STREAK VELOCITY -->
  <g transform="translate(264, 22)">
    <rect x="0" y="0" width="228" height="112" rx="16" fill="#0A1121" stroke="#14443E" stroke-width="1.1"/>
    <rect x="28" y="0" width="172" height="2" rx="1" fill="#00FFA3" fill-opacity="0.8"/>
    <text x="18" y="28" class="mono" font-size="9.5" font-weight="700" fill="#00FFA3" letter-spacing="1.2">ACTIVE STREAK</text>
    <text x="18" y="68" class="display" font-size="32" font-weight="800" fill="#F8FAFC" letter-spacing="-1">${contrib.currentStreak}<tspan font-size="16" font-weight="600" fill="#00FFA3">d</tspan></text>
    <text x="18" y="92" class="mono" font-size="9.5" fill="#64748B">BEST STREAK: <tspan fill="#6EE7B7">${contrib.longestStreak} DAYS</tspan></text>
    <!-- Glowing Flame/Signal Ring -->
    <g transform="translate(190, 58)">
      <circle cx="0" cy="0" r="20" fill="#082422" stroke="#00FFA3" stroke-width="2" stroke-opacity="0.7"/>
      <path d="M 0,-9 C 4,-3 7,1 7,5 A 7,7 0 1,1 -7,5 C -7,1 -4,-3 0,-9 Z" fill="#00FFA3" fill-opacity="0.9"/>
    </g>
  </g>

  <!-- KPI 3: PUBLIC REPOSITORIES -->
  <g transform="translate(506, 22)">
    <rect x="0" y="0" width="228" height="112" rx="16" fill="#0A1121" stroke="#342058" stroke-width="1.1"/>
    <rect x="28" y="0" width="172" height="2" rx="1" fill="#C084FC" fill-opacity="0.8"/>
    <text x="18" y="28" class="mono" font-size="9.5" font-weight="700" fill="#C084FC" letter-spacing="1.2">REPOSITORIES</text>
    <text x="18" y="68" class="display" font-size="32" font-weight="800" fill="#F8FAFC" letter-spacing="-1">${user.public_repos}</text>
    <text x="18" y="92" class="mono" font-size="9.5" fill="#64748B">${nonForks.length} ORIGINAL · SINCE ${sinceYear}</text>
    <g transform="translate(190, 58)">
      <circle cx="0" cy="0" r="20" fill="#180F30" stroke="#C084FC" stroke-width="1.6" stroke-opacity="0.65"/>
      <polygon points="0,-10 10,-4 0,2 -10,-4" fill="#C084FC" fill-opacity="0.75"/>
      <polyline points="-10,2 0,8 10,2" fill="none" stroke="#E9D5FF" stroke-width="1.4" stroke-linecap="round"/>
    </g>
  </g>

  <!-- KPI 4: NETWORK & STARS -->
  <g transform="translate(748, 22)">
    <rect x="0" y="0" width="230" height="112" rx="16" fill="#0A1121" stroke="#22355E" stroke-width="1.1"/>
    <rect x="28" y="0" width="174" height="2" rx="1" fill="#60A5FA" fill-opacity="0.8"/>
    <text x="18" y="28" class="mono" font-size="9.5" font-weight="700" fill="#60A5FA" letter-spacing="1.2">IMPACT &amp; REACH</text>
    <text x="18" y="68" class="display" font-size="32" font-weight="800" fill="#F8FAFC" letter-spacing="-1">${totalStars}<tspan font-size="16" font-weight="600" fill="#FDE68A"> ★</tspan></text>
    <text x="18" y="92" class="mono" font-size="9.5" fill="#64748B">${user.followers} FOLLOWERS · ${totalForks} FORKS</text>
    <g transform="translate(192, 58)">
      <circle cx="0" cy="0" r="20" fill="#0E1D38" stroke="#60A5FA" stroke-width="1.6" stroke-opacity="0.65"/>
      <polygon points="0,-10 2.8,-3.2 10,-2.6 4.4,2.2 6.2,9.2 0,5.5 -6.2,9.2 -4.4,2.2 -10,-2.6 -2.8,-3.2" fill="#FDE68A"/>
    </g>
  </g>

  <!-- ================= ROW 2: LANGUAGE SPECTRUM + 31-DAY ACTIVITY GRAPH ================= -->

  <!-- LEFT PANEL: LANGUAGE SPECTRUM (x=22, y=150, w=424, h=260) -->
  <rect x="22" y="150" width="424" height="260" rx="16" fill="#090F1E" stroke="#1B2945" stroke-width="1.1"/>
  <circle class="pulse-dot" cx="42" cy="176" r="3" fill="#C084FC"/>
  <text x="54" y="179.5" class="mono" font-size="10.5" font-weight="700" fill="#E2E8F0" letter-spacing="1.3">LANGUAGE SPECTRUM</text>
  <text x="426" y="179.5" text-anchor="end" class="mono" font-size="9.5" fill="#64748B">${langs.totalLanguages} DETECTED</text>

  <!-- Segmented Spectrum Bar -->
  <rect x="42" y="206" width="${spectrumW}" height="10" rx="5" fill="#101A2E"/>
  <g clip-path="url(#spec-clip)">
    ${spectrumSegments.join("\n    ")}
  </g>

  <!-- Top 6 Languages Breakdown -->
  ${langRows.join("")}

  <!-- RIGHT PANEL: 31-DAY CONTRIBUTION VELOCITY (x=462, y=150, w=516, h=260) -->
  <rect x="462" y="150" width="516" height="260" rx="16" fill="#090F1E" stroke="#1B2945" stroke-width="1.1"/>
  <circle class="pulse-dot" cx="482" cy="176" r="3" fill="#00F0FF"/>
  <text x="494" y="179.5" class="mono" font-size="10.5" font-weight="700" fill="#E2E8F0" letter-spacing="1.3">31-DAY CONTRIBUTION VELOCITY</text>
  <text x="956" y="179.5" text-anchor="end" class="mono" font-size="9.5" fill="#7DD3FC">${total31} TOTAL · PEAK ${peakDay}/DAY</text>

  <!-- Chart Horizontal Guide Grid -->
  <line x1="${chartL}" y1="${chartT}" x2="${chartR}" y2="${chartT}" stroke="#162238" stroke-width="1" stroke-dasharray="3 4"/>
  <line x1="${chartL}" y1="${((chartT + chartB) / 2).toFixed(1)}" x2="${chartR}" y2="${((chartT + chartB) / 2).toFixed(1)}" stroke="#162238" stroke-width="1" stroke-dasharray="3 4"/>
  <line x1="${chartL}" y1="${chartB}" x2="${chartR}" y2="${chartB}" stroke="#1F2E4A" stroke-width="1"/>

  <text x="${chartL - 8}" y="${chartT + 3}" text-anchor="end" class="mono" font-size="9" fill="#475569">${maxDay}</text>
  <text x="${chartL - 8}" y="${((chartT + chartB) / 2 + 3).toFixed(1)}" text-anchor="end" class="mono" font-size="9" fill="#475569">${Math.round(maxDay / 2)}</text>
  <text x="${chartL - 8}" y="${chartB + 3}" text-anchor="end" class="mono" font-size="9" fill="#475569">0</text>

  <!-- Area Fill + Glowing Velocity Curve -->
  <path d="${areaD}" fill="url(#td-area)"/>
  <path d="${lineD}" fill="none" stroke="url(#td-line)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" filter="url(#td-glow)"/>

  <!-- Active Day Data Nodes -->
  ${dotNodes}

  <!-- X-Axis Date Labels -->
  ${xTicks}

  <!-- ================= ROW 3: ACHIEVEMENTS & MILESTONES ================= -->
  <rect x="22" y="426" width="956" height="128" rx="16" fill="#070C17" stroke="#1B2945" stroke-width="1.1"/>
  <circle class="pulse-dot" cx="42" cy="449" r="3" fill="#00FFA3"/>
  <text x="54" y="452.5" class="mono" font-size="10.5" font-weight="700" fill="#E2E8F0" letter-spacing="1.4">ACHIEVEMENTS &amp; SYSTEM RANKS</text>
  <text x="956" y="452.5" text-anchor="end" class="mono" font-size="9.5" fill="#475569">VERIFIED VIA GITHUB API · ZERO EXTERNAL PROXY</text>

  ${medalCards}
</svg>
`;
}

// ---------- Repository Card Generator (490 x 176) ----------

function buildRepoCardSvg(repo, index) {
  const theme = getRepoTheme(repo.language, index);
  const idPrefix = `rc${index + 1}`;
  const repoName = repo.name.length > 30 ? repo.name.slice(0, 29) + "…" : repo.name;
  const rawDesc =
    decodeEntities(repo.description || "").replace(/\s+/g, " ").trim() ||
    "Public engineering repository on GitHub.";
  const descLines = wrapTitle(rawDesc, 66, 2);
  const langLabel = repo.language || "Multi-stack";
  const langWidth = Math.max(66, Math.round(langLabel.length * 6.5 + 26));
  const updatedLabel = formatDate(repo.pushed_at).toUpperCase() || "ACTIVE";
  const stars = Number(repo.stargazers_count || 0);
  const forks = Number(repo.forks_count || 0);

  const descMarkup =
    descLines.length === 1
      ? `<text x="20" y="96" class="display" font-size="13" fill="#94A3B8">${escapeXml(descLines[0])}</text>`
      : `<text x="20" y="91" class="display" font-size="13" fill="#94A3B8">${escapeXml(descLines[0])}</text>` +
        `<text x="20" y="110" class="display" font-size="13" fill="#94A3B8">${escapeXml(descLines[1])}</text>`;

  const statsX = forks > 0 ? 356 : 412;
  const forkMarkup =
    forks > 0
      ? `<rect x="414" y="20" width="56" height="22" rx="6" fill="#0A1324" stroke="#1E293B"/>
         <text x="442" y="34.5" text-anchor="middle" class="mono" font-size="9.5" font-weight="600" fill="#94A3B8">⑂ ${forks}</text>`
      : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 490 176" width="490" height="176" role="img" aria-label="${escapeXml(repo.name)}: ${escapeXml(rawDesc)}">
  <defs>
    <linearGradient id="${idPrefix}-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#060A13"/>
      <stop offset="100%" stop-color="#0B1222"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-top" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${theme.accent}" stop-opacity="0"/>
      <stop offset="50%" stop-color="${theme.accent}" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="${theme.accent}" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <style>
    .display { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', Helvetica, Arial, sans-serif; }
    .mono { font-family: 'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Consolas, Menlo, monospace; }
    .pulse { animation: rPulse 2.6s ease-in-out infinite; }
    @keyframes rPulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .pulse { animation: none !important; } }
  </style>

  <rect x="1.5" y="1.5" width="487" height="173" rx="16" fill="url(#${idPrefix}-bg)" stroke="${theme.border}" stroke-width="1.25"/>
  <rect x="75" y="1" width="340" height="2" rx="1" fill="url(#${idPrefix}-top)"/>

  <rect x="20" y="19" width="24" height="24" rx="7" fill="${theme.pillBg}" stroke="${theme.accent}" stroke-opacity="0.45"/>
  <circle cx="29" cy="27" r="2" fill="none" stroke="${theme.accent}" stroke-width="1.4"/>
  <circle cx="29" cy="35" r="2" fill="none" stroke="${theme.accent}" stroke-width="1.4"/>
  <circle cx="36" cy="30" r="2" fill="none" stroke="${theme.soft}" stroke-width="1.4"/>
  <line x1="29" y1="29" x2="29" y2="33" stroke="${theme.accent}" stroke-width="1.3"/>
  <path d="M 29 33.5 Q 36 33.5 36 32" fill="none" stroke="${theme.soft}" stroke-width="1.3"/>

  <text x="54" y="35.5" class="display" font-size="15.5" font-weight="700" fill="#F8FAFC">${escapeXml(repoName)}</text>

  <rect x="${statsX}" y="20" width="58" height="22" rx="6" fill="#0A1324" stroke="${theme.border}"/>
  <text x="${statsX + 29}" y="34.5" text-anchor="middle" class="mono" font-size="9.5" font-weight="700" fill="${stars > 0 ? "#FDE68A" : "#94A3B8"}">★ ${stars}</text>
  ${forkMarkup}

  <text x="20" y="64" class="mono" font-size="9.5" font-weight="600" fill="#475569" letter-spacing="1.1">REPO // 0${index + 1}  ·  <tspan fill="#64748B">PUBLIC MODULE</tspan></text>

  ${descMarkup}

  <line x1="20" y1="126" x2="470" y2="126" stroke="#162136" stroke-width="1"/>

  <rect x="20" y="138" width="${langWidth}" height="22" rx="6" fill="${theme.pillBg}" stroke="${theme.accent}" stroke-opacity="0.4"/>
  <circle class="pulse" cx="32" cy="149" r="3" fill="${theme.accent}"/>
  <text x="41" y="152.5" class="mono" font-size="9.5" font-weight="700" fill="${theme.soft}">${escapeXml(langLabel)}</text>

  <text x="${28 + langWidth + 10}" y="152.5" class="mono" font-size="9.5" fill="#64748B">SYNC · ${escapeXml(updatedLabel)}</text>

  <rect x="386" y="138" width="84" height="22" rx="6" fill="#0A1324" stroke="${theme.accent}" stroke-opacity="0.5"/>
  <text x="428" y="152.5" text-anchor="middle" class="mono" font-size="9.5" font-weight="700" fill="${theme.accent}">SOURCE ↗</text>
</svg>
`;
}

async function generateRepoCards(repos) {
  await mkdir(REPOS_DIR, { recursive: true });
  const cards = [];

  for (let i = 0; i < repos.length; i++) {
    const repo = repos[i];
    const svg = buildRepoCardSvg(repo, i);
    const fileName = `repo-${i + 1}.svg`;
    await writeFile(path.join(REPOS_DIR, fileName), svg, "utf8");
    cards.push({ repo, fileName });
  }

  return cards;
}

function buildRepoCardGrid(cards) {
  if (cards.length === 0) return "_No public repositories to show yet._";

  const rows = [];
  for (let i = 0; i < cards.length; i += 2) {
    const pair = cards.slice(i, i + 2);
    const line = pair
      .map(
        ({ repo, fileName }) =>
          `<a href="${repo.html_url}"><img src="./assets/generated/repos/${fileName}" width="49%" alt="${escapeXml(repo.name)}" /></a>`
      )
      .join("\n  ");
    rows.push(`  ${line}`);
  }

  return `<div align="center">\n${rows.join("\n  <br/>\n")}\n</div>`;
}

// ---------- Medium RSS + Thumbnail Card Generator (490 x 378) ----------

function extractTag(xml, tag) {
  const re = new RegExp(
    `<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`,
    "i"
  );
  const match = xml.match(re);
  return match ? match[1].trim() : "";
}

function extractThumbnail(block) {
  const content = extractTag(block, "content:encoded") || extractTag(block, "description");
  const imgs = [...content.matchAll(/<img[^>]+src="([^"]+)"/gi)]
    .map((m) => m[1])
    .filter((u) => u && !u.includes("medium.com/_/stat"));
  return imgs[0] || "";
}

function toCompactMediumUrl(rawUrl) {
  if (!rawUrl) return "";
  const idMatch = rawUrl.match(/\/([0-9]+\*[A-Za-z0-9_-]+\.[a-zA-Z0-9]+)(?:\?|$)/);
  if (idMatch) {
    return `https://miro.medium.com/v2/resize:fit:600/format:webp/${idMatch[1]}`;
  }
  return rawUrl;
}

async function fetchImageDataUri(rawUrl) {
  if (!rawUrl) return null;
  const candidates = [toCompactMediumUrl(rawUrl), rawUrl].filter(Boolean);
  for (const url of [...new Set(candidates)]) {
    try {
      const res = await fetch(url, { headers: baseHeaders });
      if (!res.ok) continue;
      const mime = (res.headers.get("content-type") || "image/webp").split(";")[0];
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0 && buf.length < 1_500_000) {
        return `data:${mime};base64,${buf.toString("base64")}`;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function parseMediumRss(xml) {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  return items
    .slice(0, POST_LIMIT)
    .map((m) => {
      const block = m[1];
      const title = decodeEntities(extractTag(block, "title")).replace(/\s+/g, " ").trim();
      const url = stripRssQuery(extractTag(block, "link"));
      const publishedAt = extractTag(block, "pubDate");
      const thumbnail = extractThumbnail(block);
      const tags = [
        ...block.matchAll(
          /<category>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/category>/gi
        ),
      ]
        .map((c) => decodeEntities(c[1]).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 3);

      return { title, url, publishedAt, thumbnail, tags };
    })
    .filter((p) => p.title && p.url);
}

async function fetchMediumPosts() {
  const endpoints = [
    `https://${MEDIUM_USER}.medium.com/feed`,
    `https://medium.com/feed/@${MEDIUM_USER}`,
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        headers: {
          ...baseHeaders,
          Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        },
      });
      if (!res.ok) {
        console.log(`Medium RSS (${endpoint}) responded ${res.status}.`);
        continue;
      }
      const xml = await res.text();
      const posts = parseMediumRss(xml);
      if (posts.length > 0) return posts;
    } catch (err) {
      console.log(`Could not reach ${endpoint} (${err.message}).`);
    }
  }

  console.log("Could not fetch Medium posts, leaving posts unchanged.");
  return null;
}

function buildMediumCardSvg(post, index, dataUri) {
  const theme = CARD_THEMES[index % CARD_THEMES.length];
  const dateLabel = formatDate(post.publishedAt).toUpperCase() || "MEDIUM";
  const lines = wrapTitle(post.title, 46, 2);
  const idPrefix = `mc${index + 1}`;

  let tagX = 20;
  const tagElements = [];
  for (const rawTag of post.tags.slice(0, 3)) {
    const label = rawTag.length > 18 ? rawTag.slice(0, 17) + "…" : rawTag;
    const width = Math.max(48, Math.round(label.length * 6.5 + 18));
    if (tagX + width > 376) break;
    tagElements.push(
      `<rect x="${tagX}" y="340" width="${width}" height="22" rx="6" fill="${theme.pillBg}" stroke="${theme.accent}" stroke-opacity="0.38"/>` +
        `<text x="${tagX + width / 2}" y="354.5" text-anchor="middle" class="mono" font-size="9.5" font-weight="600" fill="${theme.soft}">${escapeXml(label)}</text>`
    );
    tagX += width + 7;
  }

  const titleMarkup =
    lines.length === 1
      ? `<text x="20" y="304" class="display" font-size="16" font-weight="700" fill="#F8FAFC">${escapeXml(lines[0])}</text>`
      : `<text x="20" y="293" class="display" font-size="15.5" font-weight="700" fill="#F8FAFC">${escapeXml(lines[0])}</text>` +
        `<text x="20" y="314" class="display" font-size="15.5" font-weight="700" fill="#E2E8F0">${escapeXml(lines[1])}</text>`;

  const thumbMarkup = dataUri
    ? `<image href="${dataUri}" x="14" y="14" width="462" height="240" preserveAspectRatio="xMidYMid meet" clip-path="url(#${idPrefix}-thumb)"/>`
    : `<rect x="14" y="14" width="462" height="240" rx="12" fill="#0B1325"/>
       <circle cx="245" cy="134" r="48" fill="none" stroke="${theme.accent}" stroke-opacity="0.35" stroke-width="1.5" stroke-dasharray="6 6"/>
       <text x="245" y="138" text-anchor="middle" class="mono" font-size="12" font-weight="700" fill="${theme.soft}">MEDIUM DISPATCH</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 490 378" width="490" height="378" role="img" aria-label="${escapeXml(post.title)}">
  <defs>
    <linearGradient id="${idPrefix}-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#070B14"/>
      <stop offset="100%" stop-color="#0B1222"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-top" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${theme.accent}" stop-opacity="0"/>
      <stop offset="50%" stop-color="${theme.accent}" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="${theme.accent}" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="${idPrefix}-thumb">
      <rect x="14" y="14" width="462" height="240" rx="12"/>
    </clipPath>
  </defs>
  <style>
    .display { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', Helvetica, Arial, sans-serif; }
    .mono { font-family: 'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Consolas, Menlo, monospace; }
    .pulse { animation: cPulse 2.4s ease-in-out infinite; }
    @keyframes cPulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .pulse { animation: none !important; } }
  </style>

  <rect x="1.5" y="1.5" width="487" height="375" rx="18" fill="url(#${idPrefix}-bg)" stroke="${theme.border}" stroke-width="1.3"/>
  <rect x="75" y="1" width="340" height="2" rx="1" fill="url(#${idPrefix}-top)"/>

  <rect x="14" y="14" width="462" height="240" rx="12" fill="#050811"/>
  ${thumbMarkup}
  <rect x="14" y="14" width="462" height="240" rx="12" fill="none" stroke="${theme.accent}" stroke-opacity="0.3" stroke-width="1"/>

  <circle class="pulse" cx="24" cy="270" r="3" fill="${theme.accent}"/>
  <text x="34" y="273.5" class="mono" font-size="9.5" font-weight="700" fill="${theme.accent}" letter-spacing="1.3">DISPATCH // 0${index + 1}</text>
  <text x="470" y="273.5" text-anchor="end" class="mono" font-size="9.5" font-weight="600" fill="#94A3B8" letter-spacing="0.8">MEDIUM · <tspan fill="${theme.soft}">${escapeXml(dateLabel)}</tspan></text>

  ${titleMarkup}

  <line x1="20" y1="328" x2="470" y2="328" stroke="#162136" stroke-width="1"/>

  ${tagElements.join("\n  ")}

  <rect x="392" y="340" width="78" height="22" rx="6" fill="#0A1324" stroke="${theme.accent}" stroke-opacity="0.55"/>
  <text x="431" y="354.5" text-anchor="middle" class="mono" font-size="9.5" font-weight="700" fill="${theme.accent}">READ ↗</text>
</svg>
`;
}

async function generateMediumCards(posts) {
  await mkdir(MEDIUM_DIR, { recursive: true });
  const cards = [];

  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    const dataUri = await fetchImageDataUri(post.thumbnail);
    const svg = buildMediumCardSvg(post, i, dataUri);
    const fileName = `medium-${i + 1}.svg`;
    await writeFile(path.join(MEDIUM_DIR, fileName), svg, "utf8");
    cards.push({ post, fileName });
  }

  return cards;
}

function buildPostCardGrid(cards) {
  if (cards.length === 0) return "_New articles are on the way._";

  const rows = [];
  for (let i = 0; i < cards.length; i += 2) {
    const pair = cards.slice(i, i + 2);
    const line = pair
      .map(
        ({ post, fileName }) =>
          `<a href="${post.url}"><img src="./assets/generated/medium/${fileName}" width="49%" alt="${escapeXml(post.title)}" /></a>`
      )
      .join("\n  ");
    rows.push(`  ${line}`);
  }

  return `<div align="center">\n${rows.join("\n  <br/>\n")}\n</div>`;
}

// ---------- main ----------

async function main() {
  await mkdir(GENERATED_DIR, { recursive: true });
  const original = await readFile(README, "utf8");
  let next = original;

  // 1. Fetch GitHub user + all repos + contributions + languages in parallel
  const [user, allRepos] = await Promise.all([fetchUserProfile(), fetchAllRepos()]);
  const [contrib, langs] = await Promise.all([
    fetchContributionHistory(user.created_at),
    fetchLanguageStats(allRepos),
  ]);

  // 2. Generate unified Spatial OS Telemetry Dashboard SVG (zero broken Vercel proxies)
  const telemetrySvg = buildTelemetryDashboardSvg({
    user,
    repos: allRepos,
    contrib,
    langs,
  });
  await writeFile(path.join(GENERATED_DIR, "telemetry-dashboard.svg"), telemetrySvg, "utf8");

  // 3. Generate recent repo cards
  const recentRepos = allRepos
    .filter(
      (r) =>
        !r.fork &&
        !r.archived &&
        !r.private &&
        r.name.toLowerCase() !== OWNER.toLowerCase()
    )
    .slice(0, REPO_LIMIT);
  const repoCards = await generateRepoCards(recentRepos);
  next = replaceSection(next, "RECENT_REPOS", buildRepoCardGrid(repoCards), {
    required: true,
  });

  // 4. Generate Medium thumbnail cards
  const posts = await fetchMediumPosts();
  if (posts !== null) {
    const cards = await generateMediumCards(posts);
    next = replaceSection(next, "LATEST_POSTS", buildPostCardGrid(cards));
  }

  if (next !== original) {
    await writeFile(README, next);
  }
  console.log(
    `Updated telemetry (${contrib.totalAllTime} contribs, ${contrib.currentStreak}d streak, ${langs.totalLanguages} langs), ${repoCards.length} repo cards, and Medium cards.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
