import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalKey, duplicateReport, lookupName, looseKey, suspiciousReasons } from '../build/names.js';

let nextId = 1;
const food = (name, extra = {}) => ({ id: nextId++, name, ...extra });

test('looseKey ignores case, spacing and trailing punctuation', () => {
  assert.equal(looseKey('  Parmesan  Cheese, '), 'parmesan cheese');
  assert.equal(looseKey('garlic'), looseKey('Garlic'));
});

test('canonicalKey folds plurals, word order and nonfat/percent spellings', () => {
  assert.equal(canonicalKey('Onion red'), canonicalKey('red onions'));
  assert.equal(canonicalKey('Milk Nonfat'), canonicalKey('fat-free milk'));
  assert.equal(canonicalKey('2 percent milk'), canonicalKey('2% Milk'));
  assert.notEqual(canonicalKey('red onion'), canonicalKey('red pepper'));
});

test('lookupName separates exact from near matches', () => {
  const foods = [food('Garlic'), food('Garlic Powder'), food('Tomato', { plural_name: 'Tomatoes' }), food('Butter')];
  const garlic = lookupName('garlic', foods);
  assert.deepEqual(garlic.exact.map(f => f.name), ['Garlic']);
  assert.deepEqual(garlic.near.map(f => f.name), ['Garlic Powder']);
  assert.deepEqual(lookupName('tomatoes', foods).exact.map(f => f.name), ['Tomato']);
  const none = lookupName('quinoa', foods);
  assert.equal(none.exact.length, 0);
  assert.equal(none.near.length, 0);
});

test('suspiciousReasons flags parser accidents only', () => {
  assert.ok(suspiciousReasons('1 teaspoon red pepper flakes').includes('starts with an amount'));
  assert.ok(suspiciousReasons('basil pesto,').includes('trailing punctuation'));
  assert.ok(suspiciousReasons('Broccoli and pretzels to serve').includes('contains a serving instruction'));
  assert.deepEqual(suspiciousReasons('Chicken Bone Broth'), []);
});

test('duplicateReport finds the duplicates from the real catalogue', () => {
  const foods = [
    food('Parmesan Cheese'), food('parmesan cheese,'),
    food('Onion red'), food('red onion'),
    food('Milk Nonfat'), food('fat-free milk'),
    food('Cottage Cheese (2 percent fat)'), food('2% cottage cheese'),
    food('Butter'), food('Olive Oil'), food('Red Pepper'),
  ];
  const report = duplicateReport(foods);
  const groups = report.duplicate_groups.map(g => g.foods.map(f => f.name).sort().join(' | '));
  assert.ok(groups.includes('Parmesan Cheese | parmesan cheese,'));
  assert.ok(groups.includes('Onion red | red onion'));
  assert.ok(groups.includes('Milk Nonfat | fat-free milk'));
  assert.ok(groups.includes('2% cottage cheese | Cottage Cheese (2 percent fat)'));
  assert.equal(report.duplicate_groups.length, 4, JSON.stringify(report.duplicate_groups));
  assert.deepEqual(report.suspicious.map(f => f.name), ['parmesan cheese,']);
});
