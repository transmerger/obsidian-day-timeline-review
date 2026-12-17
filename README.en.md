# Day Timeline Review

An Obsidian community plugin: reads time entries (`- HH:mm event`) under the `# 今天` heading of your daily notes and renders a visual timeline, averages, sleep-time stats, exercise summaries, and a cross-diary total-duration event query.

- Pure Obsidian plugin with a built-in **settings UI**
- **No hardcoded paths** — install in any vault
- Reads only the requested date range

> Version **1.1.6** · License GPL-3.0-only

## Features

- Four views in one plugin view with tabs: **last 7 days / last week / a single day / event query**
- Ribbon icon and command palette entries
- Embed in notes with a code block: ` ```day-timeline-review view: last7days `
- Timeline supports explicit ranges, parallel events, cross-midnight entries, dashed unclassified segments
- Daily summary and the average table are generated **dynamically from your task categories**
- Event query with field/tag fuzzy matching, month folding, and per-event colors

## Install

1. Copy `main.js`, `manifest.json`, `styles.css` into `obsidian-day-timeline-review/.obsidian/plugins/day-timeline-review/`.
2. Enable **Day Timeline Review** under Settings → Community plugins.
3. Open via the calendar-clock ribbon icon, or search "Day Timeline Review" in the command palette.

BRAT is also supported.

## How to view after enabling

- Ribbon icon, command palette, or a `day-timeline-review` code block.
- The view has four tabs; "刷新" re-reads notes.
- If empty, check the date filename format, the daily folder, and that notes contain `# 今天` (or `# 今朝`) with `- HH:mm event` lines. The event query shows a clear hint (no files / no entries).

## Diary format

```markdown
# 今天
- 06:10 起床
- 07:05 学习-数学
- 09:15-10:00 工作-整理资料    # explicit range
- 09:40 临时讨论                  # parallel event
- 11:20 运动-散步-2.00km-20'00
- 22:10 睡觉
- 0010 学习-英语              # compact, cross-midnight
```

Date filename format is configurable: four-digit year `yyyymmdd` (e.g. 20250303) or two-digit year `yymmdd` (e.g. 250303); separators like `yyyy-mm-dd` are allowed. Case-insensitive.

## Task categories

Default prefix-based categories: 运动 / 睡觉 / 休息 (`休息-`,`刷视频-`) / 学习 (`学习-`) / 工作 (`工作-`) / 其他.

- **Settings → 任务分类 (Task categories)**: color picker + overview toggle per category; "＋ 添加分类" adds one.
- **Settings → 分类规则 (Category rules)**: add/remove categories, edit match words, reorder priority, restore defaults.

## Settings

| Group | Settings |
|-------|----------|
| Data source | Daily folder (empty = whole vault), include subfolders, date filename format, entry heading (default 今天) |
| Timeline | Start time (`HH:mm`, 24h, default 06:00), wake-up time (`HH:mm`, default 08:00), default days, week start (Mon–Sun), timeline height |
| Task categories | Color picker + overview toggle per category; add category |
| Category rules | Visual add/remove, match words, priority up/down, restore defaults |

## License

[GPL-3.0-only](LICENSE). Chinese docs: [README.md](README.md).
