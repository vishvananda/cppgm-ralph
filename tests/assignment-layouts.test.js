import assert from "node:assert/strict";
import test from "node:test";
import "../ralph-viz/assignment-layouts.js";

const layout = globalThis.RALPH_ASSIGNMENT_LAYOUT;

test("RustGM stages and costs remain separate from CPPGM in mixed comparisons", () => {
  const comparison = {
    runs: [{ layout: "v9" }, { layout: "rustgm" }],
    through: "pa80",
    rows: Array.from({ length: 37 }, (_, index) => ({
      pa: `pa${index + 1}`,
      runs: [{ status: "complete", cost: 1 }, { status: "complete", cost: 2 }],
    })),
  };
  const rustOnly = layout.comparisonRows(comparison, "rustgm");
  assert.equal(rustOnly.length, 37);
  assert.equal(rustOnly.at(-1).label, "RustGM PA37 · Reproducible self-hosting");
  assert.equal(rustOnly[0].runs[0].status, "not required");
  assert.equal(rustOnly[0].runs[1].sources[0].title, "Source and tokens");
  const all = layout.comparisonRows(comparison);
  assert.equal(all.reduce((sum, row) => sum + row.runs[0].cost, 0), 37);
  assert.equal(all.reduce((sum, row) => sum + row.runs[1].cost, 0), 74);
  assert.equal(layout.comparisonThrough("rustgm"), 88);
  const current = layout.comparisonRows({
    ...comparison, through: "pa88",
    rows: [...comparison.rows, { pa: "pa45", runs: [null, { status: "complete", cost: 5 }] }],
  }, "rustgm");
  assert.equal(current.length, 45);
  assert.equal(current[37].label, "RustGM PA38 · Host tools and procedural macros");
  assert.equal(current[44].label, "RustGM PA45 · Frontend acceptance");
  assert.equal(current[44].runs[1].cost, 5);
  assert.equal(current[44].runs[0].status, "not required");
  assert.equal(layout.sourcePaForTarget("v9", "rustgm", 1), null);
  assert.equal(layout.inferLayoutId("v1neon-gemini-4-neon-high"), "rustgm");
});

test("V5 preserves the V4 sequence and gives optimization a distinct landmark", () => {
  assert.equal(layout.inferLayoutId("v5sol-gpt-6.1-sol-high"), "v5");
  assert.equal(layout.inferLayoutId("custom", "v5"), "v5");
  assert.equal(layout.descriptor("v5").stageCount, 35);
  for (let stage = 1; stage <= 34; stage += 1) {
    assert.equal(layout.canonicalPaNumber("v5", stage), layout.canonicalPaNumber("v4", stage));
  }
  assert.equal(layout.canonicalPaNumber("v5", 35), 40);
  assert.equal(layout.nativePaNumber("v5", 40), 35);
  assert.equal(layout.canonicalPaNumber("v5", 36), null);
  for (const older of ["v2", "v3", "v4"]) {
    assert.equal(layout.nativePaNumber(older, 40), null);
    assert.equal(layout.sourcePaForTarget(older, "v5", 35), null);
  }
});

test("mixed V4/V5 views retain PA35 spending without assigning it to older runs", () => {
  const comparison = {
    runs: [{ layout: { id: "v4" } }, { layout: { id: "v5" } }],
    through: "pa40",
    rows: Array.from({ length: 35 }, (_, i) => ({
      pa: `pa${i + 1}`,
      runs: [i < 34 ? { cost: 1, durationMs: 10, status: "complete" } : null,
        { cost: 2, durationMs: 20, status: "complete" }],
    })),
  };
  const native = layout.remapComparisonRows(comparison, "v5");
  assert.equal(native.length, 35);
  assert.equal(native.at(-1).runs[0], null);
  assert.equal(native.at(-1).runs[1].cost, 2);
  for (const view of ["capabilities", "v2", "v3", "v4", "v5"]) {
    const rows = layout.comparisonRows(comparison, view);
    assert.equal(rows.reduce((sum, row) => sum + row.runs[0].cost, 0), 34);
    assert.equal(rows.reduce((sum, row) => sum + row.runs[1].cost, 0), 70);
    assert.equal(rows.at(-1).runs[0].status, "not required");
    assert.equal(rows.at(-1).runs[1].sources[0].pa, "pa35");
    assert.equal(rows.at(-1).runs[1].sources[0].title, "Compiler optimization");
  }
  assert.equal(layout.comparisonRows({ ...comparison, through: "pa39" }, "v5")
    .some((row) => row.canonicalStages.includes(40)), false);
});

