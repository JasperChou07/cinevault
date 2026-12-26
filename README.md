# CineVault

这个仓库里放了三个互不依赖的小型 Web 项目。

> 仓库名沿用了其中的 CineVault；根目录页面实际是 FocusDesk。后期若要拆分，可按下面三块独立成库。

## 1. FocusDesk · 专注工具箱（根目录 `index.html`）

一个轻量专注工具：番茄计时器 + 待办清单，单文件静态页，数据保存在浏览器本地。

直接用浏览器打开 `index.html` 即可。

## 2. CineVault · 电影海报馆（`movie-posters/`）

Node.js **零依赖**服务：

- 数据源：豆瓣（默认，国内可直连）与 TMDB（可选，需自备代理）
- 功能：榜单 / 搜索、服务端代理海报（规避防盗链与跨域）、AI 选片推荐入口
- 同时托管 `public/` 下的静态页面

要求 Node.js ≥ 20。

```bash
cd movie-posters
npm start          # 等价于 node server.js
```

默认监听 `http://localhost:8000`。

**配置**：`movie-posters/config.json`（含 TMDB API Key 等，已列入 `.gitignore`，不入库）。也可用环境变量覆盖：`TMDB_API_KEY`、`LLM_API_KEY`。
另外提供 `build.sh` / `run.sh` 两个脚本。

## 3. 2026 年度电影盘点（`2026-film-report/`）

单文件 HTML 报告，使用 ECharts 呈现：年度奖项、口碑与值得认真看完的 20 部电影。

直接打开 `2026-film-report/2026-film-report.html` 即可阅读。

## 技术栈

| 子项目 | 形态 |
| --- | --- |
| FocusDesk | 单文件 HTML + 原生 JS + localStorage |
| CineVault | Node.js 20，仅标准库 |
| 年度盘点 | 单文件 HTML + ECharts |
