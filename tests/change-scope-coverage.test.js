'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { classifyChangedFiles } = require('../scripts/lib/change-scope');

const ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = 'tests/fixtures/change-scope-unmapped-baseline.json';
const BASELINE_FILE = path.join(ROOT, BASELINE_PATH);

function trackedAutomationFiles() {
  const result = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ls-files zakończył się kodem ${result.status}: ${result.stderr || ''}`);
  return result.stdout.split('\0').filter(Boolean).filter((file) => (
    /^(?:scripts|tests|\.githooks|\.github\/workflows)\//.test(file)
    && !file.split('/').includes('__pycache__')
  ));
}

function readBaseline() {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  assert.ok(Array.isArray(baseline), 'Baseline musi być tablicą ścieżek.');
  assert.deepEqual(baseline, [...new Set(baseline)].sort(), 'Baseline musi być posortowany i bez duplikatów.');
  return baseline;
}

function baselineAt(revision) {
  const result = spawnSync('git', ['show', `${revision}:${BASELINE_PATH}`], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) return null;
  return JSON.parse(result.stdout);
}

test('każdy śledzony skrypt, test i workflow ma zakres albo jawny wpis w baseline', () => {
  const baseline = new Set(readBaseline());
  for (const file of trackedAutomationFiles()) {
    const classification = classifyChangedFiles([file]);
    if (classification.blocked) {
      assert.ok(baseline.has(file), `Dopisz ${file} do MODULES w scripts/lib/change-scope.js (pliki + testy regresji)`);
    }
  }
});

test('baseline zawiera wyłącznie istniejące, nadal nieznane pliki z objętych katalogów', () => {
  const baseline = readBaseline();
  const headBaseline = baselineAt('HEAD');
  const previousBaseline = headBaseline && JSON.stringify(headBaseline) === JSON.stringify(baseline)
    ? (baselineAt('HEAD^') || headBaseline)
    : headBaseline;
  if (previousBaseline) {
    const previous = new Set(previousBaseline);
    for (const file of baseline) assert.ok(previous.has(file), `Baseline może tylko maleć; nowy wpis: ${file}`);
  } else {
    assert.equal(baseline.length, 206, 'Pierwszy baseline musi zawierać dokładnie 206 aktualnych wyjątków.');
  }

  const scanned = new Set(trackedAutomationFiles());
  for (const file of baseline) {
    assert.ok(scanned.has(file), `Baseline zawiera plik poza skanowanymi katalogami albo nieśledzony: ${file}`);
    assert.ok(fs.existsSync(path.join(ROOT, file)), `Baseline wskazuje nieistniejący plik: ${file}`);
    assert.ok(classifyChangedFiles([file]).blocked, `Baseline zawiera już sklasyfikowany plik: ${file}`);
  }
});