test("V2 and V3 assignment numbers map through the shared semantic order", () => {
  assert.equal(layout.sourcePaForTarget("v2", "v3", 14), 30);
  assert.equal(layout.sourcePaForTarget("v2", "v3", 15), 14);
  assert.equal(layout.sourcePaForTarget("v2", "v3", 30), 29);
  assert.equal(layout.sourcePaForTarget("v2", "v3", 31), 31);

  assert.equal(layout.sourcePaForTarget("v3", "v2", 14), 15);
  assert.equal(layout.sourcePaForTarget("v3", "v2", 29), 30);
  assert.equal(layout.sourcePaForTarget("v3", "v2", 30), 14);
});

test("comparison rows are remapped independently for each run layout", () => {
  const rows = Array.from({ length: 31 }, (_, index) => ({
    pa: `pa${index + 1}`,
    runs: [`v2-${index + 1}`, `v3-${index + 1}`],
  }));
  const comparison = {
    runs: [{ layout: { id: "v2" } }, { layout: { id: "v3" } }],
    rows,
  };

  const v3 = layout.remapComparisonRows(comparison, "v3");
  assert.deepEqual(v3[13].runs, ["v2-30", "v3-14"]);
  assert.deepEqual(v3[14].runs, ["v2-14", "v3-15"]);

  const v2 = layout.remapComparisonRows(comparison, "v2");
  assert.deepEqual(v2[13].runs, ["v2-14", "v3-15"]);
  assert.deepEqual(v2[29].runs, ["v2-30", "v3-14"]);
});

test("legacy current metadata remains V2 while V3 names are a fallback", () => {
  assert.equal(layout.normalizeLayoutId("current"), "v2");
  assert.equal(layout.inferLayoutId("luna-gpt-5.6-luna-ultra"), "v2");
  assert.equal(layout.inferLayoutId("v3opus-claude-opus-5-xhigh"), "v3");
  assert.equal(layout.inferLayoutId("custom", "v3"), "v3");
  assert.equal(layout.inferLayoutId("v4codex-gpt-5.6-sol-xhigh"), "v4");
  assert.equal(layout.inferLayoutId("custom", "v4"), "v4");
});

test("V4 stage mapping aligns inception without duplicating removed stages", () => {
  assert.equal(layout.sourcePaForTarget("v4", "v3", 5), 4);
  assert.equal(layout.sourcePaForTarget("v4", "v3", 10), 5);
  assert.equal(layout.sourcePaForTarget("v4", "v3", 14), 9);
  assert.equal(layout.sourcePaForTarget("v4", "v3", 39), 34);
  assert.equal(layout.sourcePaForTarget("v2", "v4", 9), 30);
  for (const removed of [4, 6, 7, 8, 9]) {
    assert.equal(layout.sourcePaForTarget("v4", "v3", removed), null);
  }
  for (let stage = 1; stage <= 34; stage += 1) {
    assert.equal(layout.nativePaNumber("v4", layout.canonicalPaNumber("v4", stage)), stage);
  }
  assert.equal(layout.canonicalPaNumber("v4", 35), null);
});

test("V4 comparison rows expand to 39 legacy stages and stop at 34 in native order", () => {
  const v4Only = {
    runs: [{ layout: { id: "v4" } }],
    rows: Array.from({ length: 34 }, (_, index) => ({
      pa: `pa${index + 1}`, runs: [`v4-${index + 1}`],
    })),
  };
  const legacy = layout.remapComparisonRows(v4Only, "v3");
  assert.equal(legacy.length, 39);
  assert.deepEqual(legacy[3].runs, [null]);
  assert.deepEqual(legacy[4].runs, ["v4-4"]);
  assert.deepEqual(legacy[38].runs, ["v4-34"]);

  const mixed = {
    runs: [{ layout: { id: "v3" } }, { layout: { id: "v4" } }],
    rows: Array.from({ length: 39 }, (_, index) => ({
      pa: `pa${index + 1}`,
      runs: [`v3-${index + 1}`, index < 34 ? `v4-${index + 1}` : null],
    })),
  };
  const native = layout.remapComparisonRows(mixed, "v4");
  assert.equal(native.length, 34);
  assert.deepEqual(native[8].runs, ["v3-14", "v4-9"]);
  assert.deepEqual(native[33].runs, ["v3-39", "v4-34"]);
});

function mixedComparison() {
  return {
    through: "pa39",
    runs: ["v2", "v3", "v4"].map((id) => ({ layout: { id }, label: id })),
    rows: Array.from({ length: 39 }, (_, index) => ({
      pa: `pa${index + 1}`,
      runs: ["v2", "v3", "v4"].map((id) => id === "v4" && index >= 34 ? null : {
        cost: index + 1,
        durationMs: (index + 1) * 100,
        totalDurationMs: (index + 1) * 300,
        turns: [`${id}-${index + 1}`],
        status: "complete",
      }),
    })),
  };
}

