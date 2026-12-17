// SPDX-License-Identifier: GPL-3.0-only
"use strict";
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, TFile } = require("obsidian");

// SPDX-License-Identifier: GPL-3.0-only
// ============================================================
// 核心逻辑与渲染（不依赖 obsidian 包，方便单元测试）
// 解析：把「# 今天」下的列表项解析为分钟级区间
// 统计：分类、时长、入睡、运动
// 渲染：时间轴、表格、查询结果（使用标准 DOM API）
// ============================================================

// 默认分类规则（顺序即判断优先级，与原 DataviewJS 版一致）
const DEFAULT_CATEGORY_RULES = [
  { name: "运动", prefixes: ["运动"], exact: [] },
  { name: "睡觉", prefixes: ["睡觉", "午休"], exact: [] },
  { name: "休息", prefixes: ["休息", "刷视频"], exact: [] },
  { name: "学习", prefixes: ["学习"], exact: [] },
  { name: "工作", prefixes: ["工作"], exact: [] },
];

const DEFAULT_COLORS = {
  学习: "#3b82f6",
  工作: "#505050",
  休息: "#22c55e",
  睡觉: "#8b6cef",
  运动: "#ef4444",
};

const DEFAULT_LEGEND_ORDER = ["学习", "工作", "休息", "睡觉", "运动"];

// 自定义分类缺省配色（按顺序循环）
const FALLBACK_COLORS = ["#3b82f6", "#22c55e", "#ef4444", "#a78bfa", "#f59e0b", "#14b8a6", "#ec4899", "#84cc16"];

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 把用户自定义格式编译为正则：四位年用 yyyymmdd 一类写法，两位年用 yymmdd 一类写法（二选一），
// 也可带分隔符。占位符顺序任意、大小写均可。例：yyyymmdd、yymmdd、yyyy-mm-dd。
function compileDateFormat(format) {
  const source = String(format || "YYYY-MM-DD").trim() || "YYYY-MM-DD";
  const upper = source.toUpperCase();
  const tokens = [];
  let pattern = "";
  let i = 0;
  while (i < source.length) {
    if (upper.startsWith("YYYY", i)) {
      pattern += "(\\d{4})";
      tokens.push("Y");
      i += 4;
    } else if (upper.startsWith("YY", i)) {
      pattern += "(\\d{2})";
      tokens.push("y");
      i += 2;
    } else if (upper.startsWith("MM", i)) {
      pattern += "(\\d{2})";
      tokens.push("M");
      i += 2;
    } else if (upper.startsWith("DD", i)) {
      pattern += "(\\d{2})";
      tokens.push("D");
      i += 2;
    } else {
      pattern += escapeRegExp(source[i]);
      i += 1;
    }
  }
  const re = new RegExp(`^${pattern}$`);
  return {
    re,
    toIso(match) {
      let year;
      let month;
      let day;
      for (let k = 0; k < tokens.length; k++) {
        const value = Number(match[k + 1]);
        if (tokens[k] === "Y") year = value;
        else if (tokens[k] === "y") year = 2000 + value;
        else if (tokens[k] === "M") month = value;
        else if (tokens[k] === "D") day = value;
      }
      if (!year || !month || !day) return null;
      return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
    },
  };
}

// "07:20" -> { hour: 7, minute: 20 }；无效时回退默认值（24 小时制）
function parseHHMM(text, defaultHour, defaultMinute) {
  const match = String(text || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: defaultHour ?? 0, minute: defaultMinute ?? 0 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { hour: defaultHour ?? 0, minute: defaultMinute ?? 0 };
  return { hour, minute };
}

// 由插件设置生成渲染配置
function buildConfig(settings) {
  const s = settings || {};
  const rules = Array.isArray(s.categoryRules) && s.categoryRules.length ? s.categoryRules : DEFAULT_CATEGORY_RULES;
  const colors = Object.assign({}, DEFAULT_COLORS, s.colors || {});
  const colorMap = Object.assign({}, colors);
  const ruleNames = new Set(rules.map((rule) => rule.name));
  let legendOrder = (Array.isArray(s.legendOrder) && s.legendOrder.length ? s.legendOrder : DEFAULT_LEGEND_ORDER).filter((name) =>
    ruleNames.has(name)
  );
  for (const rule of rules) {
    if (rule.name !== "其他" && !legendOrder.includes(rule.name)) legendOrder.push(rule.name);
  }
  legendOrder.forEach((name, index) => {
    if (!colorMap[name]) colorMap[name] = FALLBACK_COLORS[index % FALLBACK_COLORS.length];
  });
  const summaryNames = legendOrder.filter((name) => name !== "其他" && name !== "睡觉");
  const summaryCategories = Array.isArray(s.summaryCategories) ? s.summaryCategories.slice() : summaryNames;
  const start = parseHHMM(s.timelineStart, s.timelineStartHour ?? 6, s.timelineStartMinute ?? 0);
  const wake = parseHHMM(s.wakeupTime, s.wakeupHour ?? 8, s.wakeupMinute ?? 0);

  return {
    timelineStartHour: start.hour,
    timelineStartMin: start.hour * 60 + start.minute,
    timelineMinutes: 24 * 60,
    wakeupHour: wake.hour,
    wakeupMinute: wake.minute,
    summaryCategories,
    timelineHeight: s.timelineHeight ?? 42,
    heading: s.heading || "今天",
    dateFormat: s.dateFormat || "YYYY-MM-DD",
    colors: colorMap,
    legendOrder,
    categoryRules: rules,
  };
}

// ------------------------------ 基础工具 ------------------------------

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localISODate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function shiftIso(iso, days) {
  const parts = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function isoRange(startIso, endIso) {
  const out = [];
  for (let iso = startIso; iso <= endIso; iso = shiftIso(iso, 1)) out.push(iso);
  return out;
}

function section(content, heading) {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `# ${heading}`);
  if (start === -1) return "";
  const result = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#\s+/.test(lines[i])) break;
    result.push(lines[i]);
  }
  return result.join("\n");
}

// ------------------------------ 解析 ------------------------------

const TAG_RE = /#[^\s#]+/g;

function stripTags(text) {
  const tags = [];
  const cleaned = text.replace(/\s*#[^\s#]+\s*/g, (match) => {
    const found = match.match(TAG_RE);
    const tag = found ? found[0] : match.trim();
    tags.push(tag);
    return tag.split("/").pop();
  });
  return { cleaned, tags };
}

function parseTimeToken(raw) {
  const colon = raw.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (colon) return { hour: Number(colon[1]), minute: Number(colon[2]), token: colon[0] };
  const compact = raw.match(/\b([01]?\d|2[0-3])([0-5]\d)\b/);
  if (compact) return { hour: Number(compact[1]), minute: Number(compact[2]), token: compact[0] };
  return null;
}

function parseEntryLine(line) {
  const item = line.match(/^\s*-\s+(.*)$/);
  if (!item) return null;
  const body = item[1];

  const range = body.match(
    /^\s*([01]?\d|2[0-3])(?::([0-5]\d)|([0-5]\d))\s*-\s*([01]?\d|2[0-3])(?::([0-5]\d)|([0-5]\d))(?=\s|$)/
  );
  let startMin;
  let endMin = null;
  let text;
  if (range) {
    startMin = Number(range[1]) * 60 + Number(range[2] ?? range[3]);
    endMin = Number(range[4]) * 60 + Number(range[5] ?? range[6]);
    if (endMin <= startMin) endMin += 24 * 60;
    text = body.slice(range[0].length).trim();
  } else {
    const parsed = parseTimeToken(body);
    if (!parsed) return null;
    startMin = parsed.hour * 60 + parsed.minute;
    text = body.replace(parsed.token, "").trim();
  }

  const { cleaned, tags } = stripTags(text);
  return { startMin, endMin, text: cleaned, raw: body.trim(), tags };
}

