import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import "../ralph-viz/assignment-layouts.js";

const layout = globalThis.RALPH_ASSIGNMENT_LAYOUT;
const app = readFileSync(new URL("../ralph-viz/app.js", import.meta.url), "utf8");
// Exercise the actual browser helpers without a DOM dependency or a provider.
const names = ["comparisonCellHtml", "comparisonTotalForRows", "comparisonSummaryStarted",
  "comparisonChartTooltipHtml", "comparisonThroughOptions", "comparisonLayoutOptions",
  "defaultRunComparisonThrough", "defaultCombinedComparisonThrough", "highlightedComparisonRunIndex", "comparisonCumulativeSeries",
  "comparisonAxisLabel", "comparisonEChartResponsiveLayout", "comparisonRunOrder",
  "comparisonRunColor", "comparisonRunKey", "comparisonRunVisible", "comparisonRunDefaultVisible",
  "comparisonWorkTableHtml", "comparisonMilestoneDetailsHtml", "loadComparison", "isActiveRunMeta"];
const context = vm.createContext({
  URLSearchParams,
  ASSIGNMENT_LAYOUT: layout,
  state: { comparisonLayout: "capabilities", comparisonRunVisibility: new Map() },
  cleanText: (value) => String(value ?? "").trim(),
  escapeHtml: (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;"),
  fmtInt: String,
  formatHhhMmSs: (value) => `${value}ms`,
  formatUsd: (value) => `$${value}`,
});
vm.runInContext(app.match(/const COMPARISON_CHART_PALETTE = \[[\s\S]*?\];/)[0], context);
for (const name of names) {
  const start = app.indexOf(`async function ${name}(`) >= 0
    ? app.indexOf(`async function ${name}(`)
    : app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  const tail = app.slice(start);
  const end = tail.slice(1).search(/\n(?:async )?function /);
  vm.runInContext(end < 0 ? tail : tail.slice(0, end + 1), context);
}

test("compare page requests all current live runs while static exports use their own data", async () => {
  const marker = { runs: [] };
  let requested;
  context.fetchJson = async (url) => { requested = url; return marker; };
  context.loadStaticComparison = async () => marker;
  context.state.runs = ["v5rust", "v5scratch", "v5sol"].map(name => ({
    id: `${name}/run`, state: { active: true, matchesCurrent: true, recentlyUpdated: true },
  })).concat([
    { id: "stopped/run", state: { active: false } },
    { id: "stale/run", state: { active: true, recentlyUpdated: false } },
    { id: "old/thread", state: { active: true, matchesCurrent: false } },
  ]);
  try {
    assert.equal(await context.loadComparison(), marker);
    const url = new URL(requested, "http://viewer");
    assert.equal(url.pathname, "/api/comparison");
    assert.deepEqual(url.searchParams.getAll("run"), ["v5rust/run", "v5scratch/run", "v5sol/run"]);
    context.state.staticMode = true;
    requested = null;
    assert.equal(await context.loadComparison(), marker);
    assert.equal(requested, null);
  } finally {
    context.state.staticMode = false;
    context.state.runs = [];
  }
});

function fixture() {
  return {
    runs: [{ label: "V3", layout: "v3" }, { label: "V4", layout: "v4", highlighted: true }],
    through: "pa39",
    rows: Array.from({ length: 39 }, (_, i) => ({
      pa: `pa${i + 1}`,
      runs: [0, 1].map((run) => run === 1 && i >= 5 ? null : {
        status: "complete", turns: [i], cost: i + 1, durationMs: i + 1, totalDurationMs: (i + 1) * 2,
      }),
    })),
  };
}

test("upgrade and repair detail follows the selected range, milestone and run order", () => {
  const part = { turns: 1, durationMs: 600, totalDurationMs: 800, tokens: 1000, cachedTokens: 800, cost: 2 };
  const run = (kind) => ({ status: "complete", turns: ["1"], cost: 2, durationMs: 600,
    workBreakdown: { [kind]: part } });
  const runs = [{ layout: "rustgm", label: "Opus <local>" }, { layout: "rustgm", label: "Sol" }];
  const rows = layout.comparisonRows({ runs, through: "pa45", rows: [
    { pa: "pa1", runs: [run("repair"), run("original")] },
    { pa: "pa2", runs: [run("repair"), run("upgrade")] },
  ] }, "rustgm");
  const table = context.comparisonWorkTableHtml(rows, [1, 0], [runs[1], runs[0]]);
  assert.match(table, /Original work/);
  assert.match(table, /Upgrade/);
  assert.match(table, /Opus &lt;local&gt;/);
  assert.ok(table.indexOf("Sol") < table.indexOf("Opus"));
  assert.match(table, /Repairs[\s\S]*1200ms[\s\S]*1600ms[\s\S]*2000[\s\S]*1600[\s\S]*\$4/);
  const details = context.comparisonMilestoneDetailsHtml(rows[0], [0, 1], runs);
  assert.match(details, /Repairs[\s\S]*600ms/);
  assert.doesNotMatch(details, /Upgrade/);
  assert.equal(context.comparisonWorkTableHtml(rows.slice(0, 1), [1], [runs[1]]), "");
  assert.equal(context.comparisonWorkTableHtml(fixture().rows, [0], [runs[0]]), "");
});

test("visible runs get colors first and reordered series retain the correct source values", () => {
  const runs = Array.from({ length: 14 }, (_, index) => ({
    label: `run ${index}`, comparisonComplete: index % 2 === 1,
  }));
  runs[10].highlighted = true;
  context.state.comparisonRunVisibility.set(context.comparisonRunKey(runs[0], 0), true);
  context.state.comparisonRunVisibility.set(context.comparisonRunKey(runs[1], 1), false);
  try {
    const order = Array.from(context.comparisonRunOrder(runs));
    assert.deepEqual(order, [10, 0, 3, 5, 7, 9, 11, 13, 1, 2, 4, 6, 8, 12]);
    const orderedRuns = order.map((index) => runs[index]);
    const colors = orderedRuns.map((run, index) => context.comparisonRunColor(run, index));
    assert.equal(new Set(colors).size, 14);
    assert.equal(colors[0], "#ff9e64");
    const rows = [{ runs: runs.map((_, index) => ({ cost: index + 1, status: "complete" })) }];
    const series = context.comparisonCumulativeSeries(rows, order, orderedRuns, "cost");
    assert.deepEqual(Array.from(series, (run) => run.points[0].value), order.map((index) => index + 1));
    assert.equal(context.comparisonRunColor(runs[0], 20).startsWith("hsl("), true);
  } finally {
    context.state.comparisonRunVisibility.clear();
  }
});

test("local through selector follows displayed milestones, not the original PA row index", () => {
  const comparison = fixture();
  assert.equal(context.defaultRunComparisonThrough(comparison), 7,
    "V4 PA5 is AST, the sixth grouped milestone; show one milestone ahead");
  const nativeV4 = layout.comparisonRows(comparison, "v4");
  assert.equal(context.defaultRunComparisonThrough(comparison, nativeV4), 7);
  const nativeV3 = layout.comparisonRows(comparison, "v3");
  assert.equal(context.defaultRunComparisonThrough(comparison, nativeV3), 11);
  assert.match(context.comparisonThroughOptions(nativeV4, 6), /value="6" selected>PA5 · AST/);
});

test("table totals preserve all spend in V4 view and mark unreached assignments partial", () => {
  const comparison = fixture();
  const rows = layout.comparisonRows(comparison, "v4");
  const oldTotal = context.comparisonTotalForRows(rows, 0);
  const newTotal = context.comparisonTotalForRows(rows, 1);
  assert.equal(oldTotal.cost, 780);
  assert.equal(oldTotal.durationMs, 780);
  assert.equal(oldTotal.totalDurationMs, 1560);
  assert.equal(oldTotal.status, "complete");
  assert.equal(newTotal.cost, 15);
  assert.equal(newTotal.status, "partial");
  const series = context.comparisonCumulativeSeries(rows, [1, 0], [comparison.runs[1], comparison.runs[0]], "cost");
  assert.equal(series[0].points.at(-1).value, 15);
  assert.equal(series[1].points.at(-1).value, 780);
});

test("unrequired/unreached cells are not displayed as zero-cost completed stages", () => {
  const rows = layout.comparisonRows(fixture());
  assert.match(context.comparisonCellHtml(rows[4].runs[1]), /Not separately required/);
  assert.doesNotMatch(context.comparisonCellHtml(rows[4].runs[1]), /\$0|complete/);
  assert.match(context.comparisonCellHtml(rows[6].runs[1]), /Not reached · V4 PA6/);
  const preprocessing = context.comparisonCellHtml(rows[3].runs[0]);
  assert.match(preprocessing, /<details/);
  assert.match(preprocessing, /V3 PA4 \+ V3 PA5/);
  assert.match(preprocessing, /\$9/);
});

test("chart hover explains native contributions, approximate scope, and active versus total time", () => {
  const comparison = fixture();
  const rows = layout.comparisonRows(comparison);
  const params = [
    { seriesName: "V3", seriesId: "comparison-cost-0-active", value: 15, dataIndex: 3, axisValueLabel: "Complete preprocessing" },
  ];
  let html = context.comparisonChartTooltipHtml(params, new Map(), (v) => `$${v}`, null, rows, [0, 1], comparison.runs, "cost");
  assert.match(html, /PA4 \$4 \(complete\) \+ PA5 \$5 \(complete\)/);
  params.push({ ...params[0], seriesId: "comparison-runtime-0-total", value: 30 });
  html = context.comparisonChartTooltipHtml(params, new Map(), (v) => `${v}ms`, "total agent time", rows, [0, 1], comparison.runs, "durationMs");
  assert.match(html, /active 15ms/);
  assert.match(html, /total agent time 30ms/);
  params[0].dataIndex = 8;
  html = context.comparisonChartTooltipHtml([params[0]], new Map(), String, null, rows, [0, 1], comparison.runs);
  assert.match(html, /Approximate match/);
  params[0].seriesName = "<script>";
  html = context.comparisonChartTooltipHtml([params[0]], new Map(), String);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test("mobile milestone labels are bounded without shortening tooltip titles", () => {
  const mobile = context.comparisonEChartResponsiveLayout(390);
  const label = context.comparisonAxisLabel("Complete preprocessing", mobile.labelLimit);
  assert.equal(label, "Complete prep…");
  assert.equal(context.comparisonAxisLabel("AST", mobile.labelLimit), "AST");
  assert.ok(mobile.grid.containLabel);
  assert.ok(mobile.grid.bottom <= 20);
});

test("combined range follows the furthest current run, ignoring completed baselines", () => {
  const comparison = { runs: [{ label: 'baseline' }, { label: 'current A' }, { label: 'current B' }],
    localRunIndices: [1, 2] };
  const rows = Array.from({ length: 35 }, (_, i) => ({ pa: `pa${i + 1}`,
    runs: [
      { status: 'complete', turns: [i] },
      i < 7 ? { status: 'complete', turns: [i] } : null,
      i < 13 ? { status: 'partial', turns: [i] } : null,
    ] }));
  assert.equal(context.defaultCombinedComparisonThrough(comparison, rows), 14);
  rows[13].runs[2] = { status: 'partial', turns: [99] };
  assert.equal(context.defaultCombinedComparisonThrough(comparison, rows), 15,
    'the automatic default advances on fresh comparison evidence');
  rows[34].runs[1] = { status: 'complete', turns: [100] };
  assert.equal(context.defaultCombinedComparisonThrough(comparison, rows), 35);
});

test("combined default follows layout mapping and works for published-only data", () => {
  const comparison = fixture();
  comparison.localRunIndices = [1];
  assert.equal(context.defaultCombinedComparisonThrough(comparison), 7);
  assert.equal(context.defaultCombinedComparisonThrough(comparison, layout.comparisonRows(comparison, 'v3')), 11);
  delete comparison.localRunIndices;
  assert.equal(context.defaultCombinedComparisonThrough(comparison), 7, 'highlighted fallback');
  comparison.runs[1].highlighted = false;
  const rows = layout.comparisonRows(comparison, 'v4');
  assert.equal(context.defaultCombinedComparisonThrough(comparison, rows), rows.length);
});
