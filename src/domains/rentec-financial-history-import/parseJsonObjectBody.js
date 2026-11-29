// Strict JSON-object body parsing for the Rentec financial-history import routes. A
// malformed or non-object body must never silently become a default preview/approval:
// - an empty body means "no options" ({});
// - a malformed JSON body, a JSON array, or any other non-object JSON value is a 400.
// The caller maps a thrown error to a 400 response before Rentec is ever called.
export async function parseJsonObjectBody(request) {
  const text = await request.text();
  if (text.trim() === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed;
}