function parseDayEntries(content, heading) {
  const candidates = [heading || "今天", "今天", "今朝"];
  let body = "";
  for (const candidate of candidates) {
    body = section(content, candidate);
    if (body) break;
  }
  return body
    .split(/\r?\n/)
    .map((line) => parseEntryLine(line))
    .filter(Boolean);
}

function normalizeEntries(entries) {
  let previous = null;
  const adjusted = entries.map((entry) => {
    let startMin = entry.startMin;
    let endMin = entry.endMin;
    if (previous !== null) {
      const curHour = Math.floor((startMin % 1440) / 60);
      const prevHour = Math.floor((previous % 1440) / 60);
      if (startMin < previous && curHour <= 4 && (prevHour >= 20 || prevHour <= 4)) {
        startMin += 1440;
        if (endMin !== null) endMin += 1440;
      }
    }
    previous = startMin;
    return { ...entry, startMin, endMin };
  });
  return adjusted.sort((a, b) => a.startMin - b.startMin);
}

// ------------------------------ 分类与格式 ------------------------------

function classify(text, rules) {
  const ruleList = rules || DEFAULT_CATEGORY_RULES;
  const primary = text.split("、")[0].trim();
  for (const rule of ruleList) {
    for (const exact of rule.exact || []) {
      if (primary === exact) return rule.name;
    }
    for (const prefix of rule.prefixes || []) {
      if (primary === prefix || primary.startsWith(`${prefix}-`)) return rule.name;
    }
  }
  return "其他";
}

function minutesBetween(start, end) {
  return Math.max(0, Math.round(end - start));
}

function formatMinutes(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} 分钟`;
  return `${h} 小时 ${pad2(m)} 分钟`;
}

function formatDurationCompact(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `共${m}分钟`;
  return `共${h}小时${m}分钟`;
}

function formatSeconds(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}小时${m}分钟${s}秒`;
  return `${m}分钟${s}秒`;
}

function fmtHM(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

function parseDurationSeconds(text) {
  const apostrophe = text.match(/(\d+)'(?:(\d+)'(\d+)|(\d+))/);
  if (apostrophe) {
    if (apostrophe[3] !== undefined) {
      return Number(apostrophe[1]) * 3600 + Number(apostrophe[2]) * 60 + Number(apostrophe[3]);
    }
    return Number(apostrophe[1]) * 60 + Number(apostrophe[4]);
  }

  const latin = text.match(
    /(?:(\d+(?:\.\d+)?)\s*h(?:our|ours)?)?\s*(?:(\d+(?:\.\d+)?)\s*(?:min|m)(?![a-z]))?\s*(?:(\d+(?:\.\d+)?)\s*s)?/i
  );
  if (latin && (latin[1] || latin[2] || latin[3])) {
    return Math.round(Number(latin[1] || 0) * 3600 + Number(latin[2] || 0) * 60 + Number(latin[3] || 0));
  }

  const chinese = text.match(
    /(?:(\d+(?:\.\d+)?)\s*小时)?\s*(?:(\d+(?:\.\d+)?)\s*分(?:钟)?)?\s*(?:(\d+(?:\.\d+)?)\s*秒)?/
  );
  if (chinese && (chinese[1] || chinese[2] || chinese[3])) {
    return Math.round(Number(chinese[1] || 0) * 3600 + Number(chinese[2] || 0) * 60 + Number(chinese[3] || 0));
  }

  return 0;
}

function parseExercise(text) {
  const parts = text.split("-");
  const activity = parts[1] || "运动";
  const km = text.match(/(\d+(?:\.\d+)?)\s*km/i);
  const seconds = parseDurationSeconds(text);
  if (!km && !seconds) return null;
  return { text, activity, km: km ? Number(km[1]) : 0, seconds };
}

// ------------------------------ 统计 ------------------------------

function wakeupMinutes(startMin, cfg) {
  const dayBase = Math.floor(startMin / 1440) * 1440;
  const startOfDay = cfg.timelineStartMin ?? cfg.timelineStartHour * 60;
  const targetDay = startMin % 1440 < startOfDay ? dayBase : dayBase + 1440;
  return targetDay + cfg.wakeupHour * 60 + cfg.wakeupMinute;
}

function resolveEntries(entries, ctx, cfg) {
  return entries.map((entry, index) => {
    let end = entry.endMin;
    if (end === null) {
      const nextImplicit = entries.slice(index + 1).find((next) => next.endMin === null);
      if (nextImplicit) end = nextImplicit.startMin;
      else if (classify(entry.text, cfg.categoryRules) === "睡觉") end = wakeupMinutes(entry.startMin, cfg);
      else end = ctx.isToday ? ctx.nowMin : ctx.dayEndMin;
    }
    return { ...entry, end };
  });
}

function emptyTotals(cfg) {
  const totals = {};
  const rules = (cfg && cfg.categoryRules) || DEFAULT_CATEGORY_RULES;
  for (const rule of rules) totals[rule.name] = 0;
  if (totals["睡觉"] === undefined) totals["睡觉"] = 0;
  return totals;
}

function buildDay(dateStr, entries, ctx, cfg) {
  const dayCtx = { ...ctx, isToday: dateStr === ctx.todayStr };
  const resolved = resolveEntries(entries, dayCtx, cfg);
  const totals = emptyTotals(cfg);
  const exercise = [];
  let sleep = null;

  for (const entry of resolved) {
    const primary = entry.text.split("、")[0].trim();
    const category = classify(entry.text, cfg.categoryRules);
    if (totals[category] !== undefined) totals[category] += minutesBetween(entry.startMin, entry.end);
    if (category === "运动") {
      const parsed = parseExercise(primary);
      exercise.push(parsed ?? { text: primary, km: 0, seconds: 0 });
    }
    if (/^睡觉(-|$)/.test(primary)) sleep = entry.startMin;
  }

  return { date: dateStr, entries: resolved, totals, exercise, sleep, missing: false };
}

function missingDay(dateStr) {
  return { date: dateStr, entries: [], totals: emptyTotals(), exercise: [], sleep: null, missing: true };
}

// 用户在「分类颜色」里开关选中的概览分类（按图例顺序输出）
function enabledSummaryCategories(cfg) {
  const available = cfg.legendOrder.filter((name) => name !== "其他");
  const enabled = Array.isArray(cfg.summaryCategories) ? cfg.summaryCategories : available.filter((name) => name !== "睡觉");
  return available.filter((name) => enabled.includes(name));
}

function totalsText(day, cfg) {
  return enabledSummaryCategories(cfg)
    .map((name) => `${name} ${formatMinutes(day.totals[name] || 0)}`)
    .join(" ｜ ");
}

function averageSleepTime(days, cfg) {
  const timelineStartMin = cfg.timelineStartMin ?? cfg.timelineStartHour * 60;
  const sleeps = days
    .filter((day) => day.sleep !== null && day.sleep !== undefined)
    .map((day) => ({ day, offset: day.sleep - timelineStartMin }));
  if (!sleeps.length) return null;

  const avg = Math.round(sleeps.reduce((sum, item) => sum + item.offset, 0) / sleeps.length);
  const earliest = sleeps.reduce((best, item) => (item.offset < best.offset ? item : best), sleeps[0]);
  const latest = sleeps.reduce((best, item) => (item.offset > best.offset ? item : best), sleeps[0]);
  return { average: fmtHM(timelineStartMin + avg), earliest, latest };
}

// ------------------------------ 文件索引 ------------------------------

