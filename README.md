# Tandoor MCP Server

A Model Context Protocol (MCP) server for interacting with [Tandoor Recipe Manager](https://github.com/TandoorRecipes/recipes).

<img src="icon.jpg" width=20% height=20% alt="img generated with Gemini">

## Current Status

- ✅ **create_tandoor_recipe**: Successfully implemented and tested
- ✅ **create_tandoor_meal_plan**: Successfully implemented and tested
- ✅ **get_recipes**: Successfully implemented and tested
- ✅ **get_meal_plans**: Successfully implemented and tested
- ✅ **get_recipe_details**: Implemented
- ✅ **get_meal_types**: Implemented
- ✅ **get_keywords**: Implemented
- ✅ **get_foods**: Implemented
- ✅ **get_units**: Implemented
- ✅ **get_shopping_list**: Implemented
- ✅ **add_shopping_list_item**: Implemented (with name lookup)
- ✅ **update_shopping_list_item**: Implemented
- ✅ **remove_shopping_list_item**: Implemented

## Features

- Create recipes in Tandoor with ingredients and instructions
- Add recipes to meal plans for specific dates and meal types
- Search for recipes using various criteria (name, keywords, foods, rating)
- Retrieve meal plans filtered by date range and meal type
- Retrieve full details for a specific recipe
- List available meal types, keywords, foods, and units
- Manage shopping list items (view, add, update, remove)

## Setup

1. Install dependencies:
   ```
   npm install
   ```

2. Build the server:
   ```
   npm run build
   ```

3. Run the server manually (for testing):
   ```
   # Windows PowerShell
   $env:TANDOOR_URL = "https://your-tandoor-instance.com"
   $env:TANDOOR_API_TOKEN = "your-api-token"
   node .\build\index.js
   
   # Windows CMD
   set TANDOOR_URL=https://your-tandoor-instance.com
   set TANDOOR_API_TOKEN=your-api-token
   node .\build\index.js
   
   # Linux/macOS
   TANDOOR_URL=https://your-tandoor-instance.com TANDOOR_API_TOKEN=your-api-token node ./build/index.js
   ```

4. Configure in MCP settings:
   ```json
   {
     "mcpServers": {
       "tandoor": {
         "command": "node",
         "args": ["path/to/tandoor-mcp-server/build/index.js"],
         "env": {
           "TANDOOR_URL": "https://your-tandoor-instance.com",
           "TANDOOR_API_TOKEN": "your-api-token"
         },
         "disabled": false,
         "autoApprove": []
       }
     }
   }
   ```


5. If you want everything autoApprove...
```json
      "autoApprove": [
        "add_shopping_list_item",
        "create_tandoor_meal_plan",
        "create_tandoor_recipe",
        "get_foods",
        "get_keywords",
        "get_meal_plans",
        "get_meal_types",
        "get_recipe_details",
        "get_recipes",
        "get_recipes",
        "get_shopping_list",
        "get_units",
        "remove_shopping_list_item",
        "update_shopping_list_item"
      ]

```

6. Add `./.clinerules` to your project directory
- optionally also add `./memory-bank` with a markdown or text file list of foods you like or dislike in case you'd like suggestions for meals from the assistant.


## Available Tools

### create_tandoor_recipe

Creates a recipe in one call: steps, keywords, times, source URL, image and per-serving nutrition.

**Parameters:**
- `name` (string, required): The name of the recipe.
- `steps` (array): Steps in order, each `{name, instruction, time, ingredients}`. Give this **or** the two `*_block` fields.
- `ingredients_block` / `instructions_block` (string): Single-step form, one ingredient per line.
- `description`, `servings`, `servings_text`, `working_time`, `waiting_time`, `source_url` (optional).
- `keywords` (array, optional): Keyword IDs or names. Names match case-insensitively; unknown names are created.
- `image_path` or `image_url` (string, optional): Image to attach after the recipe is created.
- `calories`, `protein`, `carbs`, `fat` (number, optional) and `other` (array, optional): Per-serving values, stored as recipe properties (see `set_recipe_properties`).
- `allow_new` (boolean, default `true`): When `false`, fail and create nothing if any ingredient would add a new food or unit.

**Ingredient entries** (in `steps[].ingredients`, `ingredients_block` and `parse_ingredients`) are one of:
- a text line, e.g. `"900 g chicken bone broth, 32 oz"` — parsed by Tandoor's own parser;
- a group header: a line ending in a colon (`"SAUCE:"`) or `{"header": "Sauce"}`;
- a pre-split ingredient that skips the parser: `{"food": "Garlic", "unit": "tbsp", "amount": 2, "note": "minced"}` (`food`/`unit` take a name or an ID).

Tandoor's parser looks foods and units up case-sensitively and creates one on a miss. This server compares the
parser's result against the catalogue as it was before the call: a new record that only differs from an existing
one by case or trailing punctuation (`garlic` vs `Garlic`, `parmesan cheese,` vs `Parmesan Cheese`) is mapped onto
the existing record and removed again. Records that are genuinely new are listed in the result.

**Example:**
```json
{
  "name": "Chicken Soup",
  "servings": 4,
  "working_time": 15,
  "waiting_time": 30,
  "source_url": "https://example.com/chicken-soup.pdf",
  "keywords": ["Dinner", "High Protein"],
  "calories": 410, "protein": 38, "carbs": 22, "fat": 14,
  "steps": [
    {"name": "Broth", "instruction": "Simmer the broth with the garlic.", "time": 20,
     "ingredients": ["900 g chicken bone broth, 32 oz", "2 cloves garlic, minced"]},
    {"name": "Serve", "instruction": "Top and serve.",
     "ingredients": ["TOPPING:", "30 g parmesan cheese", {"food": "basil pesto", "unit": "tbsp", "amount": 1}]}
  ]
}
```

### update_recipe_steps

Replaces all of a recipe's steps (and their ingredients), leaving everything else untouched.

**Parameters:**
- `recipe_id` (integer, required)
- `steps` (array, required): Same format as `create_tandoor_recipe`.
- `allow_new` (boolean, default `true`)

### parse_ingredients

Shows what ingredient lines parse to — amount, unit, food, note — and flags every food or unit that does not exist yet.

**Parameters:**
- `lines` (array, required): Ingredient entries (see above).
- `dry_run` (boolean, default `true`): Leave nothing behind. Tandoor's parser creates foods and units while parsing, so a dry run deletes the ones this call created.

### find_food

Looks food names up against every food, returning `exact` (case-insensitive, name or plural) and scored `near` matches.

**Parameters:**
- `name` (string) or `names` (array of strings): Check a whole recipe's foods in one call.
- `max_near` (integer, optional, default 8)

### find_duplicate_foods

Read-only report of likely duplicates (case, punctuation, plural, word order, close names) and of names that look like
parser accidents (`1 teaspoon red pepper flakes`, `basil pesto,`). Each food carries its recipe count.

**Parameters:**
- `similarity` (number, optional, default 0.85): Threshold for "similar name" groups.

### merge_unit / delete_unit / delete_food

- `merge_unit` (`unit_id`, `target_unit_id`): Repoints every ingredient at the target unit and deletes the source.
- `delete_unit` (`unit_id`) and `delete_food` (`food_id`): Delete a record no recipe uses. Both refuse when a recipe
  still uses the record — merge instead.

### set_recipe_properties

Stores per-serving nutrition in Tandoor's recipe properties (the recipe's Properties table; totals scale with servings).

