import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const errors = [];

function readText(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

function exists(relPath) {
  return fs.existsSync(path.join(rootDir, relPath));
}

function listMarkdownFiles(dirRel) {
  const full = path.join(rootDir, dirRel);
  if (!fs.existsSync(full)) return [];
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const entryRel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFiles(entryRel));
    } else if (entry.name.endsWith(".md")) {
      results.push(entryRel);
    }
  }
  return results;
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1];
      if (!fence) {
        fence = marker[0];
        continue;
      }
      if (marker[0] === fence) {
        fence = null;
        continue;
      }
    }
    if (!fence) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

const SPEC_PAGES = {
  "01": "docs/spec/01-product.md",
  "02": "docs/spec/02-architecture.md",
  "03": "docs/spec/03-security.md",
  "04": "docs/spec/04-delivery.md",
  "05": "docs/spec/05-agent-context.md",
  "06": "docs/spec/06-webhook-reminders.md",
  "07": "docs/spec/07-vlm-receipt-intake.md",
  "08": "docs/spec/08-database-schema.md",
};

function parseSpecCodeList(raw, contextLabel) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "—" || trimmed === "-") {
    return [];
  }
  const codes = [];
  for (const token of trimmed.split(/[,，、\s]+/).filter(Boolean)) {
    if (!Object.prototype.hasOwnProperty.call(SPEC_PAGES, token)) {
      errors.push(`${contextLabel}: invalid spec code "${token}" (expected one of 01..08 or "—")`);
      continue;
    }
    if (!codes.includes(token)) {
      codes.push(token);
    }
  }
  return codes.sort();
}

function parseBaselineVersionHistoryAdrs() {
  const baselinePath = "docs/spec/00-baseline.md";
  if (!exists(baselinePath)) {
    errors.push(`Missing baseline spec: ${baselinePath}`);
    return new Set();
  }
  const content = readText(baselinePath);
  const historyIdx = content.indexOf("## 版本历史");
  if (historyIdx === -1) {
    errors.push(`${baselinePath}: missing "## 版本历史" section`);
    return new Set();
  }
  const historySection = content.slice(historyIdx);
  const recorded = new Set();
  for (const line of historySection.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    // Match ranges like 0001–0005 or 0001-0005 first
    for (const rangeMatch of line.matchAll(/(\d{4})\s*[–-]\s*(\d{4})/g)) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start <= end && end - start <= 100) {
        for (let n = start; n <= end; n++) {
          recorded.add(String(n).padStart(4, "0"));
        }
      }
    }
    // Match individual 4-digit ADR numbers
    for (const singleMatch of line.matchAll(/\b(\d{4})\b/g)) {
      const num = singleMatch[1];
      if (!/^(19|20)\d{2}$/.test(num)) {
        recorded.add(num);
      }
    }
  }
  return recorded;
}

