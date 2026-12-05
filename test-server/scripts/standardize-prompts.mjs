import { createStandardizeContext } from './standardize/helpers.mjs';
import { standardizeUsabilityPrompts } from './standardize/usability.mjs';
import { standardizeStandardPrompts } from './standardize/standard.mjs';
import { standardizeCodemodePrompts } from './standardize/codemode.mjs';

const isCheckMode = process.argv.includes('--check');
const ctx = createStandardizeContext(isCheckMode);

standardizeUsabilityPrompts(ctx);
standardizeStandardPrompts(ctx);
standardizeCodemodePrompts(ctx);

if (isCheckMode) {
  if (ctx.driftedFiles.length > 0) {
    console.error('Standardize check failed — drifted files:');
    for (const df of ctx.driftedFiles) {
      console.error(`  - ${df}`);
    }
    process.exit(1);
  }
  console.log('All test prompt files match standardize-prompts.mjs.');
} else {
  if (ctx.missingHeaderFiles.length > 0) {
    console.error('Standardize failed — files missing **Prerequisites:** ... --- header:');
    for (const mf of ctx.missingHeaderFiles) {
      console.error(`  - ${mf}`);
    }
    process.exit(1);
  }
  console.log(`Standardized ${ctx.updated} test prompt files based on tool-map.json.`);
}
