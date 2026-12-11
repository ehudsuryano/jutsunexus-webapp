/**
 * The assistant side of the bridge: finding the action block at the end of an AI reply.
 *
 * The AI (Claude, ChatGPT, Gemini…) can't reach this app (no server, no API key), so it ends a
 * reply with one JSON object marked `"jutsunexus": 2` and a list of actions; the user copies the
 * reply back and reviews every action before it runs (see plan.js). Version 1 — a bare technique
 * object from the Android app's first "Ask Claude" test build — is still read, as one
 * create_technique. Same as the Android app's src/ai/reply.ts.
 *
 * RawAction: { do: string, ...fields as the AI wrote them }
 */

// Any capitalisation, straight or curly quotes: keyboards and chat apps change both.
const MARKER = /["“”]jutsunexus["“”]\s*:/gi;

/** Index of the `}` closing the object that opens at `start`, or -1. Skips braces in strings. */
function closingBrace(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseObject(json) {
  for (const candidate of [json, json.replace(/[“”]/g, '"')]) {
    try {
      const v = JSON.parse(candidate);
      if (v != null && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // try the next form
    }
  }
  return null;
}

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** Placeholder names, so the format description in our own instructions is never taken for a reply. */
const PLACEHOLDER = /^(?:…|\.\.\.|name|the technique'?s name)$/i;

function actionsOf(o) {
  if (Array.isArray(o.actions)) {
    const actions = o.actions
      .filter(isObject)
      .map((a) => ({ ...a, do: String(a.do ?? a.action ?? '').trim().toLowerCase() }))
      .filter((a) => a.do.length > 0);
    return actions.length > 0 ? actions : null;
  }
  // Version 1: the object is itself a technique.
  if (typeof o.name === 'string' && o.name.trim().length > 0 && !PLACEHOLDER.test(o.name.trim())) {
    return [{ ...o, do: 'create_technique' }];
  }
  return null;
}

/**
 * The actions in the AI reply: from the LAST marked block, since a copied conversation may hold
 * earlier drafts. Null when the text has no usable block.
 */
export function parseAiReply(text) {
  const marks = [...String(text || '').matchAll(MARKER)].map((m) => m.index ?? 0).reverse();
  for (const mark of marks) {
    // The marker is usually the first key, right after the opening brace; if the AI put it
    // after "actions", the nearest brace is an action's, so widen outwards until one fits.
    let start = text.lastIndexOf('{', mark);
    for (let tries = 0; start >= 0 && tries < 200; tries++) {
      const end = closingBrace(text, start);
      if (end > mark) {
        const o = parseObject(text.slice(start, end + 1));
        const actions = o ? actionsOf(o) : null;
        if (actions) return actions;
      }
      start = start > 0 ? text.lastIndexOf('{', start - 1) : -1;
    }
  }
  return null;
}