test("every comparison view preserves each native PA, cost and duration exactly once", () => {
  const comparison = mixedComparison();
  const before = structuredClone(comparison);
  for (const view of ["capabilities", "v2", "v3", "v4"]) {
    const rows = layout.comparisonRows(comparison, view);
    for (const [index, count] of [39, 39, 34].entries()) {
      const sources = rows.flatMap((row) => row.runs[index].sources);
      assert.equal(sources.length, count, view);
      assert.equal(new Set(sources.map((source) => source.pa)).size, count, view);
      assert.equal(rows.reduce((sum, row) => sum + row.runs[index].cost, 0), count * (count + 1) / 2, view);
      const cost = layout.cumulativePoints(rows, index, "cost").at(-1);
      const time = layout.cumulativePoints(rows, index, "durationMs", "totalDurationMs").at(-1);
      assert.equal(cost.value, count * (count + 1) / 2, view);
      assert.equal(time.value, cost.value * 100, view);
      assert.equal(time.secondaryValue, cost.value * 300, view);
      assert.equal(cost.status, "complete");
    }
  }
  assert.deepEqual(comparison, before, "archived native rows must not be rewritten");
});

test("capabilities combine preprocessing, preserve legacy work, and label changed LowIR scope", () => {
  const rows = layout.comparisonRows(mixedComparison());
  assert.equal(rows.length, 35);
  const preprocessing = rows.find((row) => row.label === "Complete preprocessing");
  assert.deepEqual(preprocessing.runs[1].sources.map((source) => source.pa), ["pa4", "pa5"]);
  assert.deepEqual(preprocessing.runs[2].sources.map((source) => source.pa), ["pa4"]);
  assert.equal(preprocessing.runs[1].cost, 9);
  assert.equal(preprocessing.runs[2].cost, 4);
  const legacy = rows.find((row) => row.legacy);
  assert.deepEqual(legacy.runs[1].sources.map((source) => source.pa), ["pa6", "pa7", "pa8", "pa9"]);
  assert.equal(legacy.runs[1].cost, 30);
  assert.equal(legacy.runs[2].status, "not required");
  const lowir = rows.find((row) => row.label === "LowIR foundation");
  assert.match(lowir.note, /Approximate/);
  assert.equal(lowir.runs[1].sources[0].title, "LowIR to CY86");
  assert.equal(lowir.runs[2].sources[0].title, "LowIR model, roundtrip and construction");
  const abi = rows.find((row) => row.label === "ABI naming");
  assert.deepEqual(abi.runs.map((summary) => summary.sources[0].pa), ["pa30", "pa14", "pa9"]);
  assert.deepEqual(rows.at(-1).runs.map((summary) => summary.sources[0].pa), ["pa39", "pa39", "pa34"]);
});

test("a consolidated group is partial until every required source assignment is complete", () => {
  const comparison = mixedComparison();
  comparison.rows[4].runs[1] = null;
  comparison.rows[5].runs[1].status = "partial";
  for (let index = 4; index < comparison.rows.length; index++) comparison.rows[index].runs[2] = null;
  const rows = layout.comparisonRows(comparison);
  assert.equal(rows[3].runs[1].status, "partial");
  assert.equal(rows[3].runs[1].cost, 4);
  assert.equal(rows[4].runs[1].status, "partial");
  assert.equal(rows[4].runs[2].status, "not required");
  assert.equal(rows[5].runs[2].status, "not started");
  assert.equal(layout.cumulativePoints(rows, 2, "cost").at(-1).index, 3,
    "an N/A must not extend an unfinished run's line");
});

test("interior not-required milestones bridge spending without claiming completion", () => {
  const rows = layout.comparisonRows(mixedComparison());
  const points = layout.cumulativePoints(rows, 2, "cost");
  const legacy = points.find((point) => point.index === 4);
  assert.equal(legacy.status, "not required");
  assert.equal(legacy.value, points.find((point) => point.index === 3).value);
});

test("through is a canonical cutoff, including a cut inside a merged group", () => {
  const comparison = mixedComparison();
  comparison.through = "pa4";
  let rows = layout.comparisonRows(comparison);
  assert.equal(rows.length, 4);
  assert.equal(rows[3].runs[1].cost, 4);
  assert.equal(rows[3].runs[1].status, "partial");
  assert.equal(rows[3].runs[2].status, "not started");
  comparison.through = "pa14";
  for (const view of ["capabilities", "v2", "v3", "v4"]) {
    rows = layout.comparisonRows(comparison, view);
    assert.equal(rows.reduce((sum, row) => sum + row.runs[0].cost, 0), 121, view);
    assert.equal(rows.reduce((sum, row) => sum + row.runs[1].cost, 0), 105, view);
    assert.equal(rows.reduce((sum, row) => sum + row.runs[2].cost, 0), 45, view);
  }
});

