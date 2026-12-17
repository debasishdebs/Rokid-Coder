#!/usr/bin/env node
// The product suites' verdict from their JUnit XML, for tests.yml's android job:
//
//   node scripts/check-test-results.mjs <test-results dir>...
//
// Every test must pass, except the two known GlassesFileStoreTest failures, by
// class and name. A directory with no results (a module that did not compile,
// or did not run) fails: no results is not a pass.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STORE = "com.anezium.rokidbus.glasses.GlassesFileStoreTest";
export const ALLOWED_FAILURES = [
  `${STORE}#a file swapped for a folder at the final boundary is not removed`,
  `${STORE}#a folder swapped for a file at the final boundary is not removed`,
];

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, entity) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number(entity.slice(1)));
    return ENTITIES[entity] ?? whole;
  });
const attribute = (tag, name) => {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return match ? decode(match[1]) : "";
};

/** Each testcase of a JUnit XML file: its identity and whether it failed or errored. */
function testcases(xml) {
  const out = [];
  const pattern = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(pattern)) {
    const id = `${attribute(match[1], "classname")}#${attribute(match[1], "name")}`;
    const body = match[3] ?? "";
    out.push({ id, failed: /<(failure|error)\b/.test(body), skipped: /<skipped\b/.test(body) });
  }
  return out;
}

export function checkResults(dirs) {
  const problems = [];
  let total = 0;
  let failed = 0;
  for (const dir of dirs) {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".xml")) : [];
    if (files.length === 0) {
      problems.push(`${dir} has no JUnit results`);
      continue;
    }
    for (const file of files) {
      const xml = fs.readFileSync(path.join(dir, file), "utf8");
      const cases = testcases(xml);
      // A suite that broke before or between its tests (a class that cannot start, an error outside any case)
      // reports it on the suite, with no failed test case to count: that is still a failure, never a pass.
      const suiteTag = /<testsuite\b[^>]*>/.exec(xml)?.[0] ?? "";
      const reported = Number(attribute(suiteTag, "failures") || 0) + Number(attribute(suiteTag, "errors") || 0);
      const counted = cases.filter((testcase) => testcase.failed).length;
      if (cases.length === 0) problems.push(`${path.join(dir, file)} has no test cases`);
      else if (cases.every((testcase) => testcase.skipped)) problems.push(`${path.join(dir, file)} skipped every test case: it ran nothing`);
      if (reported > counted) problems.push(`${path.join(dir, file)} reports ${reported} failures or errors but only ${counted} failed test cases: the suite itself broke`);
      for (const testcase of cases) {
        total++;
        if (!testcase.failed) continue;
        failed++;
        if (!ALLOWED_FAILURES.includes(testcase.id)) problems.push(`${testcase.id} failed`);
      }
    }
  }
  return { total, failed, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    process.stderr.write("usage: check-test-results.mjs <test-results dir>...\n");
    process.exitCode = 2;
  } else {
    const { total, failed, problems } = checkResults(dirs);
    process.stdout.write(`check-test-results: ${total} tests, ${failed} failed (${ALLOWED_FAILURES.length} known failures allowed)\n`);
    for (const problem of problems) process.stderr.write(`check-test-results: ${problem}\n`);
    process.exitCode = problems.length ? 1 : 0;
  }
}