// 1. Check ADR index consistency, ADR metadata, affected specs, and baseline coverage
function checkAdrs() {
  const adrDir = path.join(rootDir, "docs/adr");
  const readmePath = "docs/adr/README.md";
  if (!exists(readmePath)) {
    errors.push(`Missing ADR index: ${readmePath}`);
    return;
  }

  const adrFiles = fs
    .readdirSync(adrDir)
    .filter((name) => /^\d{4}-.+\.md$/.test(name))
    .sort();

  const readmeContent = readText(readmePath);
  const indexedRows = new Map();
  for (const line of readmeContent.split(/\r?\n/)) {
    const rowMatch = line.match(/^\|\s*\[(\d{4})\]\((\d{4}-[^)\s]+\.md)\)\s*\|/);
    if (!rowMatch) continue;
    const [, num, target] = rowMatch;
    if (!target.startsWith(`${num}-`)) {
      errors.push(`${readmePath}: ADR link label [${num}] does not match target ${target}`);
    }
    if (!exists(path.join("docs/adr", target))) {
      errors.push(`${readmePath}: indexed ADR file does not exist: docs/adr/${target}`);
    }
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 4) {
      errors.push(`${readmePath}: ADR row [${num}] must have 4 columns (ADR | 标题 | 影响规范 | 状态)`);
      continue;
    }
    const affectedSpecs = parseSpecCodeList(cells[2], `${readmePath} [ADR ${num}]`);
    const indexStatus = cells[3];
    indexedRows.set(target, { num, target, affectedSpecs, indexStatus });
  }

  const expectedSpecAdrs = Object.fromEntries(Object.keys(SPEC_PAGES).map((code) => [code, new Set()]));
  const baselineRecordedAdrs = parseBaselineVersionHistoryAdrs();

  for (const file of adrFiles) {
    const row = indexedRows.get(file);
    if (!row) {
      errors.push(`ADR file docs/adr/${file} is not registered in ${readmePath}`);
    }
    const content = readText(path.join("docs/adr", file));
    const num = file.slice(0, 4);
    if (!new RegExp(`^# ADR ${num}:`, "m").test(content)) {
      errors.push(`docs/adr/${file}: missing H1 matching "# ADR ${num}: <标题>"`);
    }
    const statusMatch = content.match(/^-\s*状态[：:]\s*(.+)$/m);
    let status = "";
    if (!statusMatch) {
      errors.push(`docs/adr/${file}: missing "- 状态：..." metadata line`);
    } else {
      status = statusMatch[1].trim();
      const validStatus =
        status === "Proposed" ||
        status === "Accepted" ||
        status === "Rejected" ||
        /^Superseded by \d{4}$/.test(status);
      if (!validStatus) {
        errors.push(`docs/adr/${file}: invalid ADR status "${status}"`);
      }
      if (row && row.indexStatus !== status) {
        errors.push(`${readmePath}: status "${row.indexStatus}" for ADR ${num} does not match file status "${status}"`);
      }
    }

    const fileSpecsMatch = content.match(/^-\s*影响规范[：:]\s*(.+)$/m);
    if (fileSpecsMatch && row) {
      const fileSpecs = parseSpecCodeList(fileSpecsMatch[1], `docs/adr/${file}`);
      if (fileSpecs.join(",") !== row.affectedSpecs.join(",")) {
        errors.push(
          `docs/adr/${file}: "- 影响规范" (${fileSpecs.join(", ") || "—"}) does not match ${readmePath} (${row.affectedSpecs.join(", ") || "—"})`
        );
      }
    }

    if (status === "Accepted" && row) {
      for (const specCode of row.affectedSpecs) {
        expectedSpecAdrs[specCode].add(num);
      }
    }

    if ((status === "Accepted" || status === "Rejected") && !baselineRecordedAdrs.has(num)) {
      errors.push(`docs/spec/00-baseline.md: ${status} ADR ${num} is not recorded in "## 版本历史"`);
    }
  }

  // Verify bidirectional consistency between ADR "影响规范" and each spec page's "适用 ADR"
  for (const [specCode, specPath] of Object.entries(SPEC_PAGES)) {
    if (!exists(specPath)) {
      errors.push(`Missing spec page: ${specPath}`);
      continue;
    }
    const content = readText(specPath);
    const applicableLine = content.split(/\r?\n/).find((line) => /^适用 ADR[：:]/.test(line.trim()));
    if (!applicableLine) {
      errors.push(`${specPath}: missing "适用 ADR：..." header line`);
      continue;
    }
    const listedAdrs = new Set();
    for (const match of applicableLine.matchAll(/\[(\d{4})\]\(\.\.\/adr\/\d{4}-[^)\s]+\.md\)/g)) {
      listedAdrs.add(match[1]);
    }
    const expected = expectedSpecAdrs[specCode];
    for (const num of [...expected].sort()) {
      if (!listedAdrs.has(num)) {
        errors.push(`${specPath}: missing applicable ADR [${num}] (declared in ${readmePath} 影响规范)`);
      }
    }
    for (const num of [...listedAdrs].sort()) {
      if (!expected.has(num)) {
        errors.push(`${specPath}: lists ADR [${num}] in "适用 ADR", but ${readmePath} does not mark it Accepted for spec ${specCode}`);
      }
    }
  }
}

// 2. Check Plans index consistency and status values
function checkPlans() {
  const plansDir = path.join(rootDir, "docs/plans");
  const readmePath = "docs/plans/README.md";
  if (!exists(readmePath)) {
    errors.push(`Missing plans index: ${readmePath}`);
    return;
  }

  const planFiles = fs
    .readdirSync(plansDir)
    .filter((name) => /^\d{3}-.+\.md$/.test(name))
    .sort();

  const readmeContent = readText(readmePath);
  const indexedFiles = new Set();

  for (const line of readmeContent.split(/\r?\n/)) {
    const rowMatch = line.match(/^\|\s*\[(\d{3})\]\((\d{3}-[^)\s]+\.md)\)\s*\|/);
    if (!rowMatch) continue;
    const [, num, target] = rowMatch;
    if (!target.startsWith(`${num}-`)) {
      errors.push(`${readmePath}: plan link label [${num}] does not match target ${target}`);
    }
    indexedFiles.add(target);
    if (!exists(path.join("docs/plans", target))) {
      errors.push(`${readmePath}: indexed plan file does not exist: docs/plans/${target}`);
    }
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const status = cells[cells.length - 1] ?? "";
    const validStatus =
      status === "TODO" ||
      status === "IN PROGRESS" ||
      status === "DONE" ||
      status === "DONE (manual run pending)" ||
      status === "WITHDRAWN" ||
      /^BLOCKED:\s*.+$/.test(status) ||
      /^SUPERSEDED BY \d{3}$/.test(status);
    if (!validStatus) {
      errors.push(`${readmePath}: invalid status "${status}" for plan ${target}`);
    }
  }

  for (const file of planFiles) {
    if (!indexedFiles.has(file)) {
      errors.push(`Plan file docs/plans/${file} is not registered in ${readmePath}`);
    }
  }
}

