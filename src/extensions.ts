// Recipe-authoring and catalogue-hygiene tools: multi-step recipes, ingredient
// parsing with a dry run, paging, exact lookups, duplicate reports and cleanup.

import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import {
  apiClient, apiError, collectOptional, fetchAll, fetchPage, isNotFound, mapLimit,
  requireArgs, requireNumber, requireString, setRecipeImage, textResult,
  MAX_PAGE_SIZE, MAX_RECIPE_PAGE_SIZE, ToolResult,
} from "./common.js";
import { duplicateReport, lookupName, looseKey, NamedRecord, suspiciousReasons } from "./names.js";

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const INGREDIENT_ENTRY_DESCRIPTION =
  "Each entry is one of: (a) a free-text line such as '900 g chicken bone broth, 32 oz', parsed by Tandoor's own ingredient parser; " +
  "(b) a group header, written as a line ending in a colon ('SAUCE:') or as {\"header\": \"Sauce\"}; " +
  "(c) a pre-split ingredient {\"food\": name-or-id, \"unit\": name-or-id, \"amount\": number, \"note\": string} that bypasses the parser — " +
  "use it for lines the parser gets wrong. Food and unit names are matched case-insensitively against existing records.";

const ALLOW_NEW_DESCRIPTION =
  "Default true. When false, the call fails (and creates nothing) if any ingredient would add a food or unit that does not already exist, " +
  "listing the offenders so they can be mapped to existing records first.";

const STEPS_SCHEMA = {
  type: "array",
  description: "The recipe's steps, in order.",
  items: {
    type: "object",
    properties: {
      name: { type: "string", description: "Optional step heading, e.g. 'Make the sauce'." },
      instruction: { type: "string", description: "The step's instruction text (markdown allowed)." },
      time: { type: "integer", description: "Optional time for this step in minutes." },
      ingredients: {
        type: "array",
        description: `Ingredients used in this step. ${INGREDIENT_ENTRY_DESCRIPTION}`,
        items: { type: ["string", "object"] },
      },
    },
    required: ["instruction"],
  },
};

const MACRO_PROPERTIES = {
  calories: { type: "number", description: "Calories per serving (kcal)." },
  protein: { type: "number", description: "Protein per serving (g)." },
  carbs: { type: "number", description: "Carbohydrates per serving (g)." },
  fat: { type: "number", description: "Fat per serving (g)." },
};

const OTHER_PROPERTIES = {
  type: "array",
  description: "Additional per-serving properties, e.g. [{\"name\": \"Fiber\", \"amount\": 6, \"unit\": \"g\"}].",
  items: {
    type: "object",
    properties: {
      name: { type: "string" },
      amount: { type: "number" },
      unit: { type: "string" },
    },
    required: ["name", "amount"],
  },
};

const PAGING_PROPERTIES = {
  page: { type: "integer", minimum: 1, description: "Page number, starting at 1 (default 1)." },
  page_size: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE, description: `Results per page (default 50, max ${MAX_PAGE_SIZE}).` },
  all: { type: "boolean", description: "Return every result by following all pages. Overrides page/page_size." },
};

