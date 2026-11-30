// End-to-end tests: the built MCP server, spoken to over stdio, against the
// in-memory Tandoor in mock-tandoor.mjs. No real Tandoor instance is touched.

import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createMockTandoor } from './mock-tandoor.mjs';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js');

let mock;
let child;
let buffer = '';
let nextRequestId = 1;
const pending = new Map();

function send(method, params) {
  const id = nextRequestId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

// Resolves with the tool's text; rejects with the JSON-RPC error message.
async function call(name, args = {}) {
  const result = await send('tools/call', { name, arguments: args });
  return result.content[0].text;
}

before(async () => {
  mock = createMockTandoor();
  const url = await mock.listen();
  child = spawn('node', [serverPath], {
    env: { ...process.env, TANDOOR_URL: url, TANDOOR_API_TOKEN: 'test-token' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdout.on('data', (data) => {
    buffer += data.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result);
    }
  });
  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
});

after(async () => {
  child.kill();
  await mock.close();
});

let garlic, cheese, broth, gram, tbsp;
beforeEach(() => {
  const s = mock.state;
  s.foods.length = s.units.length = s.keywords.length = s.propertyTypes.length = s.recipes.length = s.requests.length = 0;
  garlic = mock.addFood('Garlic');
  cheese = mock.addFood('Parmesan Cheese');
  broth = mock.addFood('chicken bone broth');
  gram = mock.addUnit('g');
  tbsp = mock.addUnit('tbsp');
});

const foodNames = () => mock.state.foods.map(f => f.name).sort();
const unitNames = () => mock.state.units.map(u => u.name).sort();

test('every tool is listed exactly once', async () => {
  const { tools } = await send('tools/list', {});
  const names = tools.map(t => t.name);
  assert.equal(new Set(names).size, names.length, 'duplicate tool names');
  for (const expected of [
    'create_tandoor_recipe', 'update_recipe_steps', 'parse_ingredients', 'get_recipes', 'get_recipe_details',
    'get_foods', 'get_units', 'get_keywords', 'find_food', 'find_duplicate_foods', 'merge_unit', 'delete_unit',
    'delete_food', 'set_recipe_properties', 'merge_food', 'set_recipe_image', 'update_recipe',
  ]) assert.ok(names.includes(expected), `missing ${expected}`);
});

test('create with steps: named steps, headers, remapping, keywords, times, nutrition', async () => {
  const dinner = mock.addKeyword('Dinner');
  const text = await call('create_tandoor_recipe', {
    name: 'Layered Soup',
    servings: 4,
    working_time: 15,
    waiting_time: 30,
    source_url: 'https://example.com/soup.pdf',
    keywords: [dinner.id, 'dinner', 'High Protein'],
    calories: 410, protein: 38, carbs: 22, fat: 14,
    steps: [
      { name: 'Broth', instruction: 'Simmer.', time: 20, ingredients: ['900 g chicken bone broth, 32 oz', '2 tbsp garlic'] },
      { name: 'Top', instruction: 'Serve.', ingredients: ['TOPPING:', '30 g parmesan cheese,', { food: 'GARLIC', amount: 1, note: 'minced' }] },
    ],
  });

  assert.match(text, /with 2 step\(s\) and 5 ingredient row\(s\)/);
  assert.match(text, /food "garlic" → existing "Garlic"/);
  assert.match(text, /food "parmesan cheese," → existing "Parmesan Cheese"/);
  assert.doesNotMatch(text, /New foods created/);

  // The parser's case-variant junk was removed again.
  assert.deepEqual(foodNames(), ['Garlic', 'Parmesan Cheese', 'chicken bone broth']);
  assert.deepEqual(unitNames(), ['g', 'tbsp']);

  const recipe = mock.state.recipes[0];
  assert.equal(recipe.internal, true);
  assert.equal(recipe.source_url, 'https://example.com/soup.pdf');
  assert.equal(recipe.working_time, 15);
  assert.deepEqual(recipe.keywords.map(k => k.name), ['Dinner', 'Dinner', 'High Protein']);
  assert.deepEqual(recipe.steps.map(s => [s.name, s.time, s.order]), [['Broth', 20, 0], ['Top', 0, 1]]);

  const [first, second] = recipe.steps;
  assert.deepEqual(first.ingredients.map(i => [i.amount, i.unit?.name, i.food.id, i.note]), [
    [900, 'g', broth.id, '32 oz'],
    [2, 'tbsp', garlic.id, ''],
  ]);
  assert.deepEqual(second.ingredients[0], { ...second.ingredients[0], is_header: true, note: 'TOPPING', food: null, unit: null });
  assert.equal(second.ingredients[1].food.id, cheese.id);
  assert.deepEqual([second.ingredients[2].food.id, second.ingredients[2].unit, second.ingredients[2].note], [garlic.id, null, 'minced']);
  assert.deepEqual(second.ingredients.map(i => i.order), [0, 1, 2]);

  assert.deepEqual(
    recipe.properties.map(p => [p.property_type.name, p.property_amount]),
    [['Calories', 410], ['Protein', 38], ['Carbohydrates', 22], ['Fat', 14]],
  );
});

test('create with the legacy single-step blocks still works', async () => {
  const text = await call('create_tandoor_recipe', {
    name: 'Plain', ingredients_block: '2 tbsp Garlic\n\n5 g saffron', instructions_block: 'Mix.',
  });
  assert.match(text, /with 1 step\(s\) and 2 ingredient row\(s\)/);
  assert.match(text, /New foods created: "saffron"/);
  assert.equal(mock.state.recipes[0].steps[0].instruction, 'Mix.');
  assert.ok(foodNames().includes('saffron'));
});

test('create rejects ambiguous or missing step input before touching Tandoor', async () => {
  await assert.rejects(call('create_tandoor_recipe', { name: 'X' }), /either steps, or both/);
  await assert.rejects(
    call('create_tandoor_recipe', { name: 'X', steps: [{ instruction: 'a' }], ingredients_block: 'a', instructions_block: 'b' }),
    /either steps, or both/,
  );
  assert.equal(mock.state.requests.length, 0);
});

test('allow_new: false refuses and rolls back new foods and units', async () => {
  await assert.rejects(
    call('create_tandoor_recipe', {
      name: 'Strict', allow_new: false,
      steps: [{ instruction: 'x', ingredients: ['2 tbsp Garlic', '1 to basil pesto,'] }],
    }),
    /would create new food\(s\): "basil pesto,"; new unit\(s\): "to"/,
  );
  assert.deepEqual(foodNames(), ['Garlic', 'Parmesan Cheese', 'chicken bone broth']);
  assert.deepEqual(unitNames(), ['g', 'tbsp']);
  assert.equal(mock.state.recipes.length, 0);
});

test('invalid pre-split entries are rejected before the parser can create anything', async () => {
  await assert.rejects(call('create_tandoor_recipe', {
    name: 'Broken', steps: [{ instruction: 'x', ingredients: ['5 g saffron', { food: 'Garlic', unit: 999999 }] }],
  }), /no unit with ID 999999/);
  assert.ok(!foodNames().includes('saffron'));
  assert.ok(!mock.state.requests.some(r => r.startsWith('POST')));
});

test('a failed recipe write removes the foods and units its parse created', async () => {
  await assert.rejects(call('create_tandoor_recipe', {
    name: '__reject__', ingredients_block: '5 pinch saffron\n2 tbsp Garlic', instructions_block: 'x',
  }), /Failed to create recipe "__reject__"[\s\S]*rejected by mock/);
  assert.deepEqual(foodNames(), ['Garlic', 'Parmesan Cheese', 'chicken bone broth']);
  assert.deepEqual(unitNames(), ['g', 'tbsp']);
});

test('an image failure after create is reported without losing the recipe', async () => {
  const text = await call('create_tandoor_recipe', {
    name: 'Pictured', ingredients_block: '2 tbsp Garlic', instructions_block: 'x', image_path: '/nonexistent/picture.jpg',
  });
  assert.match(text, /Successfully created recipe "Pictured"/);
  assert.match(text, /Warning: the recipe was created but the image was not set: .*Could not read image file/);
  assert.equal(mock.state.recipes.length, 1);
});

test('parse_ingredients dry run reports and leaves nothing behind', async () => {
  const result = JSON.parse(await call('parse_ingredients', {
    lines: ['2 tbsp garlic', '1 to basil pesto,', 'SAUCE:', '30 g Parmesan Cheese, grated'],
  }));
  assert.equal(result.dry_run, true);
  assert.deepEqual(result.new_foods, ['basil pesto,']);
  assert.deepEqual(result.new_units, ['to']);
  assert.equal(result.matched_to_existing.length, 1);

  const [a, b, header, d] = result.ingredients;
  assert.deepEqual(a.food, { id: garlic.id, name: 'Garlic' });
  assert.deepEqual(b.food, { name: 'basil pesto,', new: true });
  assert.deepEqual(b.unit, { name: 'to', new: true });
  assert.ok(b.flags.includes('new unit') && b.flags.includes('food name trailing punctuation'));
  assert.equal(header.is_header, true);
  assert.deepEqual([d.amount, d.unit.id, d.food.id, d.note], [30, gram.id, cheese.id, 'grated']);

  assert.deepEqual(foodNames(), ['Garlic', 'Parmesan Cheese', 'chicken bone broth']);
  assert.deepEqual(unitNames(), ['g', 'tbsp']);
});

test('parse_ingredients with dry_run: false keeps genuinely new records only', async () => {
  const result = JSON.parse(await call('parse_ingredients', { lines: ['5 g saffron', '2 tbsp garlic'], dry_run: false }));
  assert.deepEqual(result.new_foods, ['saffron']);
  assert.equal(typeof result.ingredients[0].food.id, 'number');
  assert.deepEqual(foodNames(), ['Garlic', 'Parmesan Cheese', 'chicken bone broth', 'saffron']);
});

test('update_recipe_steps replaces steps and leaves the rest alone', async () => {
  await call('create_tandoor_recipe', {
    name: 'Rework', source_url: 'https://example.com/a', ingredients_block: '2 tbsp Garlic', instructions_block: 'Old.',
  });
  const recipe = mock.state.recipes[0];
  const text = await call('update_recipe_steps', {
    recipe_id: recipe.id,
    steps: [
      { name: 'One', instruction: 'First.', ingredients: ['900 g chicken bone broth'] },
      { name: 'Two', instruction: 'Second.', ingredients: [] },
      { instruction: 'Third.' },
    ],
  });
  assert.match(text, /1 step\(s\) before, 3 now, 1 ingredient row\(s\)/);
  assert.deepEqual(recipe.steps.map(s => s.name), ['One', 'Two', '']);
  assert.equal(recipe.steps[0].ingredients[0].food.id, broth.id);
  assert.equal(recipe.source_url, 'https://example.com/a');
  assert.equal(recipe.name, 'Rework');

  await assert.rejects(call('update_recipe_steps', { recipe_id: 1, steps: [{ instruction: 'x' }] }), /Recipe with ID 1 not found/);
});

test('get_foods pages, reports totals and can fetch everything', async () => {
  for (let i = 0; i < 437; i++) mock.addFood(`Food ${String(i).padStart(3, '0')}`);
  const first = await call('get_foods');
  assert.match(first, /440 total; showing 50, page 1 of 9/);
  assert.match(first, /call again with page: 2, or all: true/);

  const last = await call('get_foods', { page: 3, page_size: 200 });
  assert.match(last, /440 total; showing 40, page 3 of 3/);
  assert.doesNotMatch(last, /More results/);

  const all = await call('get_foods', { all: true });
  assert.match(all, /Found Foods \(all 440\)/);
  assert.equal(all.split('\n').length, 441);

  assert.match(await call('get_units', { all: true }), /Found Units \(all 2\)/);
  assert.equal(await call('get_keywords'), 'No keywords found.');
});

test('find_food answers many names in one call', async () => {
  const result = JSON.parse(await call('find_food', { names: ['garlic', 'parmesan', 'quinoa'] }));
  const [g, p, q] = result.results;
  assert.deepEqual(g.exact, [{ id: garlic.id, name: 'Garlic' }]);
  assert.equal(p.exact.length, 0);
  assert.equal(p.near[0].name, 'Parmesan Cheese');
  assert.deepEqual([q.exact.length, q.near.length], [0, 0]);
  assert.equal(mock.state.requests.filter(r => r.startsWith('GET /api/food/')).length, 1);
  await assert.rejects(call('find_food', {}), /Provide name or names/);
});

test('find_duplicate_foods groups variants and carries recipe counts', async () => {
  mock.addFood('parmesan cheese,');
  mock.addFood('1 teaspoon red pepper flakes');
  await call('create_tandoor_recipe', { name: 'Uses cheese', ingredients_block: '30 g Parmesan Cheese', instructions_block: 'x' });
  const report = JSON.parse(await call('find_duplicate_foods'));
  assert.equal(report.duplicate_groups.length, 1);
  const group = report.duplicate_groups[0].foods;
  assert.deepEqual(group.map(f => [f.name, f.numrecipe]), [['Parmesan Cheese', 1], ['parmesan cheese,', 0]]);
  assert.deepEqual(report.suspicious.map(f => f.name).sort(), ['1 teaspoon red pepper flakes', 'parmesan cheese,']);
});

test('compact recipe details are a fraction of the full payload', async () => {
  await call('create_tandoor_recipe', {
    name: 'Compact', steps: [{ name: 'S', instruction: 'Do.', ingredients: ['SAUCE:', '2 tbsp Garlic, minced'] }], calories: 100,
  });
  const recipeId = mock.state.recipes[0].id;
  const compact = JSON.parse(await call('get_recipe_details', { recipe_id: recipeId, compact: true }));
  assert.deepEqual(compact.steps[0].ingredients, [
    { id: compact.steps[0].ingredients[0].id, header: 'SAUCE' },
    { id: compact.steps[0].ingredients[1].id, amount: 2, unit: { id: tbsp.id, name: 'tbsp' }, food: { id: garlic.id, name: 'Garlic' }, note: 'minced' },
  ]);
  assert.deepEqual(compact.properties_per_serving, [{ name: 'Calories', amount: 100, unit: 'kcal' }]);
  const full = JSON.parse(await call('get_recipe_details', { recipe_id: recipeId }));
  assert.equal(full.steps[0].ingredients[1].original_text, '2 tbsp Garlic, minced');
  await assert.rejects(call('get_recipe_details', { recipe_id: 5 }), /Recipe with ID 5 not found/);
});

test('get_recipes: paging, exact name and source_url', async () => {
  for (let i = 0; i < 12; i++) {
    await call('create_tandoor_recipe', {
      name: i === 3 ? 'Chili' : `Chili variation ${i}`, source_url: `https://example.com/${i}.pdf`,
      ingredients_block: '2 tbsp Garlic', instructions_block: 'x',
    });
  }
  const page2 = await call('get_recipes', { limit: 5, page: 2 });
  assert.match(page2, /Found 12 recipes \(showing 5; page 2 of 3\)/);
  assert.match(page2, /call again with page: 3/);

  const exact = await call('get_recipes', { name_exact: 'chili' });
  assert.match(exact, /^1 recipe\(s\) match name "chili" exactly \(scanned 12/);
  assert.match(exact, /- Chili\n/);

  const bySource = await call('get_recipes', { source_url: 'https://example.com/7.pdf/' });
  assert.match(bySource, /^1 recipe\(s\) match source URL https:\/\/example.com\/7.pdf exactly/);
  assert.match(bySource, /Chili variation 7\n[\s\S]*Source: https:\/\/example.com\/7.pdf/);

  assert.match(await call('get_recipes', { source_url: 'https://example.com/nope' }), /^No recipes match/);
  assert.equal(await call('get_recipes', { query: 'zzz' }), 'No recipes found matching the criteria.');
});

test('merge_unit repoints ingredients; delete tools refuse records in use', async () => {
  const tablespoons = mock.addUnit('tablespoons');
  const junk = mock.addFood('basil pesto,');
  const to = mock.addUnit('to');
  await call('create_tandoor_recipe', { name: 'Uses', ingredients_block: '2 tablespoons Garlic', instructions_block: 'x' });

  await assert.rejects(call('delete_unit', { unit_id: tablespoons.id }), /still used by 1 recipe\(s\), e\.g\. "Uses"[\s\S]*merge_unit/);
  await assert.rejects(call('delete_food', { food_id: garlic.id }), /still used by 1 recipe\(s\)[\s\S]*merge_food/);
  assert.ok(unitNames().includes('tablespoons') && foodNames().includes('Garlic'));

  assert.match(await call('merge_unit', { unit_id: tablespoons.id, target_unit_id: tbsp.id }), /Successfully merged unit/);
  assert.equal(mock.state.recipes[0].steps[0].ingredients[0].unit.id, tbsp.id);
  assert.ok(!unitNames().includes('tablespoons'));
  await assert.rejects(call('merge_unit', { unit_id: tbsp.id, target_unit_id: tbsp.id }), /must differ/);

  assert.match(await call('delete_unit', { unit_id: to.id }), /Successfully deleted unit "to"/);
  assert.match(await call('delete_food', { food_id: junk.id }), /Successfully deleted food "basil pesto,"/);
  await assert.rejects(call('delete_food', { food_id: junk.id }), /Food with ID \d+ not found/);
});

test('set_recipe_properties updates in place and keeps other properties', async () => {
  await call('create_tandoor_recipe', { name: 'Macros', ingredients_block: '2 tbsp Garlic', instructions_block: 'x', calories: 300, other: [{ name: 'Fiber', amount: 5, unit: 'g' }] });
  const recipe = mock.state.recipes[0];
  const calorieProperty = recipe.properties.find(p => p.property_type.name === 'Calories');

  const text = await call('set_recipe_properties', { recipe_id: recipe.id, calories: 450, protein: 40 });
  assert.match(text, /Calories: 450 kcal, Fiber: 5 g, Protein: 40 g/);
  assert.equal(recipe.properties.length, 3);
  assert.equal(recipe.properties.find(p => p.property_type.name === 'Calories').id, calorieProperty.id);
  assert.equal(mock.state.propertyTypes.length, 3);

  await assert.rejects(call('set_recipe_properties', { recipe_id: recipe.id }), /at least one of/);
});
