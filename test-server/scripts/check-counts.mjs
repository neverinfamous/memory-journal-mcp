import fs from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { buildReverseMap } from './standardize/helpers.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const usabilityDir = join(scriptDir, '..', 'usability');
const reverseMap = buildReverseMap();

const usabilityFiles = Object.keys(reverseMap).filter(f => f.startsWith('test-usability-'));

const counts = usabilityFiles.map(f => ({ file: f, count: reverseMap[f].length })).sort((a, b) => b.count - a.count);

console.log("Usability file tool counts:");
let hasViolations = false;
for (const {file, count} of counts) {
    if (count === 0 || count > 5) {
        console.log(`${file}: ${count} tools (expected 1..5)`);
        hasViolations = true;
    }
}

const TOOL_HEADERS = [
    'Use the following tools in this test pass:',
    'Use direct tool calls to interact with tools that accept workspace contextualization in this test pass:',
];
const onDiskUsability = fs.readdirSync(usabilityDir).filter(f => f.startsWith('test-') && f.endsWith('.md'));
for (const file of onDiskUsability) {
    if (!Object.hasOwn(reverseMap, file)) {
        console.error(`${file}: missing from tool-map.json`);
        hasViolations = true;
    }
    const lines = fs.readFileSync(join(usabilityDir, file), 'utf8').split(/\r?\n/);
    const headerIdx = lines.findIndex(line => TOOL_HEADERS.some(h => line.includes(h)));
    if (headerIdx === -1) {
        console.error(`${file}: missing usability tool-list header`);
        hasViolations = true;
        continue;
    }
    const toolLine = lines.slice(headerIdx + 1).find(line => line.trim() !== '');
    const tools = toolLine ? (toolLine.match(/`([^`]+)`/g) ?? []) : [];
    if (tools.length === 0 || tools.length > 5) {
        console.error(`${file}: on-disk tool count violation (${tools.length} tools; expected 1..5)`);
        hasViolations = true;
    }
}

if (!hasViolations) {
    console.log(`All ${counts.length} usability files within 1..5 tools (max=${counts[0]?.count ?? 0}).`);
}

if (hasViolations) {
    process.exit(1);
}