export const extensionTools = [
  {
    name: "create_tandoor_recipe",
    description:
      "Create a new recipe in Tandoor in one call. Give EITHER 'steps' (multiple named steps, each with its own ingredients) " +
      "OR the single-step pair 'ingredients_block' + 'instructions_block'. Keywords, times, source URL, an image and per-serving " +
      "nutrition can be set in the same call. Ingredient lines are parsed by Tandoor's parser; a food or unit that differs from an " +
      "existing one only by case or trailing punctuation is mapped onto the existing record instead of creating a duplicate. " +
      "The result lists any foods/units that were newly created.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The name of the recipe." },
        description: { type: "string", description: "Optional description for the recipe." },
        servings: { type: "number", description: "Optional number of servings." },
        servings_text: { type: "string", description: "Optional text describing what a serving is (e.g. 'bowls')." },
        steps: STEPS_SCHEMA,
        ingredients_block: { type: "string", description: "Single-step form: ingredients, one per line (e.g. '1 cup flour\\n2 eggs'). A line ending in a colon becomes a group header." },
        instructions_block: { type: "string", description: "Single-step form: the recipe instructions." },
        keywords: { type: "array", items: { type: ["integer", "string"] }, description: "Optional keyword IDs or names. Names are matched case-insensitively; a name with no match is created." },
        working_time: { type: "integer", description: "Optional active preparation time in minutes." },
        waiting_time: { type: "integer", description: "Optional passive/waiting time in minutes." },
        source_url: { type: "string", description: "Optional source URL. Storing it makes later de-duplication exact (see get_recipes source_url)." },
        image_path: { type: "string", description: "Optional path to a local image file on this MCP server's filesystem." },
        image_url: { type: "string", description: "Optional public image URL for Tandoor to fetch (private/LAN addresses are refused by Tandoor)." },
        ...MACRO_PROPERTIES,
        other: OTHER_PROPERTIES,
        allow_new: { type: "boolean", description: ALLOW_NEW_DESCRIPTION },
      },
      required: ["name"],
    },
  },
  {
    name: "update_recipe_steps",
    description:
      "Replace ALL of a recipe's steps (and their ingredients) with the steps given, in the same format create_tandoor_recipe accepts. " +
      "Everything else about the recipe (name, keywords, image, times) is left untouched. Use this to restructure a recipe without " +
      "deleting and recreating it.",
    inputSchema: {
      type: "object",
      properties: {
        recipe_id: { type: "integer", description: "The ID of the recipe whose steps are replaced." },
        steps: STEPS_SCHEMA,
        allow_new: { type: "boolean", description: ALLOW_NEW_DESCRIPTION },
      },
      required: ["recipe_id", "steps"],
    },
  },
  {
    name: "parse_ingredients",
    description:
      "Run ingredient lines through Tandoor's parser and show the amount, unit, food and note each line resolves to, flagging every " +
      "food or unit that does not exist yet. With dry_run (the default) nothing is left behind: Tandoor's parser creates foods and " +
      "units as a side effect of parsing, so this tool deletes the ones the call created. Use it before creating a recipe to catch " +
      "bad parses (a unit called 'to', a food called 'parmesan cheese,').",
    inputSchema: {
      type: "object",
      properties: {
        lines: { type: "array", items: { type: ["string", "object"] }, description: `Ingredient entries. ${INGREDIENT_ENTRY_DESCRIPTION}` },
        dry_run: { type: "boolean", description: "Default true: report only, and remove any food/unit the parser created. False keeps newly created foods and units." },
      },
      required: ["lines"],
    },
  },
  {
    name: "get_recipes",
    description:
      "Search for recipes. Returns the total match count and supports paging. 'name_exact' finds recipes whose name matches exactly " +
      "(case-insensitive); 'source_url' finds recipes imported from a given URL, which is the reliable way to check for duplicates.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Fuzzy search term for recipe names." },
        name_exact: { type: "string", description: "Return only recipes whose name equals this, ignoring case. Scans every page of matches." },
        source_url: { type: "string", description: "Return only recipes whose source URL equals this (ignoring a trailing slash). Tandoor has no server-side filter for it, so every candidate recipe is fetched — combine with 'query' or 'keywords' to narrow a large collection." },
        keywords: { type: "array", items: { type: "integer" }, description: "Array of Keyword IDs (match ANY)." },
        foods: { type: "array", items: { type: "integer" }, description: "Array of Food IDs (match ANY)." },
        rating: { type: "integer", minimum: 0, maximum: 5, description: "Exact rating (0-5)." },
        has_image: { type: "boolean", description: "Filter to recipes that have (true) or lack (false) an image. Applied client-side to the page fetched." },
        limit: { type: "integer", description: `Recipes per page (default 10, max ${MAX_RECIPE_PAGE_SIZE}).`, default: 10 },
        page: { type: "integer", minimum: 1, description: "Page number, starting at 1 (default 1)." },
      },
      required: [],
    },
  },
  {
    name: "get_recipe_details",
    description:
      "Retrieve a recipe. With compact: true the result is a small summary — steps, ingredients (amount, unit, food id and name, note), " +
      "keywords, times and nutrition — instead of Tandoor's full payload, which nests an entire food record under every ingredient and " +
      "can run to tens of thousands of characters. Prefer compact unless a field it omits is needed.",
    inputSchema: {
      type: "object",
      properties: {
        recipe_id: { type: "integer", description: "The ID of the recipe to retrieve." },
        compact: { type: "boolean", description: "Return the compact summary instead of the full payload (default false)." },
      },
      required: ["recipe_id"],
    },
  },
  {
    name: "get_keywords",
    description: "List or search for keywords. Results are paged; pass all: true to get every keyword.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search term for keyword name." },
        root: { type: "integer", description: "Optional ID to get first-level children (0 for root)." },
        tree: { type: "integer", description: "Optional ID to get all children in a tree." },
        ...PAGING_PROPERTIES,
      },
      required: [],
    },
  },
  {
    name: "get_foods",
    description: "List or search for foods. Results are paged; pass all: true to get every food. To check whether specific foods exist, find_food is cheaper and exact.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search term for food name." },
        root: { type: "integer", description: "Optional ID to get first-level children (0 for root)." },
        tree: { type: "integer", description: "Optional ID to get all children in a tree." },
        ...PAGING_PROPERTIES,
      },
      required: [],
    },
  },
  {
    name: "get_units",
    description: "List or search for units. Results are paged; pass all: true to get every unit.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search term for unit name." },
        ...PAGING_PROPERTIES,
      },
      required: [],
    },
  },
  {
    name: "find_food",
    description:
      "Look up one or many food names against every food in Tandoor. For each name returns 'exact' (case-insensitive match on the " +
      "name or plural name) and 'near' (similar names, scored 0-1). Tandoor itself matches food names case-sensitively, so check here " +
      "before writing ingredient lines to avoid creating 'garlic' next to 'Garlic'. Pass 'names' to check a whole recipe in one call.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "A single food name to look up." },
        names: { type: "array", items: { type: "string" }, description: "Several food names to look up in one call." },
        max_near: { type: "integer", description: "Maximum near matches per name (default 8)." },
      },
      required: [],
    },
  },
  {
    name: "find_duplicate_foods",
    description:
      "Report likely duplicate foods: names that differ only by case, trailing punctuation, plural or word order, plus closely similar " +
      "names. Also lists foods whose names look like parser accidents (starting with an amount, ending in a comma, 'to serve'). " +
      "Each food carries its recipe count so the better-used record can be kept. Read-only — act on it with merge_food or delete_food.",
    inputSchema: {
      type: "object",
      properties: {
        similarity: { type: "number", minimum: 0.5, maximum: 1, description: "Threshold for the 'similar name' groups (default 0.85). Lower finds more, with more false positives." },
      },
      required: [],
    },
  },
  {
    name: "merge_unit",
    description: "Merge one unit into another: every ingredient using the source unit is repointed at the target, and the source unit is deleted. Used to collapse duplicates such as 'tablespoons' into 'tbsp'. This cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        unit_id: { type: "integer", description: "The ID of the source unit, which will be deleted." },
        target_unit_id: { type: "integer", description: "The ID of the target unit to keep." },
      },
      required: ["unit_id", "target_unit_id"],
    },
  },
  {
    name: "delete_unit",
    description: "Delete a unit that no recipe uses. Refuses if any recipe still uses it — merge it into another unit with merge_unit instead. This cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        unit_id: { type: "integer", description: "The ID of the unit to delete." },
      },
      required: ["unit_id"],
    },
  },
  {
    name: "delete_food",
    description: "Delete a food that no recipe uses. Refuses if any recipe still uses it — merge it into another food with merge_food instead. This cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        food_id: { type: "integer", description: "The ID of the food to delete." },
      },
      required: ["food_id"],
    },
  },
  {
    name: "set_recipe_properties",
    description:
      "Store per-serving nutrition on a recipe using Tandoor's recipe properties (shown in the recipe's Properties table, with totals " +
      "scaled by servings). Sets calories, protein, carbs and fat, plus any other named properties. Properties not mentioned are left " +
      "as they are. Missing property types (e.g. 'Protein') are created.",
    inputSchema: {
      type: "object",
      properties: {
        recipe_id: { type: "integer", description: "The ID of the recipe." },
        ...MACRO_PROPERTIES,
        other: OTHER_PROPERTIES,
      },
      required: ["recipe_id"],
    },
  },
];

const EXTENSION_TOOL_NAMES = new Set(extensionTools.map(tool => tool.name));

// ---------------------------------------------------------------------------
// Ingredient resolution
// ---------------------------------------------------------------------------

interface Catalog {
  ids: Set<number>;
  byId: Map<number, NamedRecord>;
  byLoose: Map<string, NamedRecord>;
}

