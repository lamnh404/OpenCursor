/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// The sidebar tab label is the static view-container title from package.json,
// which VS Code cannot change at runtime. It points at a package.nls.json key,
// so stamping the version and commit there at build time labels the tab.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function commitHash() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

function buildLabel() {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const hash = commitHash();
  return `OpenCursor v${version}${hash ? ` (${hash})` : ''}`;
}

function writeBuildInfo() {
  const label = buildLabel();
  const nls = { 'ocursor.viewContainer.title': label };
  fs.writeFileSync(path.join(root, 'package.nls.json'), JSON.stringify(nls, null, '\t') + '\n');
  return label;
}

module.exports = { writeBuildInfo, buildLabel };

if (require.main === module) console.log(writeBuildInfo());