// files: [{ path, basename }]；返回 Map<ISO日期, file>
function indexByDate(files, opts) {
  const options = opts || {};
  const folder = String(options.folder || "").replace(/^\/+|\/+$/g, "");
  const includeSubfolders = options.includeSubfolders !== false;
  const fmt = compileDateFormat(options.dateFormat);

  const map = new Map();
  for (const file of files) {
    const filePath = file.path || "";
    const slash = filePath.lastIndexOf("/");
    const dir = slash === -1 ? "" : filePath.slice(0, slash);
    if (folder) {
      if (includeSubfolders) {
        if (!(filePath === folder || filePath.startsWith(`${folder}/`))) continue;
      } else if (dir !== folder) {
        continue;
      }
    }
    const base = file.basename || filePath.split("/").pop().replace(/\.md$/, "");
    const match = base.match(fmt.re);
    if (!match) continue;
    const iso = fmt.toIso(match);
    if (!map.has(iso)) map.set(iso, file);
  }
  return map;
}

// ------------------------------ 搜索：匹配 / 统计 / 着色 ------------------------------

function matchDetail(entry, query) {
  const q = query.trim();
  if (!q) return null;
  if (q.startsWith("#")) {
    const tag = entry.tags.find((item) => item.startsWith(q));
    return tag ? { type: "tag", tag } : null;
  }
  const subQueries = q.split("-").map((s) => s.trim()).filter(Boolean);
  if (!subQueries.length) return null;
  const fields = entry.text.split("-").map((s) => s.trim()).filter(Boolean);
  const tailParts = entry.tags.map((tag) => tag.split("/").pop());
  let hit = -1;
  let allHit = true;
  for (const sub of subQueries) {
    let ok = false;
    if (entry.text.startsWith(sub)) {
      hit = Math.max(hit, 0);
      ok = true;
    }
    const fieldIndex = fields.findIndex((field) => field.includes(sub));
    if (fieldIndex !== -1) {
      hit = Math.max(hit, fieldIndex);
      ok = true;
    }
    if (tailParts.some((part) => part.startsWith(sub))) ok = true;
    if (!ok) allHit = false;
  }
  if (!allHit) return null;
  if (hit >= 0) return { type: "field", index: hit };
  const tag = entry.tags.find((item) => subQueries.some((sub) => item.split("/").pop().startsWith(sub)));
  return tag ? { type: "tag", tag } : null;
}

function matchEntry(entry, query) {
  return matchDetail(entry, query) !== null;
}

function eventKeyOf(text, match) {
  if (match.type === "tag") return match.tag.split("/").pop() || match.tag;
  const fields = text.split("-").map((s) => s.trim()).filter(Boolean);
  return fields[match.index + 1] || fields[match.index] || text;
}

function computeStats(parsedDays, query) {
  const stats = { totalMinutes: 0, count: 0, dayCount: 0, days: [], months: [] };
  for (const day of parsedDays) {
    const details = [];
    let dayTotal = 0;
    for (let i = 0; i < day.entries.length; i++) {
      const entry = day.entries[i];
      const match = matchDetail(entry, query);
      if (!match) continue;
      const next = day.entries[i + 1];
      const minutes = next ? next.startMin - entry.startMin : null;
      stats.count++;
      if (minutes !== null) {
        dayTotal += minutes;
        stats.totalMinutes += minutes;
      }
      details.push({
        time: entry.startMin,
        end: minutes === null ? null : entry.startMin + minutes,
        minutes,
        text: entry.text,
        tags: entry.tags,
        raw: entry.raw,
        event: eventKeyOf(entry.text, match),
      });
    }
    if (details.length) {
      stats.dayCount++;
      stats.days.push({ date: day.date, dayTotal, details });
    }
  }
  stats.days.sort((a, b) => (a.date < b.date ? 1 : -1));

  const byMonth = new Map();
  for (const day of stats.days) {
    const month = day.date.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(day);
  }
  stats.months = [...byMonth.entries()]
    .map(([month, days]) => ({
      month,
      label: `${month.slice(0, 4)}年${month.slice(5, 7)}月`,
      total: days.reduce((sum, d) => sum + d.dayTotal, 0),
      count: days.reduce((sum, d) => sum + d.details.length, 0),
      dayCount: days.length,
      days,
    }))
    .sort((a, b) => (a.month < b.month ? 1 : -1));
  return stats;
}

const EVENT_COLORS = [
  "rgba(96, 165, 250, 0.16)",
  "rgba(74, 222, 128, 0.16)",
  "rgba(251, 146, 60, 0.18)",
  "rgba(248, 113, 113, 0.16)",
  "rgba(167, 139, 250, 0.18)",
  "rgba(45, 212, 191, 0.16)",
  "rgba(244, 114, 182, 0.16)",
  "rgba(148, 163, 184, 0.18)",
  "rgba(250, 204, 21, 0.16)",
  "rgba(52, 211, 153, 0.16)",
  "rgba(129, 140, 248, 0.18)",
  "rgba(251, 191, 36, 0.18)",
];

function buildEventColors(stats) {
  const order = new Map();
  for (const month of stats.months) {
    for (const day of month.days) {
      for (const detail of day.details) {
        if (!order.has(detail.event)) order.set(detail.event, order.size);
      }
    }
  }
  return (key) => {
    const index = order.get(key) ?? 0;
    const n = EVENT_COLORS.length;
    return EVENT_COLORS[(((n - 1 - (index % n)) % n) + n) % n];
  };
}

// ------------------------------ 运行上下文 ------------------------------

function createContext(cfg, now) {
  const date = now || new Date();
  const timelineStartMin = cfg.timelineStartMin ?? cfg.timelineStartHour * 60;
  return {
    todayStr: localISODate(date),
    nowMin: date.getHours() * 60 + date.getMinutes(),
    timelineStartHour: cfg.timelineStartHour,
    timelineMinutes: cfg.timelineMinutes,
    timelineStartMin,
    dayEndMin: timelineStartMin + cfg.timelineMinutes,
    wakeupHour: cfg.wakeupHour,
    wakeupMinute: cfg.wakeupMinute,
  };
}

// ------------------------------ DOM 渲染 ------------------------------

const HIGHLIGHT_COLOR = "#f59e0b";
const DAY_TIMELINE_REVIEW_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function appendDateTokens(element, text) {
  const pattern = /\d{4}-\d{2}-\d{2}/g;
  let lastIndex = 0;
  for (const match of String(text).matchAll(pattern)) {
    if (match.index > lastIndex) element.appendChild(document.createTextNode(String(text).slice(lastIndex, match.index)));
    const token = document.createElement("span");
    token.className = "day-timeline-review-date-token";
    token.textContent = match[0];
    element.appendChild(token);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < String(text).length) element.appendChild(document.createTextNode(String(text).slice(lastIndex)));
}

function appendNoteTokens(element, text) {
  const combined = /\d{4}-\d{2}-\d{2}|(\d+(?:\.\d+)?)\s*(?:km|小时|分钟|秒)|(\d+):(\d+)\b/g;
  let lastIndex = 0;
  for (const match of String(text).matchAll(combined)) {
    if (match.index > lastIndex) element.appendChild(document.createTextNode(String(text).slice(lastIndex, match.index)));
    const token = document.createElement("span");
    if (match[0].match(/^\d{4}-\d{2}-\d{2}$/)) {
      token.className = "day-timeline-review-date-token";
    } else {
      token.style.color = HIGHLIGHT_COLOR;
      token.style.fontWeight = "600";
    }
    token.textContent = match[0];
    element.appendChild(token);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < String(text).length) element.appendChild(document.createTextNode(String(text).slice(lastIndex)));
}

function appendNote(container, text) {
  const note = document.createElement("p");
  note.className = "day-timeline-review-note";
  appendNoteTokens(note, text);
  container.appendChild(note);
}

function appendHeading(container, level, text) {
  const heading = document.createElement(`h${level}`);
  heading.textContent = text;
  container.appendChild(heading);
}

