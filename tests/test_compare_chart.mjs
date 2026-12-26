import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const market = JSON.parse(fs.readFileSync(path.join(ROOT, "data/market.json"), "utf8"));

function loadHelpers() {
  const m = html.match(/\/\* CMP_CHART_HELPERS_START \*\/([\s\S]*?)\/\* CMP_CHART_HELPERS_END \*\//);
  assert.ok(m, "CMP_CHART_HELPERS markers must exist in index.html");
  const ctx = {};
  vm.runInNewContext(m[1], ctx);
  return ctx;
}

test("compare chart helpers: back-calculates real points from summary close and uses exact close on last day", () => {
  const { buildComparePointSeries, formatCmpIndexPoint, formatCmpSignedPct } = loadHelpers();
  const { points } = buildComparePointSeries(market.compare_views.all, market.summary);
  assert.equal(points.length, market.compare_views.all.dates.length);

  const last = points[points.length - 1];
  assert.equal(last.spxPoint, market.summary.spx.close);
  assert.equal(last.ndxPoint, market.summary.ndx.close);
  assert.equal(
    `${formatCmpIndexPoint(last.spxPoint)} (${formatCmpSignedPct(last.spxPct, 1)})`,
    "7,430.93 (+3915.2%)"
  );
  assert.equal(
    `${formatCmpIndexPoint(last.ndxPoint)} (${formatCmpSignedPct(last.ndxPct, 1)})`,
    "28,003.51 (+24871.9%)"
  );

  // First day (0% cumulative return) equals base point = close / (1 + lastPct/100)
  const first = points[0];
  const expectedSpxBase = market.summary.spx.close / (1 + last.spxPct / 100);
  const expectedNdxBase = market.summary.ndx.close / (1 + last.ndxPct / 100);
  assert.ok(Math.abs(first.spxPoint - expectedSpxBase) < 1e-9);
  assert.ok(Math.abs(first.ndxPoint - expectedNdxBase) < 1e-9);
});

test("compare chart helpers: 30d range and missing close fallback to --", () => {
  const { buildComparePointSeries, formatCmpIndexPoint, formatCmpSignedPct } = loadHelpers();
  const { points: pts30 } = buildComparePointSeries(market.compare_views["30d"], market.summary);
  const last30 = pts30[pts30.length - 1];
  assert.equal(
    `${formatCmpIndexPoint(last30.spxPoint)} (${formatCmpSignedPct(last30.spxPct, 1)})`,
    "7,430.93 (-2.1%)"
  );
  assert.equal(
    `${formatCmpIndexPoint(last30.ndxPoint)} (${formatCmpSignedPct(last30.ndxPct, 1)})`,
    "28,003.51 (-1.0%)"
  );

  const { points: missingPts } = buildComparePointSeries(market.compare_views["30d"], {});
  for (const pt of missingPts) {
    assert.equal(pt.spxPoint, null);
    assert.equal(pt.ndxPoint, null);
    assert.equal(formatCmpIndexPoint(pt.spxPoint), "--");
    assert.equal(formatCmpIndexPoint(pt.ndxPoint), "--");
  }
});

test("compare chart helpers: Y-axis cumulative % tick formatting", () => {
  const { formatCmpAxisTick } = loadHelpers();
  assert.equal(formatCmpAxisTick(0, 20), "0%");
  assert.equal(formatCmpAxisTick(-0.01, 20), "0%");
  assert.equal(formatCmpAxisTick(30000, 30000), "+30k%");
  assert.equal(formatCmpAxisTick(5000, 25000), "+5.0k%");
  assert.equal(formatCmpAxisTick(-6, 14), "-6%");
  assert.equal(formatCmpAxisTick(1.5, 6), "+1.5%");
});

test("index.html contains compare chart legend and 0% dashed baseline plugin", () => {
  assert.match(html, /id="cmpChartLegend"/);
  assert.match(html, /id="cmpLegendSpx"/);
  assert.match(html, /id="cmpLegendNdx"/);
  assert.match(html, /id="cmpZeroLine"|id:\s*"cmpZeroLine"/);
  assert.match(html, /setLineDash\(\[4,\s*4\]\)/);
});