**Parameters:**
- `recipe_id` (integer, required)
- `calories`, `protein`, `carbs`, `fat` (number, optional)
- `other` (array, optional): e.g. `[{"name": "Fiber", "amount": 6, "unit": "g"}]`

Properties not mentioned keep their values; missing property types are created.

### create_tandoor_meal_plan

Adds one or more recipes to the Tandoor meal plan for a specific date and meal type.

**Parameters:**
- `title` (string, optional): Title for the meal plan entry.
- `recipes` (array, required): Array of recipe names or IDs to add to the plan.
- `start_date` (string, required): The date for the meal plan entry (YYYY-MM-DD).
- `meal_type` (string, required): The name of the meal type (e.g., 'Dinner', 'Lunch').
- `servings` (number, optional): Number of servings for the meal plan entry (default: 1).
- `note` (string, optional): Note for the meal plan entry.

**Example:**
```json
{
  "title": "Friday Dinner",
  "recipes": [123, "Simple Pasta"],
  "start_date": "2025-03-29",
  "meal_type": "Dinner",
  "servings": 2,
  "note": "Quick dinner for Friday night."
}
```

### get_recipes

Searches for recipes. Returns the total count and supports paging.

**Parameters:**
- `query` (string, optional): Fuzzy search term for recipe names.
- `name_exact` (string, optional): Only recipes whose name equals this, ignoring case.
- `source_url` (string, optional): Only recipes with this source URL. Tandoor cannot filter on it server-side, so each candidate recipe is fetched; combine with `query` or `keywords` on a large collection.
- `keywords` (array of integers, optional): Keyword IDs (match ANY).
- `foods` (array of integers, optional): Food IDs (match ANY).
- `rating` (integer, optional): Exact rating (0-5).
- `has_image` (boolean, optional): Client-side filter on the fetched page.
- `limit` (integer, optional): Recipes per page (default 10, max 100).
- `page` (integer, optional): Page number (default 1).

**Example:**
```json
{
  "query": "chicken",
  "keywords": [5, 12],
  "rating": 4,
  "limit": 5
}
```

### get_meal_plans

Retrieve meal plan entries from Tandoor, optionally filtering by date range and meal type.

**Parameters:**
- `from_date` (string, optional): Start date (YYYY-MM-DD) to filter meal plans (inclusive).
- `to_date` (string, optional): End date (YYYY-MM-DD) to filter meal plans (inclusive).
- `meal_type_id` (integer, optional): Meal Type ID to filter by.

