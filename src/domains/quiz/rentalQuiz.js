// FORGE Rental quiz funnel slice 1 (Jason Dec 26, 2026) -- pure domain.
//
// Monarch pattern, honest claims only (sales-ads plan Dec 26): pain hook,
// real-screen collage placeholders (capture list, not mockups of unbuilt
// features), proof line we can prove, 5 questions, email last. Gate OFF
// unless FORGE_RENTAL_QUIZ_ENABLED is exactly "true" AND the lead
// workspace is pinned by FORGE_RENTAL_QUIZ_OWNER_ID -- gate off or
// unpinned = /start/rental and its API 404, zero behavior change.
// No ad spend, no email sending in this slice.

export const RENTAL_QUIZ_HOOK = "You're not a bad landlord. Your spreadsheet is.";
export const RENTAL_QUIZ_HEADLINE = "Rent, deposits, and tenants in one place";
export const RENTAL_QUIZ_PROOF =
  "Built by a landlord who runs his own portfolio on it.";
export const RENTAL_QUIZ_OFFER = "Free for your first unit; founding pricing locked.";
export const RENTAL_QUIZ_TAG = "rental-quiz";
export const RENTAL_QUIZ_SIGNUP_PATH = "/auth";

// Screenshot collage: real FORGE Rental Manager screens, captured at a
// phone-width viewport (~355px) from production (Dec 27, 2026 capture --
// see results/claude/rental-quiz-screenshots-dec27.md in the ops drop).
// Demo/masked data only -- see that file for exactly what each image
// shows and how real data was masked before capture. "maintenance" has
// no image yet: production had zero maintenance requests to capture and
// seeding one just for a screenshot is out of scope for this slice, so
// it stays a text-only placeholder until a real thread exists to shoot.
export const RENTAL_QUIZ_SCREENSHOTS = [
  {
    id: "rent-roll",
    label: "Rent roll",
    caption: "Paid and late at a glance",
    image: "/quiz/rental/rent-roll.png",
  },
  {
    id: "receipt",
    label: "Tenant payment receipt",
    caption: "Every payment, documented",
    image: "/quiz/rental/receipt.png",
  },
  { id: "maintenance", label: "Maintenance thread", caption: "Requests tracked to done" },
];

export const RENTAL_QUIZ_QUESTIONS = [
  {
    id: "doors",
    prompt: "How many doors do you manage?",
    options: ["1", "2–5", "6–20", "21–50", "51+"],
  },
  {
    id: "pay_today",
    prompt: "How do tenants pay you today?",
    options: ["Cash or check", "Cash App / Venmo / Zelle", "Bank transfer", "Property manager collects", "A mix"],
  },
  {
    id: "maintenance",
    prompt: "Who handles maintenance calls?",
    options: ["Me, every time", "A partner or family member", "A handyman or contractor", "A property manager"],
  },
  {
    id: "deposit_record",
    prompt: "Ever lost track of a deposit record?",
    options: ["Yes — it cost me", "Yes — I found it eventually", "Not yet, but I worry", "No, my records are solid"],
  },
  {
    id: "management",
    prompt: "Do you self-manage or use a property manager?",
    options: ["Self-manage", "Property manager", "Both", "Just getting started"],
  },
];

export const RENTAL_QUIZ_RATE_LIMIT = { maxSubmissions: 5, windowSeconds: 3600 };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref"];

export function isRentalQuizGateEnabled(env = process.env) {
  return env?.FORGE_RENTAL_QUIZ_ENABLED === "true";
}

// Full config or null (fail-closed): gate on + pinned owner + Supabase env.
export function rentalQuizConfig(env = process.env) {
  if (!isRentalQuizGateEnabled(env)) return null;
  const ownerId = typeof env.FORGE_RENTAL_QUIZ_OWNER_ID === "string"
    ? env.FORGE_RENTAL_QUIZ_OWNER_ID.trim() : "";
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  // Service-role ONLY (Claude #918 NEEDS CHANGES): the RPC is granted
  // to service_role alone, so a direct anon/PostgREST call with the
  // publishable key is refused by Postgres -- caller-chosen owner_id /
  // rate limits can never bypass this route. Fail closed without it.
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!ownerId || !url || !key) return null;
  return { ownerId, url, key };
}

// Keep only known tracking keys, plain bounded strings. Anything else a
// visitor (or bot) sends is dropped, never stored.
export function sanitizeUtm(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const key of UTM_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      out[key] = value.trim().slice(0, 200);
    }
  }
  return out;
}

export function utmFromSearchParams(searchParams) {
  const raw = {};
  for (const key of UTM_KEYS) {
    const value = searchParams?.get?.(key);
    if (value) raw[key] = value;
  }
  return sanitizeUtm(raw);
}

// Validate a submission against the exact question/option allowlist.
// Returns { errors, value } -- value is null when errors exist. Unknown
// questions, unknown options, missing answers, and bad email all fail;
// extra top-level fields are ignored except the honeypot (route's job).
export function validateRentalQuizSubmission(body) {
  const errors = [];
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    errors.push("Enter a valid email address.");
  }
  const answers = {};
  const raw = body?.answers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("Answer each question to continue.");
  } else {
    for (const question of RENTAL_QUIZ_QUESTIONS) {
      const answer = raw[question.id];
      if (typeof answer !== "string" || !question.options.includes(answer)) {
        errors.push(`Pick an answer for: ${question.prompt}`);
      } else {
        answers[question.id] = answer;
      }
    }
    const known = new Set(RENTAL_QUIZ_QUESTIONS.map((q) => q.id));
    if (Object.keys(raw).some((key) => !known.has(key))) {
      errors.push("One of those answers was not recognized.");
    }
  }
  if (errors.length) return { errors, value: null };
  return {
    errors,
    value: { email, answers, utm: sanitizeUtm(body?.utm) },
  };
}

export function isHoneypotTripped(body) {
  return typeof body?.company === "string" && body.company.trim().length > 0;
}

// Plain-words lead note stored on the CRM contact. Deterministic so the
// RPC note and tests agree; answers are allowlisted values only.
export function rentalQuizLeadNote({ answers, utm }) {
  const lines = ["Rental quiz lead (/start/rental)."];
  for (const question of RENTAL_QUIZ_QUESTIONS) {
    lines.push(`${question.prompt} ${answers[question.id]}`);
  }
  const utmParts = Object.entries(utm || {}).map(([k, v]) => `${k}=${v}`);
  if (utmParts.length) lines.push(`Source: ${utmParts.join(" ")}`);
  return lines.join("\n");
}
