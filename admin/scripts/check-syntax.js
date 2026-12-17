const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const failures = [];
let checked = 0;

function checkSource(filename, source) {
  checked += 1;
  try {
    new vm.Script(source, { filename });
  } catch (error) {
    failures.push(`${path.relative(root, filename)}: ${error.message}`);
  }
}

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(filename);
    } else if (entry.name.endsWith('.js')) {
      checkSource(filename, fs.readFileSync(filename, 'utf8'));
    }
  }
}

walk(path.join(root, 'api'));

const htmlFile = path.join(root, 'index.html');
const html = fs.readFileSync(htmlFile, 'utf8');
const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
let match;
let scriptIndex = 0;
while ((match = scriptPattern.exec(html))) {
  scriptIndex += 1;
  if (/\bsrc\s*=/.test(match[1]) || !match[2].trim()) continue;
  checkSource(`${htmlFile}#script${scriptIndex}`, match[2]);
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Syntax check passed (${checked} scripts).`);
}
