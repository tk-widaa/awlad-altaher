'use strict';

/**
 * Resiliently extracts a JSON object from an LLM response that may include
 * markdown fences or brief preamble/postscript text.
 */
function extractJsonObject(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Empty model response');
  }
  let cleaned = text.trim();

  // Strip fenced ```json ... ``` blocks when wrapping the whole response
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to balanced-brace scanner
  }

  const start = cleaned.indexOf('{');
  if (start === -1) {
    throw new Error(`Response does not contain a JSON object. Preview: ${cleaned.slice(0, 140)}`);
  }

  let depth = 0;
  let inString = false;
  let escape = false;
  let end = -1;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }

  if (end === -1) {
    throw new Error(`Unclosed JSON object in response. Preview: ${cleaned.slice(start, start + 140)}`);
  }

  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (err) {
    throw new Error(`Failed to parse JSON: ${err.message}`);
  }
}

module.exports = { extractJsonObject };