test("old short exports and empty comparisons need no migration", () => {
  assert.deepEqual(layout.comparisonRows({}), []);
  const comparison = mixedComparison();
  comparison.rows = comparison.rows.slice(0, 3);
  delete comparison.through;
  for (const view of ["capabilities", "v2", "v3", "v4"]) {
    const rows = layout.comparisonRows(comparison, view);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.runs[0].cost), [1, 2, 3]);
  }
});

test("V9 aligns the inserted assembly stage and retains optional C without moving historical IDs", () => {
  assert.equal(layout.inferLayoutId("v9sol-gpt-6.1-sol-high"), "v9");
  assert.equal(layout.inferLayoutId("v8sol-gpt-6.1-sol-high"), "v5");
  assert.equal(layout.descriptor("v9").requiredStageCount, 37);
  assert.deepEqual([...layout.descriptor("v9").optionalStages], ["pa38"]);
  for (let stage = 1; stage <= 38; stage++) {
    const canonical = layout.canonicalPaNumber("v9", stage);
    assert.equal(layout.nativePaNumber("v9", canonical), stage);
  }
  for (let stage = 1; stage <= 28; stage++) {
    assert.equal(layout.sourcePaForTarget("v5", "v9", stage), stage);
  }
  for (let stage = 30; stage <= 36; stage++) {
    assert.equal(layout.sourcePaForTarget("v5", "v9", stage), stage - 1);
  }
  for (const stage of [29, 37, 38]) {
    for (const prior of ["v2", "v3", "v4", "v5"]) {
      assert.equal(layout.sourcePaForTarget(prior, "v9", stage), null);
    }
  }
  assert.equal(layout.preferredLayout([{ layout: "v5" }, { layout: { id: "v9" } }]), "v9");
});

test("mixed V9 comparisons preserve each run's cost across every display", () => {
  const comparison = {
    runs: [{ layout: "v5" }, { layout: "v9" }],
    rows: Array.from({ length: 38 }, (_, i) => ({ pa: `pa${i + 1}`, runs: [
      i < 35 ? { status: "complete", cost: i + 1, durationMs: 1 } : null,
      { status: "complete", cost: i + 1, durationMs: 1 },
    ] })),
  };
  for (const view of ["capabilities", "v2", "v3", "v4", "v5", "v9"]) {
    const rows = layout.comparisonRows(comparison, view);
    assert.equal(rows.reduce((n, row) => n + row.runs[0].cost, 0), 630, view);
    assert.equal(rows.reduce((n, row) => n + row.runs[1].cost, 0), 741, view);
    assert.equal(new Set(rows.flatMap(row => row.runs[1].sources.map(s => s.pa))).size, 38, view);
  }
  const rows = layout.comparisonRows(comparison, "v9");
  assert.equal(rows.find(row => row.canonicalStages.includes(41)).runs[0].status, "not required");
  assert.match(rows.at(-1).label, /PA38.*C frontend/);
  assert.equal(rows.find(row => row.canonicalStages.includes(39)).runs[1].sources[0].pa, "pa35");
});

test("RustGM preserves the two older orders alongside the new capstone", () => {
  const courses = ["rustgm", "rustgm-cargo", "rustgm-capstone"];
  const comparison = {
    runs: courses.map(layout => ({ layout })),
    rows: Array.from({ length: 46 }, (_, i) => ({
      pa: "pa" + (i + 1), runs: courses.map(() => ({ status: "complete", cost: 1 })),
    })),
  };
  const rows = layout.comparisonRows(comparison, "rustgm");
  assert.equal(rows.length, 49);
  assert.equal(rows[34].label, "RustGM PA35 · Std and platform bootstrap");
  assert.equal(rows[34].runs[0].sources[0].pa, "pa36");
  assert.equal(rows[35].runs[0].status, "not required");
  assert.equal(rows[36].runs[1].sources[0].pa, "pa35");
  assert.equal(rows[44].runs[1].sources[0].pa, "pa46");
  assert.equal(rows[44].runs[0].status, "not required");
  assert.equal(rows[45].label, "RustGM PA46 · Frontend acceptance and self-hosting");
  assert.equal(rows[45].runs[1].status, "not required");
  assert.equal(rows[46].runs[0].sources[0].title, "Reproducible self-hosting");
  assert.equal(layout.preferredLayout(comparison.runs), "rustgm");
  assert.equal(layout.comparisonThrough("rustgm-capstone"), 92);
  for (const [i, id] of courses.entries()) {
    const count = i === 0 ? 45 : 46;
    assert.equal(rows.reduce((sum, row) => sum + row.runs[i].cost, 0), count);
    for (let n = 1; n <= count; n++) {
      assert.equal(layout.nativePaNumber(id, layout.canonicalPaNumber(id, n)), n);
    }
  }
});