**Example:**
```json
{
  "from_date": "2025-03-01",
  "to_date": "2025-03-31",
  "meal_type_id": 1
}
```

### get_recipe_details

Retrieves a recipe.

**Parameters:**
- `recipe_id` (integer, required): The ID of the recipe to retrieve.
- `compact` (boolean, optional, default `false`): Return only steps, ingredients (amount, unit, food id and name, note), keywords, times and nutrition. The full payload nests a complete food record under every ingredient and can be very large.

**Example:**
```json
{
  "recipe_id": 123
}
```

### get_meal_types

List all available meal types in Tandoor.

**Parameters:** None

**Example:**
```json
{}
```

### get_keywords

List or search for keywords.

**Parameters:**
- `query` (string, optional): Optional search term for keyword name.
- `root` (integer, optional): Optional ID to get first-level children (0 for root).
- `tree` (integer, optional): Optional ID to get all children in a tree.
- `page` (integer, optional): Page number (default 1).
- `page_size` (integer, optional): Results per page (default 50, max 200).
- `all` (boolean, optional): Return every result, following all pages.

**Example:**
```json
{
  "query": "italian"
}
```

### get_foods

List or search for foods.

**Parameters:**
- `query` (string, optional): Optional search term for food name.
- `root` (integer, optional): Optional ID to get first-level children (0 for root).
- `tree` (integer, optional): Optional ID to get all children in a tree.
- `page` (integer, optional): Page number (default 1).
- `page_size` (integer, optional): Results per page (default 50, max 200).
- `all` (boolean, optional): Return every result, following all pages.

**Example:**
```json
{
  "query": "chicken breast"
}
```

### get_units

List or search for units.

**Parameters:**
- `query` (string, optional): Optional search term for unit name.
- `page` (integer, optional): Page number (default 1).
- `page_size` (integer, optional): Results per page (default 50, max 200).
- `all` (boolean, optional): Return every result, following all pages.

**Example:**
```json
{
  "query": "gram"
}
```

### get_shopping_list

Retrieve the current shopping list items.

**Parameters:**
- `checked` (string, optional): Filter by checked status ("true", "false", "both", "recent"). Defaults to "recent".

**Example:**
```json
{
  "checked": "false" 
}
```

### add_shopping_list_item

Add an item to the shopping list, allowing food/unit names or IDs.

**Parameters:**
- `food_name_or_id` (string or integer, required): The name or ID of the food item.
- `amount` (string, required): The amount needed (e.g., '1', '2.5', '1/2').
- `unit_name_or_id` (string or integer, required): The name or ID of the unit (e.g., 'cup', 'g', 5).
- `note` (string, optional): Optional note for the item.

**Example (using names):**
```json
{
  "food_name_or_id": "Chicken Breast",
  "amount": "500",
  "unit_name_or_id": "g",
  "note": "For stir-fry"
}
```
**Example (using IDs):**
```json
{
  "food_name_or_id": 42,
  "amount": "2",
  "unit_name_or_id": 15
}
```

### update_shopping_list_item

Update an existing shopping list item (e.g., check/uncheck, change amount).

**Parameters:**
- `item_id` (integer, required): The ID of the shopping list item to update.
- `amount` (string, optional): Optional new amount.
- `unit_id` (integer, optional): Optional new unit ID.
- `checked` (boolean, optional): Optional new checked status.
- `note` (string, optional): Optional new note.

**Example (checking off an item):**
```json
{
  "item_id": 101,
  "checked": true
}
```

### remove_shopping_list_item

Remove an item from the shopping list.

**Parameters:**
- `item_id` (integer, required): The ID of the shopping list item to remove.

**Example:**
```json
{
  "item_id": 102
}
```

## Testing

```
npm test
```

builds the server and runs it against an in-memory mock of Tandoor's API (`test/mock-tandoor.mjs`). No Tandoor
instance or API token is needed and nothing real is modified.

`npm run test:live` runs the older interactive script (`test.js`) against the instance in `TANDOOR_URL`.

## Implementation Notes

The Tandoor API has some specific requirements for creating meal plans:

1. The `from_date` field must include a time component (`YYYY-MM-DDT00:00:00`)
2. The `recipe` field must be an object with `id`, `name`, and `keywords` properties
3. The `meal_type` field must be an object with `id` and `name` properties
4. The `servings` field must be a string, not a number

These requirements are handled automatically by the MCP server.

## Troubleshooting

If you encounter issues with the MCP server:

1. Ensure the server is running and showing `[Setup] Tandoor MCP server running on stdio.`
2. Check that your Tandoor URL and API token are correct
3. Look for error messages in the terminal where the server is running
4. Verify that the meal type names match exactly what's in your Tandoor instance
5. Use the test script to verify server functionality outside of the MCP system
6. Try running the server manually and check the console output for detailed error messages
