'use strict';

const { createHash } = require('node:crypto');
const { readFileSync, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

const root = process.argv[2] ?? '.homeybuild';
const digest = createHash('sha256');

function addFiles(directory, relativePath = '') {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const relative = relativePath + name;
    if (statSync(path).isDirectory()) {
      addFiles(path, relative + '/');
    } else {
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
      digest.update(`${relative}\0${sha256}\n`);
    }
  }
}

addFiles(root);
console.log(digest.digest('hex'));
