// A small in-memory stand-in for the parts of Tandoor's REST API the MCP server
// uses. It deliberately reproduces the behaviours the tools have to cope with:
//   - the ingredient parser get-or-creates foods/units with a case-SENSITIVE match
//   - nested foods/units/keywords in a recipe payload are matched case-insensitively
//   - list endpoints page at 50 by default and clamp page_size (200, recipes 100)
//   - the recipe list omits source_url and steps
//   - steps sent without ids replace a recipe's steps

import http from 'node:http';

export function createMockTandoor() {
  let nextId = 1000;
  const id = () => nextId++;
  const state = {
    foods: [],
    units: [],
    keywords: [],
    propertyTypes: [],
    recipes: [],
    requests: [],
  };

  const addFood = (name, extra = {}) => { const f = { id: id(), name, plural_name: null, description: '', ...extra }; state.foods.push(f); return f; };
  const addUnit = (name, extra = {}) => { const u = { id: id(), name, plural_name: null, description: '', ...extra }; state.units.push(u); return u; };
  const addKeyword = (name) => { const k = { id: id(), name, label: name, description: '' }; state.keywords.push(k); return k; };

  const iexact = (list, name) => list.find(x => x.name.toLowerCase() === name.trim().toLowerCase());
  const exact = (list, name) => list.find(x => x.name === name || x.plural_name === name);

  function nested(list, ref, add) {
    if (ref === null || ref === undefined) return null;
    if (ref.id !== undefined) {
      const found = list.find(x => x.id === ref.id);
      if (!found) throw httpError(400, { detail: `unknown id ${ref.id}` });
      return found;
    }
    return iexact(list, ref.name) || add(ref.name.trim());
  }

  function buildSteps(steps) {
    return steps.map(step => ({
      id: id(),
      name: step.name ?? '',
      instruction: step.instruction ?? '',
      time: step.time ?? 0,
      order: step.order ?? 0,
      ingredients: (step.ingredients || []).map(ing => {
        if (!('unit' in ing)) throw httpError(400, { unit: ['This field is required.'] });
        return {
          id: id(),
          food: nested(state.foods, ing.food, addFood),
          unit: nested(state.units, ing.unit, addUnit),
          amount: ing.amount ?? 0,
          note: ing.note ?? '',
          order: ing.order ?? 0,
          is_header: ing.is_header ?? false,
          no_amount: ing.no_amount ?? false,
          original_text: ing.original_text ?? null,
        };
      }),
    }));
  }

  function buildProperties(properties) {
    return properties.map(p => ({
      id: p.id ?? id(),
      property_amount: p.property_amount,
      property_type: nested(state.propertyTypes, p.property_type, (name) => {
        const t = { id: id(), name, unit: p.property_type.unit ?? '' };
        state.propertyTypes.push(t);
        return t;
      }),
    }));
  }

  const buildKeywords = (keywords) => keywords.map(k => nested(state.keywords, k, addKeyword));

  function recipeUses(recipe, kind, wantedId) {
    return recipe.steps.some(s => s.ingredients.some(i => i[kind]?.id === wantedId));
  }

  function paginate(url, items, defaultSize, maxSize) {
    const page = Number(url.searchParams.get('page') || 1);
    const size = Math.min(maxSize, Number(url.searchParams.get('page_size') || defaultSize));
    const start = (page - 1) * size;
    if (start >= items.length && page > 1) throw httpError(404, { detail: 'Invalid page.' });
    const hasNext = start + size < items.length;
    return { count: items.length, next: hasNext ? `http://mock/?page=${page + 1}` : null, previous: null, results: items.slice(start, start + size) };
  }

  function httpError(status, body) {
    const err = new Error(`HTTP ${status}`);
    err.status = status;
    err.body = body;
    return err;
  }

  function parseLine(line) {
    // "<amount> <unit> <food>[, <note>]" or "<food>[, <note>]"
    const withAmount = line.match(/^(\d+(?:\.\d+)?)\s+(\S+)\s+(.+?)(?:,\s+(.+))?$/);
    const bare = line.match(/^(.+?)(?:,\s+(.+))?$/);
    const amount = withAmount ? Number(withAmount[1]) : 0;
    const unitName = withAmount ? withAmount[2] : null;
    const foodName = withAmount ? withAmount[3] : bare[1];
    const note = (withAmount ? withAmount[4] : bare[2]) || '';
    // Case-sensitive get-or-create, exactly like Tandoor's IngredientParser.
    const unit = unitName ? (exact(state.units, unitName) || addUnit(unitName)) : null;
    const food = exact(state.foods, foodName) || addFood(foodName);
    const slim = (r) => (r ? { id: r.id, name: r.name, plural_name: r.plural_name } : null);
    return { food: slim(food), unit: slim(unit), amount, note, original_text: line };
  }

  function namedList(url, list, kind) {
    let items = [...list].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    const query = url.searchParams.get('query');
    if (query) items = items.filter(x => x.name.toLowerCase().includes(query.toLowerCase()));
    if (url.searchParams.get('extended')) {
      items = items.map(x => ({ ...x, numrecipe: state.recipes.filter(r => recipeUses(r, kind, x.id)).length }));
    }
    return paginate(url, items, 50, 200);
  }

  function namedDetail(method, list, kind, itemId, rest, body) {
    const index = list.findIndex(x => x.id === itemId);
    if (index === -1) throw httpError(404, { detail: 'Not found.' });
    if (rest[0] === 'merge') {
      const target = list.find(x => x.id === Number(rest[1]));
      if (!target) throw httpError(404, { detail: 'Not found.' });
      for (const r of state.recipes) for (const s of r.steps) for (const i of s.ingredients) if (i[kind]?.id === itemId) i[kind] = target;
      list.splice(index, 1);
      return { msg: 'merged' };
    }
    if (method === 'GET') return list[index];
    if (method === 'PATCH') return Object.assign(list[index], body);
    if (method === 'DELETE') { list.splice(index, 1); return null; }
    throw httpError(405, {});
  }

  function route(method, url, body) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'food', '12', ...]
    const [, resource, rawId, ...rest] = parts;
    const itemId = rawId !== undefined ? Number(rawId) : undefined;

    if (resource === 'ingredient-parser' && method === 'POST') {
      return { ingredient: null, ingredients: body.ingredients.filter(l => l.trim()).map(parseLine) };
    }
    if (resource === 'food') return itemId === undefined ? namedList(url, state.foods, 'food') : namedDetail(method, state.foods, 'food', itemId, rest, body);
    if (resource === 'unit') return itemId === undefined ? namedList(url, state.units, 'unit') : namedDetail(method, state.units, 'unit', itemId, rest, body);
    if (resource === 'keyword' && method === 'GET') return paginate(url, state.keywords, 50, 200);
    if (resource === 'property-type' && method === 'GET') return paginate(url, state.propertyTypes, 50, 200);

    if (resource === 'recipe') {
      if (itemId === undefined && method === 'POST') {
        if (body.name === '__reject__') throw httpError(400, { name: ['rejected by mock'] });
        const recipe = {
          id: id(), name: body.name, description: body.description ?? '', servings: body.servings ?? 1,
          servings_text: body.servings_text ?? '', working_time: body.working_time ?? 0, waiting_time: body.waiting_time ?? 0,
          source_url: body.source_url ?? null, internal: body.internal ?? false, image: null, rating: null,
          keywords: buildKeywords(body.keywords || []),
          properties: buildProperties(body.properties || []),
          steps: buildSteps(body.steps),
        };
        state.recipes.push(recipe);
        return recipe;
      }
      if (itemId === undefined && method === 'GET') {
        let items = [...state.recipes];
        const query = url.searchParams.get('query');
        if (query) items = items.filter(r => r.name.toLowerCase().includes(query.toLowerCase()));
        const units = url.searchParams.getAll('units').map(Number);
        if (units.length) items = items.filter(r => units.some(u => recipeUses(r, 'unit', u)));
        const foods = url.searchParams.getAll('foods_or').map(Number);
        if (foods.length) items = items.filter(r => foods.some(f => recipeUses(r, 'food', f)));
        // RecipeOverview: no steps, no source_url.
        const overview = items.map(({ steps, source_url, properties, ...rest }) => rest);
        return paginate(url, overview, 25, 100);
      }
      const recipe = state.recipes.find(r => r.id === itemId);
      if (!recipe) throw httpError(404, { detail: 'Not found.' });
      if (method === 'GET') return recipe;
      if (method === 'DELETE') { state.recipes.splice(state.recipes.indexOf(recipe), 1); return null; }
      if (method === 'PATCH') {
        const { steps, properties, keywords, ...scalars } = body;
        Object.assign(recipe, scalars);
        if (steps) recipe.steps = buildSteps(steps);
        if (properties) recipe.properties = buildProperties(properties);
        if (keywords) recipe.keywords = buildKeywords(keywords);
        return recipe;
      }
    }
    throw httpError(404, { detail: `mock has no route for ${method} ${url.pathname}` });
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://mock');
      state.requests.push(`${req.method} ${url.pathname}${url.search}`);
      try {
        const body = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : {};
        const result = route(req.method, url, body);
        res.writeHead(result === null ? 204 : 200, { 'Content-Type': 'application/json' });
        res.end(result === null ? '' : JSON.stringify(result));
      } catch (err) {
        res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(err.body || { detail: String(err.stack || err) }));
      }
    });
  });

  return {
    state, addFood, addUnit, addKeyword,
    listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