async function loadCatalog(path: string): Promise<Catalog> {
  // simple=true asks Tandoor for id/name/plural_name only (foods); endpoints
  // that do not know the flag ignore it.
  const records: NamedRecord[] = await fetchAll(path, { simple: 'true' });
  const catalog: Catalog = { ids: new Set(), byId: new Map(), byLoose: new Map() };
  for (const record of records) {
    catalog.ids.add(record.id);
    catalog.byId.set(record.id, record);
  }
  // Names first, plural names second, so a plural never shadows a real name.
  for (const record of records) {
    const key = looseKey(record.name);
    if (!catalog.byLoose.has(key)) catalog.byLoose.set(key, record);
  }
  for (const record of records) {
    if (!record.plural_name) continue;
    const key = looseKey(record.plural_name);
    if (!catalog.byLoose.has(key)) catalog.byLoose.set(key, record);
  }
  return catalog;
}

interface ResolvedRef {
  id?: number;
  name: string;
  new?: boolean;
}

interface ResolvedIngredient {
  line: string;
  is_header?: boolean;
  amount: number;
  unit: ResolvedRef | null;
  food: ResolvedRef | null;
  note?: string;
  flags?: string[];
}

interface ResolveOutcome {
  ingredients: ResolvedIngredient[];
  newFoods: string[];
  newUnits: string[];
  remapped: string[];
  warnings: string[];
  // Deletes the foods/units this call created and kept. For undoing a parse
  // whose recipe write then failed.
  rollback: () => Promise<void>;
}

function headerText(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.endsWith(':') && trimmed.length > 1 ? trimmed.slice(0, -1).trim() : null;
  }
  if (entry && typeof entry === 'object' && typeof (entry as any).header === 'string') {
    return (entry as any).header.trim().replace(/:$/, '').trim();
  }
  return null;
}

async function deleteRecords(path: string, ids: Iterable<number>, warnings: string[]): Promise<void> {
  for (const id of ids) {
    try {
      console.error(`[API] DELETE ${path}${id}/ - Removing record created during parsing`);
      await apiClient.delete(`${path}${id}/`);
    } catch (err: any) {
      warnings.push(`Could not remove ${path}${id}/ created during parsing: ${err.message}`);
    }
  }
}

// Turns ingredient entries (free-text lines, headers, pre-split objects) into
// resolved ingredients, repairing the parser's case-sensitive lookups.
//
// Tandoor's parser (POST /api/ingredient-parser/post/) get-or-creates each food
// and unit with a case-SENSITIVE exact match, so parsing alone can add records.
// A snapshot of the catalogue taken first tells us which ids the parser just
// created: those that merely re-spell an existing record are pointed at it and
// deleted; the rest are genuinely new and are deleted only when the caller
// asked for a dry run or forbade new records.
async function resolveIngredients(entries: unknown[], opts: { dryRun: boolean; allowNew: boolean }): Promise<ResolveOutcome> {
  const warnings: string[] = [];
  const remapped: string[] = [];
  const newFoods = new Set<string>();
  const newUnits = new Set<string>();
  const slots: (ResolvedIngredient | null)[] = new Array(entries.length).fill(null);
  const parseIndexes: number[] = [];
  const parseLines: string[] = [];

  entries.forEach((entry, index) => {
    const header = headerText(entry);
    if (header !== null) {
      slots[index] = { line: header, is_header: true, amount: 0, unit: null, food: null, note: header };
    } else if (typeof entry === 'string') {
      parseIndexes.push(index);
      parseLines.push(entry.trim());
    } else if (!entry || typeof entry !== 'object' || (entry as any).food === undefined || (entry as any).food === null) {
      throw new McpError(ErrorCode.InvalidParams, `Ingredient entry ${index + 1} must be a text line, {"header": ...} or an object with a "food": ${JSON.stringify(entry)}`);
    }
  });

  const [foods, units] = await Promise.all([loadCatalog('/api/food/'), loadCatalog('/api/unit/')]);

  const junkFoodIds = new Set<number>();
  const junkUnitIds = new Set<number>();
  const keptFoodIds = new Set<number>();
  const keptUnitIds = new Set<number>();
  const discardNew = opts.dryRun || !opts.allowNew;

  // Resolve one parser-returned food or unit against the pre-parse snapshot.
  const reconcile = (
    parsed: { id?: number; name: string } | null | undefined,
    catalog: Catalog, kind: 'food' | 'unit', flags: string[],
  ): ResolvedRef | null => {
    if (!parsed || !parsed.name) return null;
    const junk = kind === 'food' ? junkFoodIds : junkUnitIds;
    const kept = kind === 'food' ? keptFoodIds : keptUnitIds;
    const fresh = kind === 'food' ? newFoods : newUnits;
    if (parsed.id !== undefined && catalog.ids.has(parsed.id)) {
      return { id: parsed.id, name: parsed.name };
    }
    // Not in the snapshot: the parser created it just now.
    const existing = catalog.byLoose.get(looseKey(parsed.name));
    if (existing) {
      if (parsed.id !== undefined) junk.add(parsed.id);
      const note = `${kind} "${parsed.name}" → existing "${existing.name}" (ID ${existing.id})`;
      if (!remapped.includes(note)) remapped.push(note);
      return { id: existing.id, name: existing.name };
    }
    fresh.add(parsed.name);
    flags.push(`new ${kind}`);
    if (kind === 'food') {
      for (const reason of suspiciousReasons(parsed.name)) flags.push(`food name ${reason}`);
    }
    if (parsed.id !== undefined) (discardNew ? junk : kept).add(parsed.id);
    return discardNew || parsed.id === undefined ? { name: parsed.name, new: true } : { id: parsed.id, name: parsed.name, new: true };
  };

  // Pre-split entries never touch the parser; names resolve against the snapshot.
  const lookup = (ref: unknown, catalog: Catalog, kind: 'food' | 'unit', index: number): { id?: number; name: string } | null => {
    if (ref === undefined || ref === null || ref === '') return null;
    if (typeof ref === 'number') {
      const record = catalog.byId.get(ref);
      if (!record) throw new McpError(ErrorCode.InvalidParams, `Ingredient entry ${index + 1}: no ${kind} with ID ${ref}.`);
      return { id: record.id, name: record.name };
    }
    if (typeof ref !== 'string') throw new McpError(ErrorCode.InvalidParams, `Ingredient entry ${index + 1}: ${kind} must be a name or an ID.`);
    const record = catalog.byLoose.get(looseKey(ref));
    return record ? { id: record.id, name: record.name } : { name: ref.trim() };
  };

  entries.forEach((entry, index) => {
    if (slots[index] || typeof entry === 'string') return;
    const item = entry as Record<string, any>;
    const flags: string[] = [];
    const resolved: ResolvedIngredient = {
      line: typeof item.line === 'string' ? item.line : JSON.stringify(item),
      amount: typeof item.amount === 'number' ? item.amount : 0,
      unit: reconcile(lookup(item.unit, units, 'unit', index), units, 'unit', flags),
      food: reconcile(lookup(item.food, foods, 'food', index), foods, 'food', flags),
    };
    if (typeof item.note === 'string' && item.note.trim()) resolved.note = item.note.trim();
    if (flags.length) resolved.flags = flags;
    slots[index] = resolved;
  });

  if (parseLines.length > 0) {
    if (parseLines.some(line => line.length === 0)) {
      throw new McpError(ErrorCode.InvalidParams, "Ingredient lines must not be empty.");
    }
    console.error(`[API] POST /api/ingredient-parser/post/ - Parsing ${parseLines.length} ingredient line(s)`);
    let parsedList: any[];
    try {
      const parseResponse = await apiClient.post('/api/ingredient-parser/post/', { ingredients: parseLines });
      parsedList = parseResponse.data?.ingredients || [];
    } catch (err: any) {
      console.error(`[Error] Failed to parse ingredients:`, err);
      throw apiError('Failed to parse ingredients', err);
    }

    parsedList.forEach((parsed, i) => {
      if (i >= parseLines.length) return;
      const flags: string[] = [];
      const resolved: ResolvedIngredient = {
        line: parseLines[i],
        // Tandoor represents "no amount given" as 0; pass it straight through.
        amount: Number(parsed.amount ?? 0),
        // A null unit or food is real data, never substituted with a made-up one.
        unit: reconcile(parsed.unit, units, 'unit', flags),
        food: reconcile(parsed.food, foods, 'food', flags),
      };
      const note = typeof parsed.note === 'string' ? parsed.note.trim() : '';
      if (note) resolved.note = note;
      if (!resolved.food) flags.push('no food parsed');
      if (flags.length) resolved.flags = flags;
      slots[parseIndexes[i]] = resolved;
    });

    // Clean up before reporting a mismatch, so a failed parse leaves nothing behind.
    if (parsedList.length !== parseLines.length) {
      for (const parsed of parsedList.slice(parseLines.length)) {
        if (parsed?.food?.id !== undefined && !foods.ids.has(parsed.food.id)) junkFoodIds.add(parsed.food.id);
        if (parsed?.unit?.id !== undefined && !units.ids.has(parsed.unit.id)) junkUnitIds.add(parsed.unit.id);
      }
      for (const id of keptFoodIds) junkFoodIds.add(id);
      for (const id of keptUnitIds) junkUnitIds.add(id);
      await deleteRecords('/api/food/', junkFoodIds, warnings);
      await deleteRecords('/api/unit/', junkUnitIds, warnings);
      throw new McpError(
        ErrorCode.InternalError,
        `Ingredient parser returned ${parsedList.length} result(s) for ${parseLines.length} line(s); refusing to continue with mismatched ingredients.`
      );
    }
  }

  await deleteRecords('/api/food/', junkFoodIds, warnings);
  await deleteRecords('/api/unit/', junkUnitIds, warnings);

  if (!opts.dryRun && !opts.allowNew && (newFoods.size > 0 || newUnits.size > 0)) {
    const parts: string[] = [];
    if (newFoods.size) parts.push(`new food(s): ${[...newFoods].map(n => `"${n}"`).join(', ')}`);
    if (newUnits.size) parts.push(`new unit(s): ${[...newUnits].map(n => `"${n}"`).join(', ')}`);
    throw new McpError(
      ErrorCode.InvalidParams,
      `allow_new is false and these ingredients would create ${parts.join('; ')}. Nothing was created. ` +
      `Check the names with find_food / get_units and reword the lines, pass a pre-split {"food", "unit", "amount", "note"} entry, or set allow_new: true.`
    );
  }

  return {
    ingredients: slots as ResolvedIngredient[],
    newFoods: [...newFoods],
    newUnits: [...newUnits],
    remapped,
    warnings,
    rollback: async () => {
      const ignored: string[] = [];
      await deleteRecords('/api/food/', keptFoodIds, ignored);
      await deleteRecords('/api/unit/', keptUnitIds, ignored);
    },
  };
}