// 3. Check E2E scenario table test paths in docs/spec/04-delivery.md
function checkDeliveryE2ePaths() {
  const deliveryPath = "docs/spec/04-delivery.md";
  if (!exists(deliveryPath)) {
    errors.push(`Missing delivery spec: ${deliveryPath}`);
    return;
  }
  const content = readText(deliveryPath);
  for (const line of content.split(/\r?\n/)) {
    if (!line.startsWith("| `E2E-")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const scenarioId = cells[0]?.replace(/`/g, "") ?? "unknown";
    const fileCell = cells[3] ?? "";
    const fileMatch = fileCell.match(/`([^`]+)`/);
    if (!fileMatch) {
      errors.push(`${deliveryPath}: E2E scenario ${scenarioId} is missing a test file path`);
      continue;
    }
    const testRelPath = fileMatch[1];
    if (!exists(testRelPath)) {
      errors.push(`${deliveryPath}: E2E scenario ${scenarioId} references missing test file: ${testRelPath}`);
    }
  }
}

// 4. Check single H1 and relative links across docs/ and root governance docs
function checkMarkdownStructureAndLinks() {
  const mdFiles = [
    ...listMarkdownFiles("docs"),
    ...["README.md", "AGENTS.md"].filter((file) => exists(file)),
  ];

  for (const relPath of mdFiles) {
    const normalized = relPath.replace(/\\/g, "/");
    const isTemplate = path.basename(normalized) === "TEMPLATE.md";
    const raw = readText(normalized);
    const cleaned = stripFencedCodeBlocks(raw);

    if (!isTemplate) {
      const h1Lines = cleaned.split(/\r?\n/).filter((line) => /^#\s+\S/.test(line));
      if (h1Lines.length !== 1) {
        errors.push(`${normalized}: expected exactly 1 H1 heading, found ${h1Lines.length}`);
      }
    }

    // Check markdown links (excluding external URLs, anchors, mailto, and template placeholders)
    const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const match of cleaned.matchAll(linkPattern)) {
      const rawTarget = match[1];
      if (
        rawTarget.startsWith("http://") ||
        rawTarget.startsWith("https://") ||
        rawTarget.startsWith("mailto:") ||
        rawTarget.startsWith("#") ||
        rawTarget.includes("<") ||
        rawTarget.includes(">")
      ) {
        continue;
      }
      if (isTemplate && (rawTarget.includes("NNN") || rawTarget.includes("XXXX"))) {
        continue;
      }
      const targetWithoutAnchor = rawTarget.split("#")[0].split("?")[0];
      if (!targetWithoutAnchor) continue;
      const resolved = path.resolve(path.dirname(path.join(rootDir, normalized)), targetWithoutAnchor);
      if (!fs.existsSync(resolved)) {
        errors.push(`${normalized}: broken relative link "${rawTarget}"`);
      }
    }
  }
}

// 5. Check required .github governance files exist
function checkGithubFiles() {
  const required = [
    ".github/ISSUE_TEMPLATE/config.yml",
    ".github/ISSUE_TEMPLATE/bug.yml",
    ".github/ISSUE_TEMPLATE/feature.yml",
    ".github/pull_request_template.md",
    ".github/workflows/ci.yml",
    ".github/workflows/pr-check.yml",
  ];
  for (const file of required) {
    if (!exists(file)) {
      errors.push(`Missing required GitHub governance file: ${file}`);
    }
  }
}

checkAdrs();
checkPlans();
checkDeliveryE2ePaths();
checkMarkdownStructureAndLinks();
checkGithubFiles();

if (errors.length > 0) {
  console.error("Docs and governance check failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("Docs and governance check passed.");