function appendTable(container, headers, rows, tableType = "default") {
  const table = document.createElement("table");
  table.className = `dataview table-view-table day-timeline-review-table day-timeline-review-${tableType}-table`;

  const colgroup = document.createElement("colgroup");
  headers.forEach((_, index) => {
    const col = document.createElement("col");
    if (tableType === "average") col.style.width = `${100 / headers.length}%`;
    else if (tableType === "detail") col.style.width = ["30%", "40%", "30%"][index] ?? "30%";
    colgroup.appendChild(col);
  });
  table.appendChild(colgroup);

  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  headers.forEach((header) => {
    const th = document.createElement("th");
    th.textContent = header;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  rows.forEach((row) => {
    const tr = document.createElement("tr");
    row.forEach((cell) => {
      const td = document.createElement("td");
      appendDateTokens(td, cell);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  container.appendChild(table);
}

function appendLegend(container, cfg) {
  const legend = document.createElement("div");
  legend.className = "day-timeline-review-legend";
  cfg.legendOrder.forEach((label) => {
    const item = document.createElement("span");
    const swatch = document.createElement("i");
    swatch.className = "day-timeline-review-swatch";
    swatch.style.background = cfg.colors[label] || "transparent";
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(label));
    legend.appendChild(item);
  });
  container.appendChild(legend);
}

function appendTimeline(container, day, cfg) {
  const startMin = cfg.timelineStartMin ?? cfg.timelineStartHour * 60;
  const total = cfg.timelineMinutes;

  const markers = [
    { label: "12:00", min: 12 * 60, className: "major" },
    { label: "19:00", min: 19 * 60, className: "major" },
  ];
  if (day.entries.length) markers.push({ label: fmtHM(day.entries[0].startMin), min: day.entries[0].startMin, className: "event" });
  if (day.sleep !== null && day.sleep !== undefined) markers.push({ label: fmtHM(day.sleep), min: day.sleep, className: "sleep" });

  const row = document.createElement("div");
  row.className = "day-timeline-review-row";

  const date = document.createElement("a");
  date.className = "day-timeline-review-date";
  date.textContent = day.date;
  if (day.filePath) {
    date.href = "#";
    date.style.cursor = "pointer";
    date.addEventListener("click", (e) => {
      e.preventDefault();
      if (typeof cfg.onOpenDate === "function") cfg.onOpenDate(day.filePath);
    });
  }
  row.appendChild(date);

  const main = document.createElement("div");
  row.appendChild(main);

  const timeline = document.createElement("div");
  timeline.className = "timeline";
  timeline.style.height = `${cfg.timelineHeight}px`;
  main.appendChild(timeline);

  const clip = document.createElement("div");
  clip.className = "timeline-clip";
  timeline.appendChild(clip);

  if (day.missing) {
    const missing = document.createElement("div");
    missing.className = "day-timeline-review-missing";
    missing.textContent = "缺少日记";
    clip.appendChild(missing);
  }

  if (day.entries.length) {
    const firstOffset = clamp(day.entries[0].startMin - startMin, 0, total);
    if (firstOffset > 0) {
      const sleepSegment = document.createElement("span");
      sleepSegment.className = "timeline-segment";
      sleepSegment.title = "睡觉";
      sleepSegment.style.left = "0%";
      sleepSegment.style.width = `${(firstOffset / total) * 100}%`;
      sleepSegment.style.background = cfg.colors["睡觉"];
      clip.appendChild(sleepSegment);
    }
  }

  const timelineEntries = day.entries.filter((entry) => entry.end > entry.startMin);

  const boundarySet = new Set();
  for (const entry of timelineEntries) {
    boundarySet.add(entry.startMin);
    boundarySet.add(entry.end);
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  for (let i = 0; i < boundaries.length - 1; i++) {
    const sliceStart = boundaries[i];
    const sliceEnd = boundaries[i + 1];
    const active = timelineEntries
      .filter((entry) => entry.startMin <= sliceStart && entry.end >= sliceEnd)
      .sort((a, b) => a.startMin - b.startMin);

    active.forEach((entry, lane) => {
      const color = cfg.colors[classify(entry.text, cfg.categoryRules)] ?? null;
      const isUnclassified = !color;
      const title = `${entry.raw}\n${fmtHM(entry.startMin)}-${fmtHM(entry.end)} ${formatDurationCompact(minutesBetween(entry.startMin, entry.end))}`;
      const segment = document.createElement("span");
      segment.className = `timeline-segment${isUnclassified ? " timeline-segment-unclassified" : ""}`;
      segment.title = title;
      segment.style.left = `${(clamp(sliceStart - startMin, 0, total) / total) * 100}%`;
      segment.style.width = `${((sliceEnd - sliceStart) / total) * 100}%`;
      segment.style.top = `${(lane / active.length) * 100}%`;
      segment.style.bottom = `${((active.length - lane - 1) / active.length) * 100}%`;
      segment.style.background = color ?? "transparent";
      if (isUnclassified) {
        segment.style.borderLeft = sliceStart === entry.startMin ? "1px dashed var(--text-muted)" : "none";
        segment.style.borderRight = sliceEnd === entry.end ? "1px dashed var(--text-muted)" : "none";
      }
      clip.appendChild(segment);
    });
  }

  markers.forEach((marker) => {
    const offset = marker.min - startMin;
    if (offset < 0 || offset > total) return;
    const markerEl = document.createElement("span");
    markerEl.className = `timeline-marker ${marker.className}`;
    markerEl.style.left = `${(offset / total) * 100}%`;
    const label = document.createElement("span");
    label.textContent = marker.label;
    markerEl.appendChild(label);
    timeline.appendChild(markerEl);
  });

  const summary = document.createElement("div");
  summary.className = "day-timeline-review-summary";
  summary.textContent = totalsText(day, cfg);
  main.appendChild(summary);

  container.appendChild(row);
}

function appendTimelineDetails(container, title, days, cfg, open = true) {
  const details = document.createElement("details");
  details.className = "day-timeline-review-timeline-details";
  details.open = open;

  const summary = document.createElement("summary");
  summary.textContent = title;
  details.appendChild(summary);

  appendLegend(details, cfg);

  const fragment = document.createDocumentFragment();
  for (const day of days) appendTimeline(fragment, day, cfg);
  details.appendChild(fragment);
  container.appendChild(details);
}

function appendRangeStats(container, days, cfg) {
  const recordedDays = days.filter((day) => !day.missing);
  const average = (category) =>
    recordedDays.length
      ? Math.round(recordedDays.reduce((sum, day) => sum + (day.totals[category] || 0), 0) / recordedDays.length)
      : 0;

  const categories = enabledSummaryCategories(cfg);
  const headers = categories.map((name) => `平均${name}`);
  const row = categories.map((name) => formatMinutes(average(name)));
  if (categories.includes("运动")) {
    headers.push("运动次数");
    row.push(String(days.reduce((sum, day) => sum + day.exercise.length, 0)));
  }

  appendHeading(container, 2, "平均时长");
  appendTable(container, headers, [row], "average");
}

function appendSleepStats(container, days, cfg) {
  appendHeading(container, 2, "入睡时间");
  const stats = averageSleepTime(days, cfg);
  appendNote(
    container,
    stats
      ? `平均入睡 ${stats.average}；最早 ${stats.earliest.day.date} ${fmtHM(stats.earliest.day.sleep)}；最晚 ${stats.latest.day.date} ${fmtHM(stats.latest.day.sleep)}。`
      : "没有可统计的入睡记录。"
  );
  appendTable(
    container,
    ["日期", "入睡时间", "标记"],
    days.map((day) => {
      let mark = "";
      if (stats && day.sleep !== null && day.sleep !== undefined) {
        if (day.date === stats.earliest.day.date) mark = "早";
        if (day.date === stats.latest.day.date) mark = mark ? `${mark} / 晚` : "晚";
      }
      return [day.date, day.sleep !== null && day.sleep !== undefined ? fmtHM(day.sleep) : "未记录", mark];
    }),
    "detail"
  );
}

function appendExerciseStats(container, days) {
  appendHeading(container, 2, "运动");
  const exercises = days.flatMap((day) => day.exercise);
  const byActivity = new Map();
  for (const item of exercises) {
    const current = byActivity.get(item.activity) ?? { km: 0, seconds: 0 };
    current.km += item.km;
    current.seconds += item.seconds;
    byActivity.set(item.activity, current);
  }

  const notes = [];
  const run = byActivity.get("跑步") ?? { km: 0, seconds: 0 };
  notes.push(`跑步距离共${run.km.toFixed(2).replace(/\.?0+$/, "")}km`);
  notes.push(`跑步用时共${formatSeconds(run.seconds)}`);
  for (const [activity, stats] of byActivity.entries()) {
    if (activity === "跑步") continue;
    notes.push(`${activity}用时共${formatSeconds(stats.seconds)}`);
  }
  notes.push(`总运动时长${formatSeconds(exercises.reduce((sum, item) => sum + item.seconds, 0))}`);
  appendNote(container, `${notes.join("；")}。`);

  appendTable(
    container,
    ["日期", "运动数据", ""],
    days
      .filter((day) => day.exercise.length)
      .map((day) => [day.date, day.exercise.map((item) => item.text).join("；"), ""]),
    "detail"
  );
}

function appendRangeControls(container, cfg, startIso, endIso, mode, onUpdate) {
  const wrapper = document.createElement("div");
  wrapper.className = "day-timeline-review-range";

  const startInput = document.createElement("input");
  startInput.type = "date";
  startInput.value = startIso;
  startInput.className = "day-timeline-review-date-input";

  const sep = document.createTextNode(" 至 ");

  const endInput = document.createElement("input");
  endInput.type = "date";
  endInput.value = endIso;
  endInput.className = "day-timeline-review-date-input";

  const update = document.createElement("button");
  update.className = "day-timeline-review-button";
  update.textContent = "更新";
  update.addEventListener("click", () => {
    if (!DAY_TIMELINE_REVIEW_DATE_RE.test(startInput.value) || !DAY_TIMELINE_REVIEW_DATE_RE.test(endInput.value)) return;
    onUpdate(startInput.value, endInput.value);
  });

  const reset = document.createElement("button");
  reset.className = "day-timeline-review-button";
  reset.textContent = "重置";
  reset.addEventListener("click", () => onUpdate(cfg.defaultStartIso, cfg.defaultEndIso));

  wrapper.appendChild(startInput);
  wrapper.appendChild(sep);
  wrapper.appendChild(endInput);
  wrapper.appendChild(document.createTextNode(" "));
  wrapper.appendChild(update);
  wrapper.appendChild(document.createTextNode(" "));
  wrapper.appendChild(reset);

  if (mode === "week") {
    const previous = document.createElement("button");
    previous.className = "day-timeline-review-button";
    previous.textContent = "上一周";
    previous.addEventListener("click", () => onUpdate(shiftIso(startIso, -7), shiftIso(endIso, -7)));

    const next = document.createElement("button");
    next.className = "day-timeline-review-button";
    next.textContent = "下一周";
    next.addEventListener("click", () => onUpdate(shiftIso(startIso, 7), shiftIso(endIso, 7)));

    wrapper.appendChild(document.createTextNode(" "));
    wrapper.appendChild(previous);
    wrapper.appendChild(document.createTextNode(" "));
    wrapper.appendChild(next);
  }

  container.appendChild(wrapper);
}


// SPDX-License-Identifier: GPL-3.0-only
// 插件设置：默认值 + 设置页（使用 Obsidian 官方 PluginSettingTab / Setting API）
// 参考：https://docs.obsidian.md/plugins/ui/settings
//       https://github.com/obsidianmd/obsidian-sample-plugin

const DEFAULT_SETTINGS = {
  // 数据源
  dailyFolder: "",
  includeSubfolders: true,
  dateFormat: "YYYY-MM-DD",
  heading: "今天",
  // 时间轴
  timelineStart: "06:00",
  wakeupTime: "08:00",
  defaultDays: 7,
  weekStart: "monday",
  timelineHeight: 42,
  // 显示
  summaryCategories: ["学习", "工作", "休息", "运动"],
  // 外观
  colors: Object.assign({}, DEFAULT_COLORS),
  legendOrder: DEFAULT_LEGEND_ORDER.slice(),
  categoryRules: DEFAULT_CATEGORY_RULES.map((rule) => ({
    name: rule.name,
    prefixes: rule.prefixes.slice(),
    exact: rule.exact.slice(),
  })),
};

// “学习, 阅读、读书” -> ["学习","阅读","读书"]
function parseRuleList(text) {
  return String(text || "")
    .split(/[,，、\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function cloneDefaultRules() {
  return DEFAULT_CATEGORY_RULES.map((rule) => ({
    name: rule.name,
    prefixes: rule.prefixes.slice(),
    exact: rule.exact.slice(),
  }));
}

class DayTimelineReviewSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "日记时间轴回顾 设置" });

    this.renderDataSource(containerEl);
    this.renderTimeline(containerEl);
    this.renderColors(containerEl);
    this.renderCategoryRules(containerEl);
  }

  renderDataSource(containerEl) {
    containerEl.createEl("h3", { text: "数据源" });

    new Setting(containerEl)
      .setName("日记文件夹")
      .setDesc("只读取该文件夹（含子文件夹）下的日记；留空表示整个库。")
      .addText((text) =>
        text
          .setPlaceholder("留空 = 整个库")
          .setValue(this.plugin.settings.dailyFolder)
          .onChange(async (value) => {
            this.plugin.settings.dailyFolder = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("包含子文件夹")
      .setDesc("关闭后只读取“日记文件夹”第一层的日记。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.includeSubfolders).onChange(async (value) => {
          this.plugin.settings.includeSubfolders = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("日期文件名格式")
      .setDesc("填写文件名的日期部分：四位年用 yyyymmdd（如 20250303），两位年用 yymmdd（如 250303），二选一；也可带分隔符如 yyyy-mm-dd。")
      .addText((text) =>
        text
          .setPlaceholder("yyyymmdd")
          .setValue(this.plugin.settings.dateFormat)
          .onChange(async (value) => {
            this.plugin.settings.dateFormat = value.trim() || "YYYY-MM-DD";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("时间条目标题")
      .setDesc("日记中存放时间条目的标题（不含 #），默认“今天”。")
      .addText((text) =>
        text
          .setPlaceholder("今天")
          .setValue(this.plugin.settings.heading)
          .onChange(async (value) => {
            this.plugin.settings.heading = value.trim() || "今天";
            await this.plugin.saveSettings();
          })
      );
  }

  renderTimeline(containerEl) {
    containerEl.createEl("h3", { text: "时间轴与统计" });

    new Setting(containerEl)
      .setName("时间轴起始时间")
      .setDesc("24 小时制，格式 HH:mm，例如 06:00。时间轴从该时刻到次日同一时刻。")
      .addText((text) =>
        text
          .setPlaceholder("06:00")
          .setValue(this.plugin.settings.timelineStart)
          .onChange(async (value) => {
            this.plugin.settings.timelineStart = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("起床时间")
      .setDesc("24 小时制，格式 HH:mm，例如 08:00。睡觉事件的默认结束时间。")
      .addText((text) =>
        text
          .setPlaceholder("08:00")
          .setValue(this.plugin.settings.wakeupTime)
          .onChange(async (value) => {
            this.plugin.settings.wakeupTime = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("默认天数")
      .setDesc("“最近 N 天”视图的默认天数。")
      .addSlider((slider) =>
        slider
          .setLimits(1, 31, 1)
          .setValue(this.plugin.settings.defaultDays)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.defaultDays = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("每周起始日")
      .setDesc("选择每周从哪一天开始（周一~周日），用于“上一周”视图。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("monday", "周一")
          .addOption("tuesday", "周二")
          .addOption("wednesday", "周三")
          .addOption("thursday", "周四")
          .addOption("friday", "周五")
          .addOption("saturday", "周六")
          .addOption("sunday", "周日")
          .setValue(this.plugin.settings.weekStart)
          .onChange(async (value) => {
            this.plugin.settings.weekStart = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("时间轴高度")
      .setDesc("每条时间轴的像素高度。")
      .addSlider((slider) =>
        slider
          .setLimits(28, 80, 2)
          .setValue(this.plugin.settings.timelineHeight)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.timelineHeight = value;
            await this.plugin.saveSettings();
          })
      );
  }

  colorNames() {
    const names = [];
    for (const name of this.plugin.settings.legendOrder) if (!names.includes(name)) names.push(name);
    for (const rule of this.plugin.settings.categoryRules) {
      if (rule.name && rule.name !== "其他" && !names.includes(rule.name)) names.push(rule.name);
    }
    return names;
  }

  renderColors(containerEl) {
    containerEl.createEl("h3", { text: "任务分类" });
    const desc = containerEl.createEl("p", {
      text: "右侧开关控制该分类是否出现在每日概览与「平均时长」表中；左侧颜色用于时间轴与图例。可在最下方「＋ 添加分类」新增任务分类。",
    });
    desc.addClass("setting-item-description");
    for (const name of this.colorNames()) {
      new Setting(containerEl)
        .setName(name)
        .addToggle((toggle) =>
          toggle
            .setValue(this.isSummaryEnabled(name))
            .setTooltip("在每日概览中显示该分类")
            .onChange(async (value) => {
              await this.setSummaryEnabled(name, value);
            })
        )
        .addColorPicker((picker) =>
          picker.setValue(this.plugin.settings.colors[name] || this.fallbackColor(name)).onChange(async (value) => {
            this.plugin.settings.colors[name] = value;
            await this.plugin.saveSettings();
          })
        );
    }

    new Setting(containerEl).addButton((button) =>
      button
        .setButtonText("＋ 添加分类")
        .setCta()
        .onClick(async () => {
          const names = new Set(this.plugin.settings.categoryRules.map((rule) => rule.name));
          let name = "新分类";
          let index = 2;
          while (names.has(name)) {
            name = `新分类${index}`;
            index += 1;
          }
          this.plugin.settings.categoryRules.push({ name, prefixes: [], exact: [] });
          if (!Array.isArray(this.plugin.settings.summaryCategories)) this.plugin.settings.summaryCategories = [];
          if (!this.plugin.settings.summaryCategories.includes(name)) this.plugin.settings.summaryCategories.push(name);
          await this.plugin.saveSettings();
          this.display();
        })
    );
  }

  isSummaryEnabled(name) {
    const list = Array.isArray(this.plugin.settings.summaryCategories)
      ? this.plugin.settings.summaryCategories
      : DEFAULT_SETTINGS.summaryCategories;
    return list.includes(name);
  }

  async setSummaryEnabled(name, enabled) {
    let list = Array.isArray(this.plugin.settings.summaryCategories)
      ? this.plugin.settings.summaryCategories.slice()
      : DEFAULT_SETTINGS.summaryCategories.slice();
    if (enabled) {
      if (!list.includes(name)) list.push(name);
    } else {
      list = list.filter((item) => item !== name);
    }
    this.plugin.settings.summaryCategories = list;
    await this.plugin.saveSettings();
  }

  fallbackColor(name) {
    const index = this.colorNames().indexOf(name);
    return FALLBACK_COLORS[(index < 0 ? 0 : index) % FALLBACK_COLORS.length];
  }

  renderCategoryRules(containerEl) {
    containerEl.createEl("h3", { text: "分类规则（按优先级）" });
    const desc = containerEl.createEl("p", {
      text: "从上到下依次判断：事件以某个“匹配词”开头（或完全相同）即归入该分类。可用 ↑↓ 调整优先级，可增删分类。",
    });
    desc.addClass("setting-item-description");

    const rules = this.plugin.settings.categoryRules;

    rules.forEach((rule, index) => {
      const setting = new Setting(containerEl)
        .setName(`优先级 ${index + 1}`)
        .addText((text) =>
          text
            .setPlaceholder("分类名，如 学习")
            .setValue(rule.name)
            .onChange(async (value) => {
              const name = value.trim();
              if (name) rule.name = name;
              await this.plugin.saveSettings();
            })
        )
        .addText((text) =>
          text
            .setPlaceholder("匹配词，逗号分隔，如 学习,阅读")
            .setValue((rule.prefixes || []).join(", "))
            .onChange(async (value) => {
              rule.prefixes = parseRuleList(value);
              await this.plugin.saveSettings();
            })
        )
        .addExtraButton((button) =>
          button
            .setIcon("arrow-up")
            .setTooltip("上移")
            .onClick(async () => {
              if (index === 0) return;
              [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]];
              await this.plugin.saveSettings();
              this.display();
            })
        )
        .addExtraButton((button) =>
          button
            .setIcon("arrow-down")
            .setTooltip("下移")
            .onClick(async () => {
              if (index === rules.length - 1) return;
              [rules[index + 1], rules[index]] = [rules[index], rules[index + 1]];
              await this.plugin.saveSettings();
              this.display();
            })
        )
        .addExtraButton((button) =>
          button
            .setIcon("trash")
            .setTooltip("删除")
            .onClick(async () => {
              rules.splice(index, 1);
              await this.plugin.saveSettings();
              this.display();
            })
        );
      setting.settingEl.addClass("day-timeline-review-rule-setting");
    });

    new Setting(containerEl)
      .addButton((button) =>
        button
          .setButtonText("＋ 添加分类")
          .setCta()
          .onClick(async () => {
            rules.push({ name: "新分类", prefixes: [], exact: [] });
            await this.plugin.saveSettings();
            this.display();
          })
      )
      .addButton((button) =>
        button.setButtonText("恢复默认规则").onClick(async () => {
          this.plugin.settings.categoryRules = cloneDefaultRules();
          await this.plugin.saveSettings();
          this.display();
        })
      );
  }
}


// SPDX-License-Identifier: GPL-3.0-only
// 插件主体：注册视图 / 命令 / ribbon / 设置页 / 代码块。
// 依赖：core.js（纯逻辑与渲染）、settings.js（设置）。

const VIEW_TYPE = "day-timeline-review-view";
const VIEW_ICON = "calendar-clock";

// ------------------------------ 渲染配置与数据 ------------------------------

// 读取文件内容：优先 cachedRead，失败回退 read（兼容不同 Obsidian 版本）
async function readFileContent(app, file) {
  try {
    if (app.vault && typeof app.vault.cachedRead === "function") return await app.vault.cachedRead(file);
    if (app.vault && typeof app.vault.read === "function") return await app.vault.read(file);
    return "";
  } catch (err) {
    if (app.vault && typeof app.vault.read === "function") return await app.vault.read(file);
    throw err;
  }
}

function getRenderConfig(plugin, extra) {
  const cfg = buildConfig(plugin.settings);
  cfg.onOpenDate = (filePath) => {
    plugin.app.workspace.openLinkText(String(filePath).replace(/\.md$/, ""), "", false);
  };
  if (extra) Object.assign(cfg, extra);
  return cfg;
}

const WEEK_START_INDEX = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };

function weekStartOffset(weekStart) {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getDay(); // 0=周日
  const dow = (day + 6) % 7; // 周一=0
  const startIndex = WEEK_START_INDEX[weekStart] ?? 0;
  return (dow - startIndex + 7) % 7;
}

// mode: "range"（最近 N 天）| "week"（上一周）
function defaultRange(settings, mode) {
  const today = localISODate(new Date());
  if (mode === "week") {
    const start = shiftIso(today, -(weekStartOffset(settings.weekStart) + 7));
    return { start, end: shiftIso(start, 6) };
  }
  const days = Math.max(1, settings.defaultDays || 7);
  return { start: shiftIso(today, -(days - 1)), end: today };
}

async function loadDaysForView(app, settings, cfg, startIso, endIso) {
  const map = indexByDate(app.vault.getMarkdownFiles(), {
    folder: settings.dailyFolder,
    includeSubfolders: settings.includeSubfolders,
    dateFormat: settings.dateFormat,
  });
  const ctx = createContext(cfg);
  const days = [];
  for (const iso of isoRange(startIso, endIso)) {
    const file = map.get(iso);
    if (file) {
      let content = "";
      try {
        content = await readFileContent(app, file);
      } catch (err) {
        content = "";
      }
      const day = buildDay(iso, normalizeEntries(parseDayEntries(content, cfg.heading)), ctx, cfg);
      day.filePath = file.path;
      days.push(day);
    } else {
      const day = missingDay(iso);
      day.filePath = null;
      days.push(day);
    }
  }
  return days.reverse();
}

// ------------------------------ 范围视图（最近七天 / 上一周） ------------------------------

async function renderRangePanel(container, app, plugin, cfg, mode, startIso, endIso) {
  const wasOpen = container.querySelector(".day-timeline-review-timeline-details")?.open ?? true;
  container.replaceChildren();

  appendRangeControls(container, cfg, startIso, endIso, mode, (nextStart, nextEnd) => {
    renderRangePanel(container, app, plugin, cfg, mode, nextStart, nextEnd);
  });

  const days = await loadDaysForView(app, plugin.settings, cfg, startIso, endIso);
  appendTimelineDetails(container, "时间轴", days, cfg, wasOpen);
  appendRangeStats(container, days, cfg);
  appendSleepStats(container, days, cfg);
  appendExerciseStats(container, days);
}

// ------------------------------ 单日视图 ------------------------------

async function renderSingleDayPanel(container, app, plugin, cfg, initialIso) {
  container.replaceChildren();

  const controls = document.createElement("div");
  controls.className = "day-timeline-review-single-day";
  const input = document.createElement("input");
  input.type = "date";
  input.className = "day-timeline-review-date-input";
  input.value = initialIso;
  const body = document.createElement("div");
  controls.appendChild(input);
  container.appendChild(controls);
  container.appendChild(body);

  const load = async (iso) => {
    if (!DAY_TIMELINE_REVIEW_DATE_RE.test(iso)) return;
    body.replaceChildren();
    const days = await loadDaysForView(app, plugin.settings, cfg, iso, iso);
    appendTimelineDetails(body, "时间轴", days, cfg, true);
  };

  input.addEventListener("change", () => load(input.value));
  await load(initialIso);
}

// ------------------------------ 事件查询 ------------------------------

function buildSearchDayTable(day, colorOf) {
  const table = document.createElement("table");
  table.className = "dataview table-view-table day-timeline-review-table";
  table.style.tableLayout = "fixed";
  table.style.width = "100%";

  const colgroup = document.createElement("colgroup");
  ["16%", "16%", "68%"].forEach((width) => {
    const col = document.createElement("col");
    col.style.width = width;
    colgroup.appendChild(col);
  });
  table.appendChild(colgroup);

  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  ["时间", "时长", "事件"].forEach((text) => {
    const th = document.createElement("th");
    th.textContent = text;
    headRow.appendChild(th);
  });
  head.appendChild(headRow);
  table.appendChild(head);

  const tbody = document.createElement("tbody");
  for (const detail of day.details) {
    const tr = document.createElement("tr");
    tr.style.background = colorOf(detail.event);

    const tdTime = document.createElement("td");
    tdTime.textContent = detail.end === null ? `${fmtHM(detail.time)}—` : `${fmtHM(detail.time)}-${fmtHM(detail.end)}`;

    const tdDur = document.createElement("td");
    tdDur.textContent = detail.minutes === null ? "—" : formatMinutes(detail.minutes);

    const tdText = document.createElement("td");
    tdText.textContent = detail.text;
    if (detail.tags.length) {
      const tagSpan = document.createElement("span");
      tagSpan.className = "day-timeline-review-search-tags";
      tagSpan.textContent = "　" + detail.tags.join(" ");
      tdText.appendChild(tagSpan);
    }

    tr.appendChild(tdTime);
    tr.appendChild(tdDur);
    tr.appendChild(tdText);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  return table;
}

function renderSearchResult(box, query, stats, byDate, app) {
  box.replaceChildren();

  const total = document.createElement("div");
  total.className = "day-timeline-review-search-result-total";
  total.textContent = `「${query.trim()}」总耗时 ${formatMinutes(stats.totalMinutes)}（${stats.count} 次，${stats.dayCount} 天）`;
  box.appendChild(total);

  if (!stats.count) {
    const empty = document.createElement("div");
    empty.className = "day-timeline-review-search-note";
    empty.textContent = "没有匹配到任何事件。";
    box.appendChild(empty);
    return;
  }

  const colorOf = buildEventColors(stats);
  stats.months.forEach((month, index) => {
    const details = document.createElement("details");
    details.className = "day-timeline-review-search-month";
    details.open = index === 0;

    const summary = document.createElement("summary");
    summary.textContent = `${month.label} 小计 ${formatMinutes(month.total)}（${month.count} 次，${month.dayCount} 天）`;
    details.appendChild(summary);

    for (const day of month.days) {
      const dayHeading = document.createElement("div");
      dayHeading.className = "day-timeline-review-search-day";

      const dateLink = document.createElement("a");
      dateLink.textContent = day.date;
      const dayFile = byDate && byDate.get(day.date);
      if (dayFile) {
        dateLink.addEventListener("click", (e) => {
          e.preventDefault();
          app.workspace.openLinkText(dayFile.path.replace(/\.md$/, ""), "", false);
        });
      }
      dayHeading.appendChild(dateLink);
      dayHeading.appendChild(document.createTextNode(`　小计 ${formatMinutes(day.dayTotal)}`));
      details.appendChild(dayHeading);
      details.appendChild(buildSearchDayTable(day, colorOf));
    }

    box.appendChild(details);
  });
}

function renderSearchPanel(container, app, plugin, cfg) {
  const box = document.createElement("div");
  box.className = "day-timeline-review-search-panel";
  box.style.margin = "8px 0";

  const queryInput = document.createElement("input");
  queryInput.type = "text";
  queryInput.className = "day-timeline-review-date-input";
  queryInput.style.width = "min(100%, 420px)";
  queryInput.style.marginRight = "8px";

  const startInput = document.createElement("input");
  startInput.type = "date";
  startInput.className = "day-timeline-review-date-input";
  startInput.title = "起始日期（留空 = 全部）";
  startInput.style.marginRight = "4px";

  const sep = document.createTextNode(" 至 ");

  const endInput = document.createElement("input");
  endInput.type = "date";
  endInput.className = "day-timeline-review-date-input";
  endInput.title = "结束日期（留空 = 全部）";

  const searchBtn = document.createElement("button");
  searchBtn.className = "day-timeline-review-button";
  searchBtn.textContent = "查询";

  const resetBtn = document.createElement("button");
  resetBtn.className = "day-timeline-review-button";
  resetBtn.textContent = "重置";

  const resultBox = document.createElement("div");
  resultBox.className = "day-timeline-review-search-result";

  const runSearch = async () => {
    const query = queryInput.value;
    if (!query.trim()) {
      resultBox.textContent = "请输入查询字段。";
      return;
    }
    resultBox.textContent = "查询中…";
    try {
      const byDate = indexByDate(app.vault.getMarkdownFiles(), {
        folder: plugin.settings.dailyFolder,
        includeSubfolders: plugin.settings.includeSubfolders,
        dateFormat: plugin.settings.dateFormat,
      });
      let dates = [...byDate.keys()].sort();
      if (startInput.value) dates = dates.filter((d) => d >= startInput.value);
      if (endInput.value) dates = dates.filter((d) => d <= endInput.value);
      if (!dates.length) {
        resultBox.textContent = "未找到符合日期格式的日记文件，请检查「日期文件名格式」与「日记文件夹」设置。";
        return;
      }

      const files = dates.map((d) => byDate.get(d));
      const contents = [];
      for (const file of files) contents.push(await readFileContent(app, file));
      const parsedDays = dates.map((date, i) => ({
        date,
        entries: normalizeEntries(parseDayEntries(contents[i], cfg.heading)),
      }));
      if (!parsedDays.some((day) => day.entries.length)) {
        resultBox.textContent = `已找到 ${dates.length} 篇日记，但未在标题「${cfg.heading}」下解析到时间条目，请检查「时间条目标题」设置。`;
        return;
      }

      const stats = computeStats(parsedDays, query);
      renderSearchResult(resultBox, query, stats, byDate, app);
    } catch (err) {
      console.error(err);
      resultBox.textContent = "查询出错：" + err.message;
    }
  };

  searchBtn.addEventListener("click", runSearch);
  queryInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSearch();
  });
  resetBtn.addEventListener("click", () => {
    queryInput.value = "";
    startInput.value = "";
    endInput.value = "";
    resultBox.replaceChildren();
  });

  box.appendChild(queryInput);
  box.appendChild(document.createTextNode(" 日期 "));
  box.appendChild(startInput);
  box.appendChild(sep);
  box.appendChild(endInput);
  box.appendChild(document.createTextNode(" "));
  box.appendChild(searchBtn);
  box.appendChild(document.createTextNode(" "));
  box.appendChild(resetBtn);
  box.appendChild(resultBox);
  container.appendChild(box);
}

// ------------------------------ 视图 ------------------------------

const TABS = [
  ["last7days", "最近七天"],
  ["lastweek", "上一周"],
  ["theday", "某一天"],
  ["search", "事件查询"],
];

class DayTimelineReviewView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.tab = "last7days";
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "日记时间轴回顾";
  }

  getIcon() {
    return VIEW_ICON;
  }

  async onOpen() {
    await this.refresh();
  }

  async onClose() {
    // 无需清理
  }

  setTab(tab) {
    if (TABS.some(([id]) => id === tab)) this.tab = tab;
  }

  async refresh() {
    const root = this.contentEl;
    root.replaceChildren();
    root.classList.add("day-timeline-review-view");

    const bar = document.createElement("div");
    bar.className = "day-timeline-review-tabs";
    for (const [id, label] of TABS) {
      const button = document.createElement("button");
      button.className = `day-timeline-review-tab${this.tab === id ? " is-active" : ""}`;
      button.textContent = label;
      button.addEventListener("click", () => {
        this.tab = id;
        this.refresh();
      });
      bar.appendChild(button);
    }
    const refreshBtn = document.createElement("button");
    refreshBtn.className = "day-timeline-review-tab day-timeline-review-refresh";
    refreshBtn.textContent = "刷新";
    refreshBtn.addEventListener("click", () => this.refresh());
    bar.appendChild(refreshBtn);

    const body = document.createElement("div");
    body.className = "day-timeline-review-body";
    root.appendChild(bar);
    root.appendChild(body);

    await this.renderTab(body);
  }

  async renderTab(body) {
    const plugin = this.plugin;
    const settings = plugin.settings;
    const cfg = getRenderConfig(plugin);

    if (this.tab === "search") {
      renderSearchPanel(body, plugin.app, plugin, cfg);
      return;
    }
    if (this.tab === "theday") {
      await renderSingleDayPanel(body, plugin.app, plugin, cfg, localISODate(new Date()));
      return;
    }

    const mode = this.tab === "lastweek" ? "week" : "range";
    const range = defaultRange(settings, mode);
    cfg.defaultStartIso = range.start;
    cfg.defaultEndIso = range.end;
    await renderRangePanel(body, plugin.app, plugin, cfg, mode, range.start, range.end);
  }
}

// ------------------------------ 插件 ------------------------------

class DayTimelineReviewPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new DayTimelineReviewView(leaf, this));

    this.addRibbonIcon(VIEW_ICON, "打开日记时间轴回顾", () => this.activateView("last7days"));

    const commands = [
      ["open-last7days", "打开日记时间轴回顾：最近七天", "last7days"],
      ["open-lastweek", "打开日记时间轴回顾：上一周", "lastweek"],
      ["open-theday", "打开日记时间轴回顾：某一天", "theday"],
      ["open-search", "打开日记时间轴回顾：事件查询", "search"],
    ];
    for (const [id, name, tab] of commands) {
      this.addCommand({ id, name, callback: () => this.activateView(tab) });
    }

    this.addSettingTab(new DayTimelineReviewSettingTab(this.app, this));

    this.registerMarkdownCodeBlockProcessor("day-timeline-review", (source, el) => this.renderCodeBlock(source, el));
  }

  onunload() {
    // registerView / addSettingTab 等由 Obsidian 自动清理
  }

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    this.settings.colors = Object.assign({}, DEFAULT_SETTINGS.colors, saved.colors || {});
    this.settings.legendOrder =
      Array.isArray(saved.legendOrder) && saved.legendOrder.length ? saved.legendOrder : DEFAULT_SETTINGS.legendOrder.slice();
    this.settings.categoryRules =
      Array.isArray(saved.categoryRules) && saved.categoryRules.length ? saved.categoryRules : DEFAULT_SETTINGS.categoryRules;
    this.settings.summaryCategories = Array.isArray(saved.summaryCategories)
      ? saved.summaryCategories.slice()
      : saved.showSleepInTimelineSummary
        ? ["学习", "工作", "休息", "睡觉", "运动"]
        : DEFAULT_SETTINGS.summaryCategories.slice();
    if (!saved.timelineStart) {
      this.settings.timelineStart = `${pad2(saved.timelineStartHour ?? 6)}:${pad2(saved.timelineStartMinute ?? 0)}`;
    }
    if (!saved.wakeupTime) {
      this.settings.wakeupTime = `${pad2(saved.wakeupHour ?? 8)}:${pad2(saved.wakeupMinute ?? 0)}`;
    }

  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view && typeof view.refresh === "function") view.refresh();
    }
  }

  async activateView(tab) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    const view = leaf.view;
    if (tab && view && typeof view.setTab === "function") view.setTab(tab);
    this.app.workspace.revealLeaf(leaf);
  }

  renderCodeBlock(source, el) {
    const plugin = this;
    const match = /view\s*:\s*(\w+)/.exec(source || "");
    const view = match ? match[1] : "last7days";
    el.classList.add("day-timeline-review-embed");
    el.replaceChildren();
    const cfg = getRenderConfig(plugin);

    const run = async () => {
      if (view === "search") {
        renderSearchPanel(el, plugin.app, plugin, cfg);
        return;
      }
      if (view === "theday") {
        await renderSingleDayPanel(el, plugin.app, plugin, cfg, localISODate(new Date()));
        return;
      }
      const mode = view === "lastweek" ? "week" : "range";
      const range = defaultRange(plugin.settings, mode);
      cfg.defaultStartIso = range.start;
      cfg.defaultEndIso = range.end;
      await renderRangePanel(el, plugin.app, plugin, cfg, mode, range.start, range.end);
    };

    return run();
  }
}

module.exports = DayTimelineReviewPlugin;
module.exports.default = DayTimelineReviewPlugin;