function ingredientPayload(ingredient: ResolvedIngredient, order: number): Record<string, any> {
  if (ingredient.is_header) {
    return { food: null, unit: null, amount: 0, note: ingredient.line.slice(0, 256), is_header: true, no_amount: true, order };
  }
  // A ref without an id is a name Tandoor resolves (case-insensitively) or
  // creates when the recipe is saved.
  const ref = (r: ResolvedRef | null) => (r ? (r.id !== undefined ? { id: r.id, name: r.name } : { name: r.name }) : null);
  const payload: Record<string, any> = {
    food: ref(ingredient.food),
    // The serializer requires the unit key to be present; null means "no unit".
    unit: ref(ingredient.unit),
    amount: ingredient.amount,
    order,
    original_text: ingredient.line.slice(0, 512),
  };
  if (ingredient.note) payload.note = ingredient.note.slice(0, 256);
  return payload;
}

interface BuiltSteps {
  steps: Record<string, any>[];
  ingredientCount: number;
  outcome: ResolveOutcome;
}

function ingredientEntries(value: unknown, where: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.split('\n').map(line => line.trim()).filter(line => line.length > 0);
  if (!Array.isArray(value)) throw new McpError(ErrorCode.InvalidParams, `${where}: ingredients must be an array.`);
  return value.filter(entry => !(typeof entry === 'string' && entry.trim().length === 0));
}

// All steps share one parser round-trip; results are dealt back out per step.
async function buildSteps(stepsInput: unknown, allowNew: boolean): Promise<BuiltSteps> {
  if (!Array.isArray(stepsInput) || stepsInput.length === 0) {
    throw new McpError(ErrorCode.InvalidParams, "steps must be a non-empty array.");
  }
  const perStep: unknown[][] = stepsInput.map((step, index) => {
    if (!step || typeof step !== 'object') throw new McpError(ErrorCode.InvalidParams, `Step ${index + 1} must be an object.`);
    return ingredientEntries((step as any).ingredients, `Step ${index + 1}`);
  });

  const outcome = await resolveIngredients(perStep.flat(), { dryRun: false, allowNew });

  let cursor = 0;
  const steps = stepsInput.map((step: any, index: number) => {
    const resolved = outcome.ingredients.slice(cursor, cursor + perStep[index].length);
    cursor += perStep[index].length;
    return {
      name: typeof step.name === 'string' ? step.name.slice(0, 128) : '',
      instruction: typeof step.instruction === 'string' ? step.instruction : '',
      time: typeof step.time === 'number' ? Math.round(step.time) : 0,
      order: index,
      show_ingredients_table: true,
      ingredients: resolved.map((ingredient, order) => ingredientPayload(ingredient, order)),
    };
  });
  return { steps, ingredientCount: cursor, outcome };
}

