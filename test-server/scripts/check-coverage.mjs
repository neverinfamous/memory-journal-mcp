import fs from 'fs';
import { CODEMODE_NON_PREFIX_FILES } from './standardize/helpers.mjs';

const rawSsotPath = process.argv[2] ?? process.env['SSOT_MAPPING_PATH'];
const ssotPath = typeof rawSsotPath === 'string' ? rawSsotPath.trim() : '';
if (ssotPath === '') {
  throw new Error('Provide a non-empty SSoT mapping file path as argv[2] or SSOT_MAPPING_PATH');
}
const ssot = fs.readFileSync(ssotPath, 'utf8');
const toolMap = JSON.parse(fs.readFileSync(new URL('./tool-map.json', import.meta.url), 'utf8'));

const ssotTools = new Set();
for (const line of ssot.split(/\r?\n/)) {
    if (line.startsWith('- **')) {
        const colonIdx = line.indexOf(':');
        if (colonIdx !== -1) {
            const tools = line.slice(colonIdx + 1).match(/`([^`]+)`/g);
            if (tools) {
                for (const t of tools) {
                    ssotTools.add(t.replace(/`/g, ''));
                }
            }
        }
    }
}
if (ssotTools.size === 0) {
    throw new Error(`No SSoT tools parsed from ${ssotPath}`);
}

const mapTools = new Set(Object.keys(toolMap.toolMap));

console.log('Total SSoT tools:', ssotTools.size);
console.log('Total map tools:', mapTools.size);

const missingInMap = [...ssotTools].filter(t => !mapTools.has(t));
const missingInSSoT = [...mapTools].filter(t => !ssotTools.has(t));

console.log('Missing in tool-map.json (needs to be added to tests):', missingInMap);
console.log('Extra in tool-map.json (not in SSoT):', missingInSSoT);

// Check if any tool lacks usability, standard, or codemode tests
const usabilityMissing = [];
const standardMissing = [];
const codemodeMissing = [];
for (const [tool, files] of Object.entries(toolMap.toolMap)) {
    if (tool === 'mj_execute_code') continue;
    const hasUsability = files.some(f => f.startsWith('test-usability-'));
    const hasCodemode = files.some(f => f.startsWith('test-cm-') || CODEMODE_NON_PREFIX_FILES.has(f));
    const hasStandard = files.some(f => !f.startsWith('test-usability-') && !f.startsWith('test-cm-') && !CODEMODE_NON_PREFIX_FILES.has(f));
    if (!hasUsability) {
        usabilityMissing.push(tool);
    }
    if (!hasStandard) {
        standardMissing.push(tool);
    }
    if (!hasCodemode) {
        codemodeMissing.push(tool);
    }
}
console.log('Tools missing usability test files:', usabilityMissing);
console.log('Tools missing standard test files:', standardMissing);
console.log('Tools missing codemode test files:', codemodeMissing);
if (
    missingInMap.length > 0 ||
    missingInSSoT.length > 0 ||
    usabilityMissing.length > 0 ||
    standardMissing.length > 0 ||
    codemodeMissing.length > 0
) {
    process.exit(1);
}
