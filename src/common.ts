// Shared configuration, HTTP clients and helpers used by every tool module.

import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import axios, { AxiosInstance } from 'axios';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

// --- Configuration ---
const TANDOOR_URL = process.env.TANDOOR_URL;
// check if TANDOOR_API_TOKEN is empty, and if so, copy TANDOOR_API_KEY to TANDOOR_API_TOKEN
// cline likes to use KEY for the token, but Tandoor uses TOKEN
const TANDOOR_API_TOKEN = process.env.TANDOOR_API_TOKEN
  ? process.env.TANDOOR_API_TOKEN
  : process.env.TANDOOR_API_KEY;

if (!TANDOOR_URL) {
  console.error("[Error] TANDOOR_URL environment variable is required.");
  process.exit(1);
}
if (!TANDOOR_API_TOKEN) {
  console.error("[Error] TANDOOR_API_TOKEN environment variable is required.");
  process.exit(1);
}

export type ToolResult = { content: { type: string; text: string }[] };

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

// --- Axios Instances ---
export const apiClient: AxiosInstance = axios.create({
  baseURL: TANDOOR_URL,
  headers: {
    'Authorization': `Bearer ${TANDOOR_API_TOKEN}`,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  }
});

// Separate client for PUT /api/recipe/{id}/image/. That endpoint declares
// parser_classes=[MultiPartParser] and accepts multipart/form-data ONLY, but
// apiClient above sets 'Content-Type: application/json' on every request — and
// axios, seeing a JSON content type, serialises a FormData body to JSON rather
// than streaming it. Tandoor then answers with an opaque 400 that reads like a
// validation error but is really a content-type mismatch. This client simply
// omits the content type so axios emits a real multipart body with a boundary.
export const uploadClient: AxiosInstance = axios.create({
  baseURL: TANDOOR_URL,
  headers: {
    'Authorization': `Bearer ${TANDOOR_API_TOKEN}`,
    'Accept': 'application/json',
  }
});

// --- Argument helpers ---

export function requireArgs(args: unknown): Record<string, any> {
  if (!args || typeof args !== 'object' || args === null) {
    throw new McpError(ErrorCode.InvalidParams, "Invalid arguments object.");
  }
  return args as Record<string, any>;
}

export function requireNumber(args: Record<string, any>, key: string): number {
  if (typeof args[key] !== 'number') {
    throw new McpError(ErrorCode.InvalidParams, `Missing or invalid required argument: ${key} (number).`);
  }
  return args[key] as number;
}

export function requireString(args: Record<string, any>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new McpError(ErrorCode.InvalidParams, `Missing or invalid required argument: ${key} (non-empty string).`);
  }
  return value;
}

// Collect only the fields the caller actually supplied, so a PATCH never blanks
// a field that simply went unmentioned. null counts as "not supplied": some MCP
// transports normalise an omitted optional argument to an explicit null.
export function collectOptional(args: Record<string, any>, keys: string[]): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const key of keys) {
    if (args[key] !== undefined && args[key] !== null) payload[key] = args[key];
  }
  return payload;
}

// Mirrors the error shape used by add_shopping_list_item: surface Tandoor's own
// response body, which is where the useful validation detail lives.
export function apiError(action: string, err: any): McpError {
  const errorDetail = err.response?.data ? JSON.stringify(err.response.data) : 'No response data';
  return new McpError(ErrorCode.InternalError, `${action}: ${err.message} - API Response: ${errorDetail}`);
}

export function isNotFound(err: any): boolean {
  return axios.isAxiosError(err) && err.response?.status === 404;
}

// --- Pagination ---

export interface Page<T = any> {
  count: number;
  results: T[];
  page: number;
  pageSize: number;
  hasNext: boolean;
}

// Tandoor's DefaultPagination caps page_size at 200 (recipes: 100) and silently
// clamps anything larger, so a caller asking for more must follow `next`.
export const MAX_PAGE_SIZE = 200;
export const MAX_RECIPE_PAGE_SIZE = 100;

export async function fetchPage(path: string, params: Record<string, any>, page: number, pageSize: number): Promise<Page> {
  console.error(`[API] GET ${path} - page ${page}, page_size ${pageSize}, params ${JSON.stringify(params)}`);
  const response = await apiClient.get(path, {
    params: { ...params, page, page_size: pageSize },
    // Repeat array params (keywords_or=1&keywords_or=2) the way DRF expects.
    paramsSerializer: { indexes: null },
  });
  const data = response.data;
  // Some endpoints answer with a bare array when pagination is disabled.
  if (Array.isArray(data)) {
    return { count: data.length, results: data, page: 1, pageSize: data.length, hasNext: false };
  }
  const results = data?.results || [];
  return {
    count: typeof data?.count === 'number' ? data.count : results.length,
    results,
    page,
    pageSize,
    hasNext: Boolean(data?.next),
  };
}