function outcomeLines(outcome: ResolveOutcome): string[] {
  const lines: string[] = [];
  if (outcome.newFoods.length) lines.push(`New foods created: ${outcome.newFoods.map(n => `"${n}"`).join(', ')}`);
  if (outcome.newUnits.length) lines.push(`New units created: ${outcome.newUnits.map(n => `"${n}"`).join(', ')}`);
  if (outcome.remapped.length) lines.push(`Matched to existing records despite case/punctuation: ${outcome.remapped.join('; ')}`);
  const flagged = outcome.ingredients.filter(i => i.flags?.some(f => f !== 'new food' && f !== 'new unit'));
  for (const ingredient of flagged) {
    lines.push(`Check "${ingredient.line}": ${ingredient.flags!.filter(f => f !== 'new food' && f !== 'new unit').join(', ')}`);
  }
  for (const warning of outcome.warnings) lines.push(`Warning: ${warning}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Keywords and properties
// ---------------------------------------------------------------------------

async function resolveKeywords(refs: unknown): Promise<Record<string, any>[]> {
  if (!Array.isArray(refs)) throw new McpError(ErrorCode.InvalidParams, "keywords must be an array of keyword IDs or names.");
  if (refs.length === 0) return [];
  const all: any[] = await fetchAll('/api/keyword/');
  const byId = new Map<number, any>(all.map(k => [k.id, k]));
  const byName = new Map<string, any>();
  for (const keyword of all) {
    const key = String(keyword.name).trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, keyword);
  }
  return refs.map(ref => {
    if (typeof ref === 'number') {
      const keyword = byId.get(ref);
      if (!keyword) throw new McpError(ErrorCode.InvalidParams, `Keyword with ID ${ref} not found.`);
      return keyword;
    }
    if (typeof ref === 'string' && ref.trim()) {
      // No match: Tandoor get-or-creates a keyword from a bare name on save.
      return byName.get(ref.trim().toLowerCase()) || { name: ref.trim() };
    }
    throw new McpError(ErrorCode.InvalidParams, `Invalid keyword reference: ${JSON.stringify(ref)}`);
  });
}

interface WantedProperty {
  name: string;
  aliases: string[];
  amount: number;
  unit?: string;
}

const MACROS: { key: string; name: string; aliases: string[]; unit: string }[] = [
  { key: 'calories', name: 'Calories', aliases: ['calories', 'calorie', 'energy', 'kcal'], unit: 'kcal' },
  { key: 'protein', name: 'Protein', aliases: ['protein', 'proteins'], unit: 'g' },
  { key: 'carbs', name: 'Carbohydrates', aliases: ['carbohydrates', 'carbohydrate', 'carbs'], unit: 'g' },
  { key: 'fat', name: 'Fat', aliases: ['fat', 'fats', 'total fat'], unit: 'g' },
];

function wantedProperties(args: Record<string, any>): WantedProperty[] {
  const wanted: WantedProperty[] = [];
  for (const macro of MACROS) {
    if (typeof args[macro.key] === 'number') {
      wanted.push({ name: macro.name, aliases: macro.aliases, amount: args[macro.key], unit: macro.unit });
    }
  }
  if (args.other !== undefined && args.other !== null) {
    if (!Array.isArray(args.other)) throw new McpError(ErrorCode.InvalidParams, "other must be an array of {name, amount, unit}.");
    for (const item of args.other) {
      if (!item || typeof item.name !== 'string' || !item.name.trim() || typeof item.amount !== 'number') {
        throw new McpError(ErrorCode.InvalidParams, `Each entry of other needs a name and a numeric amount: ${JSON.stringify(item)}`);
      }
      const name = item.name.trim();
      // Route "protein" given via `other` onto the same type the macro field uses.
      const macro = MACROS.find(m => m.aliases.includes(name.toLowerCase()));
      wanted.push({
        name: macro ? macro.name : name,
        aliases: macro ? macro.aliases : [name.toLowerCase()],
        amount: item.amount,
        unit: typeof item.unit === 'string' ? item.unit : macro?.unit,
      });
    }
  }
  return wanted;
}

// Merges the wanted values into a recipe's existing property list. Recipe
// property amounts are PER SERVING — Tandoor multiplies by servings for totals.
async function buildProperties(existing: any[], wanted: WantedProperty[]): Promise<Record<string, any>[]> {
  const types: any[] = await fetchAll('/api/property-type/');
  const result: Record<string, any>[] = existing.map(p => ({ id: p.id, property_amount: p.property_amount, property_type: p.property_type }));
  for (const want of wanted) {
    const matches = (typeName: unknown) => want.aliases.includes(String(typeName ?? '').trim().toLowerCase());
    const current = result.find(p => matches(p.property_type?.name));
    if (current) {
      current.property_amount = want.amount;
      continue;
    }
    const type = types.find(t => matches(t.name));
    result.push({
      property_amount: want.amount,
      // A type without an id is get-or-created by name when the recipe is saved.
      property_type: type || { name: want.name, unit: want.unit ?? '' },
    });
  }
  return result;
}

function describeProperties(properties: any[]): string {
  if (!properties || properties.length === 0) return '(none)';
  return properties
    .map(p => `${p.property_type?.name}: ${Number(p.property_amount)}${p.property_type?.unit ? ' ' + p.property_type.unit : ''}`)
    .join(', ');
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function createRecipe(args: Record<string, any>): Promise<ToolResult> {
  const name = requireString(args, 'name');
  const allowNew = args.allow_new !== false;
  const hasSteps = args.steps !== undefined && args.steps !== null;
  const hasBlocks = typeof args.ingredients_block === 'string' && typeof args.instructions_block === 'string';

  if (hasSteps === hasBlocks) {
    throw new McpError(ErrorCode.InvalidParams, "Provide either steps, or both ingredients_block and instructions_block (not both forms).");
  }
  if (args.image_path && args.image_url) {
    throw new McpError(ErrorCode.InvalidParams, "Provide at most one of image_path and image_url.");
  }

  const stepsInput = hasSteps
    ? args.steps
    : [{ instruction: args.instructions_block, ingredients: args.ingredients_block }];
  if (!hasSteps && ingredientEntries(args.ingredients_block, 'ingredients_block').length === 0) {
    throw new McpError(ErrorCode.InvalidParams, "ingredients_block contained no non-empty lines.");
  }

  // Resolve everything that can fail on bad input BEFORE parsing, since
  // parsing is the step that can create foods and units.
  const keywords = args.keywords !== undefined && args.keywords !== null ? await resolveKeywords(args.keywords) : undefined;
  const wanted = wantedProperties(args);
  const properties = wanted.length > 0 ? await buildProperties([], wanted) : undefined;

  const built = await buildSteps(stepsInput, allowNew);

  const payload: Record<string, any> = {
    name,
    // Tandoor's own editor sets this; false marks a recipe as an external file.
    internal: true,
    ...collectOptional(args, ['description', 'servings', 'servings_text', 'working_time', 'waiting_time', 'source_url']),
    steps: built.steps,
  };
  if (keywords) payload.keywords = keywords;
  if (properties) payload.properties = properties;

  console.error(`[API] POST /api/recipe/ - Payload: ${JSON.stringify(payload)}`);
  let recipe: any;
  try {
    const response = await apiClient.post('/api/recipe/', payload);
    console.error(`[API] POST /api/recipe/ - Status: ${response.status}`);
    recipe = response.data;
  } catch (err: any) {
    console.error(`[Error] Failed to create recipe "${name}":`, err);
    await built.outcome.rollback();
    throw apiError(`Failed to create recipe "${name}"`, err);
  }

  const lines = [
    `Successfully created recipe "${name}" in Tandoor (ID: ${recipe?.id ?? 'unknown'}) with ${built.steps.length} step(s) and ${built.ingredientCount} ingredient row(s).`,
  ];
  if (keywords) lines.push(`Keywords: ${(recipe?.keywords || []).map((k: any) => k.name).join(', ') || '(none)'}`);
  if (properties) lines.push(`Per-serving properties: ${describeProperties(recipe?.properties || [])}`);
  lines.push(...outcomeLines(built.outcome));

  if ((args.image_path || args.image_url) && recipe?.id !== undefined) {
    // The recipe exists by now, so an image failure is reported, not thrown.
    try {
      const image = await setRecipeImage(recipe.id, { filePath: args.image_path, imageUrl: args.image_url });
      lines.push(`Image: ${image}`);
    } catch (err: any) {
      lines.push(`Warning: the recipe was created but the image was not set: ${err.message}. Retry with set_recipe_image.`);
    }
  }

  const text = lines.join('\n');
  console.error(`[Info] ${text}`);
  return textResult(text);
}

async function updateRecipeSteps(args: Record<string, any>): Promise<ToolResult> {
  const recipeId = requireNumber(args, 'recipe_id');
  const allowNew = args.allow_new !== false;
  const url = `/api/recipe/${recipeId}/`;

  // Confirm the recipe exists before parsing can create anything.
  let before: any;
  try {
    before = (await apiClient.get(url)).data;
  } catch (err: any) {
    if (isNotFound(err)) throw new McpError(ErrorCode.InvalidParams, `Recipe with ID ${recipeId} not found.`);
    throw apiError(`Failed to fetch recipe ID ${recipeId}`, err);
  }

  const built = await buildSteps(args.steps, allowNew);

  // Steps are sent without ids, so Tandoor creates them fresh and detaches the
  // recipe's previous steps — the same thing its own editor does.
  console.error(`[API] PATCH ${url} - Replacing ${(before.steps || []).length} step(s) with ${built.steps.length}`);
  let after: any;
  try {
    after = (await apiClient.patch(url, { steps: built.steps })).data;
  } catch (err: any) {
    console.error(`[Error] Failed to update steps of recipe ${recipeId}:`, err);
    await built.outcome.rollback();
    throw apiError(`Failed to update steps of recipe ID ${recipeId}`, err);
  }

  const lines = [
    `Successfully replaced the steps of recipe "${after?.name ?? before.name}" (ID: ${recipeId}): ${(before.steps || []).length} step(s) before, ${built.steps.length} now, ${built.ingredientCount} ingredient row(s).`,
  ];
  const actual = (after?.steps || []).length;
  if (actual !== built.steps.length) {
    lines.push(`Warning: Tandoor reports ${actual} step(s) on the recipe, not the ${built.steps.length} sent. Check it with get_recipe_details compact: true.`);
  }
  lines.push(...outcomeLines(built.outcome));
  return textResult(lines.join('\n'));
}

async function parseIngredients(args: Record<string, any>): Promise<ToolResult> {
  const entries = ingredientEntries(args.lines, 'lines');
  if (entries.length === 0) throw new McpError(ErrorCode.InvalidParams, "lines must contain at least one ingredient.");
  const dryRun = args.dry_run !== false;
  const outcome = await resolveIngredients(entries, { dryRun, allowNew: true });
  const result = {
    dry_run: dryRun,
    ingredients: outcome.ingredients,
    new_foods: outcome.newFoods,
    new_units: outcome.newUnits,
    matched_to_existing: outcome.remapped,
    warnings: outcome.warnings,
    note: dryRun
      ? "Dry run: nothing was created. Entries marked new would be created when a recipe using these lines is saved."
      : "New foods and units listed above now exist in Tandoor.",
  };
  return textResult(JSON.stringify(result, null, 1));
}

function compactRecipe(recipe: any): Record<string, any> {
  const ref = (r: any) => (r ? { id: r.id, name: r.name } : null);
  return {
    id: recipe.id,
    name: recipe.name,
    description: recipe.description || '',
    servings: recipe.servings,
    servings_text: recipe.servings_text || '',
    working_time: recipe.working_time,
    waiting_time: recipe.waiting_time,
    source_url: recipe.source_url || null,
    image: recipe.image || null,
    rating: recipe.rating ?? null,
    keywords: (recipe.keywords || []).map((k: any) => ({ id: k.id, name: k.name })),
    properties_per_serving: (recipe.properties || []).map((p: any) => ({
      name: p.property_type?.name,
      amount: Number(p.property_amount),
      unit: p.property_type?.unit || '',
    })),
    steps: (recipe.steps || []).map((step: any) => ({
      id: step.id,
      name: step.name || '',
      time: step.time,
      instruction: step.instruction || '',
      ingredients: (step.ingredients || []).map((ingredient: any) => {
        if (ingredient.is_header) return { id: ingredient.id, header: ingredient.note || '' };
        const out: Record<string, any> = {
          id: ingredient.id,
          amount: Number(ingredient.amount),
          unit: ref(ingredient.unit),
          food: ref(ingredient.food),
        };
        if (ingredient.note) out.note = ingredient.note;
        if (ingredient.no_amount) out.no_amount = true;
        return out;
      }),
    })),
  };
}

async function getRecipeDetails(args: Record<string, any>): Promise<ToolResult> {
  const recipeId = requireNumber(args, 'recipe_id');
  const url = `/api/recipe/${recipeId}/`;
  console.error(`[API] GET ${url} - Fetching recipe details`);
  try {
    const response = await apiClient.get(url);
    if (args.compact === true) return textResult(JSON.stringify(compactRecipe(response.data)));
    return textResult(JSON.stringify(response.data, null, 2));
  } catch (err: any) {
    console.error(`[Error] Failed to fetch recipe details for ID ${recipeId}:`, err);
    if (isNotFound(err)) throw new McpError(ErrorCode.InvalidParams, `Recipe with ID ${recipeId} not found.`);
    throw new McpError(ErrorCode.InternalError, `Failed to fetch recipe details: ${err.message}`);
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function normalizeUrl(url: unknown): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

function formatRecipe(recipe: any, withSource: boolean): string {
  let text = `ID: ${recipe.id} - ${recipe.name}`;
  if (recipe.description) text += `\nDescription: ${recipe.description}`;
  text += `\nRating: ${recipe.rating || 'Not rated'}`;
  text += `\nImage: ${recipe.image || 'none'}`;
  if (withSource) text += `\nSource: ${recipe.source_url || 'none'}`;
  return text;
}

async function getRecipes(args: Record<string, any>): Promise<ToolResult> {
  const nameExact = typeof args.name_exact === 'string' && args.name_exact.trim() ? args.name_exact.trim() : undefined;
  const sourceUrl = typeof args.source_url === 'string' && args.source_url.trim() ? normalizeUrl(args.source_url) : undefined;
  const hasImage = typeof args.has_image === 'boolean' ? args.has_image : undefined;
  const limit = clampInt(args.limit, 10, 1, MAX_RECIPE_PAGE_SIZE);
  const page = clampInt(args.page, 1, 1, Number.MAX_SAFE_INTEGER);

  const params: Record<string, any> = {};
  // An exact name is always a hit for its own fuzzy search, so it doubles as
  // the server-side narrowing for name_exact.
  const query = typeof args.query === 'string' && args.query ? args.query : nameExact;
  if (query) params.query = query;
  if (typeof args.rating === 'number') params.rating = args.rating;
  if (Array.isArray(args.keywords) && args.keywords.length > 0) params.keywords_or = args.keywords;
  if (Array.isArray(args.foods) && args.foods.length > 0) params.foods_or = args.foods;

  const imageFilter = (recipes: any[]) =>
    hasImage === undefined ? recipes : recipes.filter(recipe => Boolean(recipe.image) === hasImage);

  try {
    // Exact modes scan every page of candidates and filter client-side.
    if (nameExact || sourceUrl) {
      let candidates: any[] = await fetchAll('/api/recipe/', params, MAX_RECIPE_PAGE_SIZE);
      const scanned = candidates.length;
      if (nameExact) {
        const wantedName = nameExact.toLowerCase();
        candidates = candidates.filter(recipe => String(recipe.name).trim().toLowerCase() === wantedName);
      }
      if (sourceUrl) {
        // The list serializer omits source_url, so each candidate is fetched.
        const detailed = await mapLimit(candidates, 6, async (recipe: any) => {
          const detail = (await apiClient.get(`/api/recipe/${recipe.id}/`)).data;
          return { ...recipe, source_url: detail.source_url };
        });
        candidates = detailed.filter(recipe => normalizeUrl(recipe.source_url) === sourceUrl);
      }
      candidates = imageFilter(candidates);
      const criteria = [nameExact ? `name "${nameExact}"` : '', sourceUrl ? `source URL ${sourceUrl}` : ''].filter(Boolean).join(' and ');
      if (candidates.length === 0) {
        return textResult(`No recipes match ${criteria} exactly (scanned ${scanned} candidate recipe(s)).`);
      }
      return textResult(
        `${candidates.length} recipe(s) match ${criteria} exactly (scanned ${scanned} candidate recipe(s)):\n\n` +
        candidates.map(recipe => formatRecipe(recipe, Boolean(sourceUrl))).join('\n\n')
      );
    }

    const result = await fetchPage('/api/recipe/', params, page, limit);
    const recipes = imageFilter(result.results);
    const totalPages = Math.max(1, Math.ceil(result.count / limit));
    const scope = hasImage === undefined
      ? `Found ${result.count} recipes (showing ${recipes.length}; page ${page} of ${totalPages})`
      : `Found ${result.count} recipes; ${recipes.length} of the ${result.results.length} fetched on page ${page} of ${totalPages} ${hasImage ? 'have' : 'lack'} an image (showing those)`;
    const more = result.hasNext ? `\n\nMore results: call again with page: ${page + 1}.` : '';
    if (recipes.length === 0) {
      return textResult(result.count === 0 ? 'No recipes found matching the criteria.' : `${scope}.${more}`);
    }
    return textResult(`${scope}:\n\n${recipes.map(recipe => formatRecipe(recipe, false)).join('\n\n')}${more}`);
  } catch (err: any) {
    console.error(`[Error] Failed to search recipes:`, err);
    if (err instanceof McpError) throw err;
    throw apiError('Failed to search recipes', err);
  }
}

async function listNamed(kind: 'Keywords' | 'Foods' | 'Units', path: string, args: Record<string, any>): Promise<ToolResult> {
  const params: Record<string, any> = {};
  if (typeof args.query === 'string' && args.query) params.query = args.query;
  if (kind !== 'Units') {
    if (typeof args.root === 'number') params.root = args.root;
    if (typeof args.tree === 'number') params.tree = args.tree;
  }
  const noun = kind.toLowerCase();
  const line = (item: any) => `ID: ${item.id} - Name: ${item.name}${item.description ? ' - ' + item.description : ''}`;

  try {
    if (args.all === true) {
      const items = await fetchAll(path, params);
      if (items.length === 0) return textResult(`No ${noun} found.`);
      return textResult(`Found ${kind} (all ${items.length}):\n${items.map(line).join('\n')}`);
    }
    const pageSize = clampInt(args.page_size, 50, 1, MAX_PAGE_SIZE);
    const page = clampInt(args.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const result = await fetchPage(path, params, page, pageSize);
    if (result.results.length === 0) return textResult(`No ${noun} found.`);
    const totalPages = Math.max(1, Math.ceil(result.count / pageSize));
    const more = result.hasNext ? `\n\nMore results: call again with page: ${page + 1}, or all: true.` : '';
    return textResult(
      `Found ${kind} (${result.count} total; showing ${result.results.length}, page ${page} of ${totalPages}):\n` +
      `${result.results.map(line).join('\n')}${more}`
    );
  } catch (err: any) {
    console.error(`[Error] Failed to fetch ${noun}:`, err);
    throw apiError(`Failed to fetch ${noun}`, err);
  }
}

async function findFood(args: Record<string, any>): Promise<ToolResult> {
  const names: string[] = [];
  if (typeof args.name === 'string' && args.name.trim()) names.push(args.name.trim());
  if (Array.isArray(args.names)) {
    for (const name of args.names) if (typeof name === 'string' && name.trim()) names.push(name.trim());
  }
  if (names.length === 0) throw new McpError(ErrorCode.InvalidParams, "Provide name or names.");
  const maxNear = clampInt(args.max_near, 8, 0, 50);

  let foods: NamedRecord[];
  try {
    foods = await fetchAll('/api/food/', { simple: 'true' });
  } catch (err: any) {
    throw apiError('Failed to fetch foods', err);
  }
  const results = names.map(name => lookupName(name, foods, maxNear));
  return textResult(JSON.stringify({ total_foods: foods.length, results }, null, 1));
}

async function findDuplicateFoods(args: Record<string, any>): Promise<ToolResult> {
  const threshold = typeof args.similarity === 'number' ? Math.min(1, Math.max(0.5, args.similarity)) : 0.85;
  let foods: NamedRecord[];
  try {
    // extended=1 adds numrecipe, the count of recipes using each food.
    foods = await fetchAll('/api/food/', { extended: 1 });
  } catch (err: any) {
    throw apiError('Failed to fetch foods', err);
  }
  return textResult(JSON.stringify(duplicateReport(foods, threshold), null, 1));
}

async function mergeUnit(args: Record<string, any>): Promise<ToolResult> {
  const unitId = requireNumber(args, 'unit_id');
  const targetUnitId = requireNumber(args, 'target_unit_id');
  if (unitId === targetUnitId) {
    throw new McpError(ErrorCode.InvalidParams, "unit_id and target_unit_id must differ — Tandoor cannot merge a unit with itself.");
  }
  // target is a path parameter; the request body is unused.
  const url = `/api/unit/${unitId}/merge/${targetUnitId}/`;
  console.error(`[API] PUT ${url} - Merging unit ${unitId} into ${targetUnitId}`);
  try {
    const response = await apiClient.put(url, {});
    const detail = response.data?.msg ? ` ${response.data.msg}` : '';
    return textResult(`Successfully merged unit ID ${unitId} into unit ID ${targetUnitId}.${detail}`);
  } catch (err: any) {
    console.error(`[Error] Failed to merge unit ${unitId} into ${targetUnitId}:`, err);
    throw apiError(`Failed to merge unit ID ${unitId} into ID ${targetUnitId}`, err);
  }
}

// Deleting a food cascades to every ingredient row that uses it, and deleting a
// unit blanks the unit on its ingredients, so a record still in use is refused
// here rather than left to the server.
async function deleteUnused(kind: 'food' | 'unit', id: number): Promise<ToolResult> {
  const url = `/api/${kind}/${id}/`;
  let record: any;
  try {
    record = (await apiClient.get(url)).data;
  } catch (err: any) {
    if (isNotFound(err)) throw new McpError(ErrorCode.InvalidParams, `${kind === 'food' ? 'Food' : 'Unit'} with ID ${id} not found.`);
    throw apiError(`Failed to fetch ${kind} ID ${id}`, err);
  }

  const usageParams = kind === 'food' ? { foods_or: [id], include_children: 'false' } : { units: id };
  let usage;
  try {
    usage = await fetchPage('/api/recipe/', usageParams, 1, 5);
  } catch (err: any) {
    throw apiError(`Could not check whether ${kind} ID ${id} is in use; nothing was deleted`, err);
  }
  if (usage.count > 0) {
    const examples = usage.results.map((r: any) => `"${r.name}" (ID ${r.id})`).join(', ');
    throw new McpError(
      ErrorCode.InvalidParams,
      `${kind === 'food' ? 'Food' : 'Unit'} "${record.name}" (ID ${id}) is still used by ${usage.count} recipe(s), e.g. ${examples}. ` +
      `Nothing was deleted. Merge it into the record to keep with merge_${kind} instead.`
    );
  }

  console.error(`[API] DELETE ${url}`);
  try {
    await apiClient.delete(url);
    return textResult(`Successfully deleted ${kind} "${record.name}" (ID ${id}).`);
  } catch (err: any) {
    console.error(`[Error] Failed to delete ${kind} ${id}:`, err);
    throw apiError(`Failed to delete ${kind} ID ${id}`, err);
  }
}

async function setRecipeProperties(args: Record<string, any>): Promise<ToolResult> {
  const recipeId = requireNumber(args, 'recipe_id');
  const wanted = wantedProperties(args);
  if (wanted.length === 0) {
    throw new McpError(ErrorCode.InvalidParams, "Provide at least one of calories, protein, carbs, fat or other.");
  }
  const url = `/api/recipe/${recipeId}/`;
  let recipe: any;
  try {
    recipe = (await apiClient.get(url)).data;
  } catch (err: any) {
    if (isNotFound(err)) throw new McpError(ErrorCode.InvalidParams, `Recipe with ID ${recipeId} not found.`);
    throw apiError(`Failed to fetch recipe ID ${recipeId}`, err);
  }

  const properties = await buildProperties(recipe.properties || [], wanted);
  console.error(`[API] PATCH ${url} - Payload: ${JSON.stringify({ properties })}`);
  try {
    const response = await apiClient.patch(url, { properties });
    return textResult(
      `Successfully set per-serving properties on recipe "${response.data?.name ?? recipe.name}" (ID: ${recipeId}). ` +
      `Now: ${describeProperties(response.data?.properties || [])}.`
    );
  } catch (err: any) {
    console.error(`[Error] Failed to set properties on recipe ${recipeId}:`, err);
    throw apiError(`Failed to set properties on recipe ID ${recipeId}`, err);
  }
}

// Returns null when `name` is not one of this module's tools.
export async function handleExtensionTool(name: string, rawArgs: unknown): Promise<ToolResult | null> {
  if (!EXTENSION_TOOL_NAMES.has(name)) return null;
  const args = requireArgs(rawArgs ?? {});
  switch (name) {
    case "create_tandoor_recipe": return createRecipe(args);
    case "update_recipe_steps": return updateRecipeSteps(args);
    case "parse_ingredients": return parseIngredients(args);
    case "get_recipes": return getRecipes(args);
    case "get_recipe_details": return getRecipeDetails(args);
    case "get_keywords": return listNamed('Keywords', '/api/keyword/', args);
    case "get_foods": return listNamed('Foods', '/api/food/', args);
    case "get_units": return listNamed('Units', '/api/unit/', args);
    case "find_food": return findFood(args);
    case "find_duplicate_foods": return findDuplicateFoods(args);
    case "merge_unit": return mergeUnit(args);
    case "delete_unit": return deleteUnused('unit', requireNumber(args, 'unit_id'));
    case "delete_food": return deleteUnused('food', requireNumber(args, 'food_id'));
    case "set_recipe_properties": return setRecipeProperties(args);
    default: return null;
  }
}