// Follow `next` until the collection is exhausted.
export async function fetchAll(path: string, params: Record<string, any> = {}, pageSize: number = MAX_PAGE_SIZE): Promise<any[]> {
  const all: any[] = [];
  // Hard stop so a server that always reports `next` cannot loop forever.
  for (let page = 1; page <= 500; page++) {
    const current = await fetchPage(path, params, page, pageSize);
    all.push(...current.results);
    if (!current.hasNext || current.results.length === 0) break;
  }
  return all;
}

// Run `worker` over `items` with a bounded number of requests in flight.
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

// --- Recipe image upload (shared by set_recipe_image and create_tandoor_recipe) ---

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

function appendImageBuffer(form: FormData, buffer: Buffer, fileName: string, mimeType: string): void {
  form.append('image', new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName);
  console.error(`[Info] Uploading ${buffer.length} byte(s) from "${fileName}" as ${mimeType}`);
}

export interface ImageSource {
  filePath?: string | null;
  imageUrl?: string | null;
  fileBase64?: string | null;
  mimeType?: string | null;
}

// Uploads an image to a recipe and returns the attached image URL. Throws an
// McpError when nothing attached.
export async function setRecipeImage(recipeId: number, source: ImageSource): Promise<string> {
  const { filePath, imageUrl, fileBase64 } = source;

  // Truthy, not `!== undefined`: some MCP transports normalise an omitted
  // optional argument to an explicit `null` rather than dropping the key, and
  // `null !== undefined` would miscount it as "provided".
  const providedCount = [filePath, imageUrl, fileBase64].filter((v) => !!v).length;
  if (providedCount !== 1) {
    throw new McpError(ErrorCode.InvalidParams, "Provide exactly one of file_path, image_url, or file_base64.");
  }

  const form = new FormData();
  if (filePath) {
    let fileBuffer: Buffer;
    try {
      fileBuffer = await readFile(filePath);
    } catch (err: any) {
      throw new McpError(ErrorCode.InvalidParams, `Could not read image file "${filePath}": ${err.message}`);
    }
    const mimeType = IMAGE_MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
    appendImageBuffer(form, fileBuffer, basename(filePath), mimeType);
  } else if (fileBase64) {
    const fileBuffer = Buffer.from(fileBase64, 'base64');
    if (fileBuffer.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, "file_base64 decoded to zero bytes.");
    }
    const mimeType = source.mimeType || 'image/png';
    const extension = Object.entries(IMAGE_MIME_TYPES).find(([, mt]) => mt === mimeType)?.[0] || '.png';
    appendImageBuffer(form, fileBuffer, `upload${extension}`, mimeType);
  } else {
    form.append('image_url', imageUrl as string);
  }

  const url = `/api/recipe/${recipeId}/image/`;
  console.error(`[API] PUT ${url} - multipart/form-data (${imageUrl ? 'image_url' : 'file upload'})`);
  try {
    const response = await uploadClient.put(url, form);
    console.error(`[API] PUT ${url} - Status: ${response.status}`);
  } catch (err: any) {
    console.error(`[Error] Failed to set image on recipe ${recipeId}:`, err);
    if (isNotFound(err)) {
      throw new McpError(ErrorCode.InvalidParams, `Recipe with ID ${recipeId} not found.`);
    }
    throw apiError(`Failed to set image on recipe ID ${recipeId}`, err);
  }

  // Tandoor catches UnidentifiedImageError, MissingSchema and bare Exception
  // inside the image_url branch, prints them and carries on, returning 200 with
  // no image attached. A 200 therefore proves nothing — read the recipe back
  // and check.
  console.error(`[API] GET /api/recipe/${recipeId}/ - Verifying image actually attached`);
  let attachedImage: string | null = null;
  try {
    const verifyResponse = await apiClient.get(`/api/recipe/${recipeId}/`);
    attachedImage = verifyResponse.data?.image ?? null;
  } catch (err: any) {
    console.error(`[Error] Failed to verify image on recipe ${recipeId}:`, err);
    throw apiError(`Set image on recipe ID ${recipeId} but could not verify the result`, err);
  }

  if (!attachedImage) {
    const failMsg = `Tandoor accepted the request but recipe ID ${recipeId} still has no image. ${imageUrl ? "Tandoor fetches image_url server-side through its SSRF guard and silently swallows fetch/decode failures — a private or LAN URL will fail this way. Try file_path instead." : "The uploaded file may not be a decodable image."}`;
    console.error(`[Error] ${failMsg}`);
    throw new McpError(ErrorCode.InternalError, failMsg);
  }
  return attachedImage;
}
