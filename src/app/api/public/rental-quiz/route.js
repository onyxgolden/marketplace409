import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  isHoneypotTripped,
  rentalQuizConfig,
  rentalQuizLeadNote,
  validateRentalQuizSubmission,
} from "@/domains/quiz/rentalQuiz";

export const runtime = "nodejs";

// Public (no login) Rental quiz lead intake. Guards, in order:
//   1. gate OFF / owner unpinned / env missing -> 404, indistinguishable
//      from a route that does not exist (Publishing /blog shape)
//   2. honeypot -> silent 200, nothing stored
//   3. allowlist validation (exact questions/options, email shape) -> 400
//   4. rate limit + lead write inside ONE security-definer RPC
//      (rental_quiz_submit): advisory-lock serialized per IP hash,
//      base CRM tables stay anon-revoked and the RPC is service_role-
//      only (anon direct call refused; limits hardcoded in SQL).
// Accepted leads land in CRM as a prospect contact tagged rental-quiz,
// answers + UTM in the note. No email is sent (Jason's word gates that).

function ipHash(request) {
  // Trust the edge-established address only (R21 rule): x-real-ip cannot
  // be forged by the client; the first x-forwarded-for element can.
  const ip = request.headers.get("x-real-ip")?.trim() || "unknown";
  return crypto.createHash("sha256").update(`rental-quiz:${ip}`).digest("hex");
}

export async function POST(request) {
  const config = rentalQuizConfig();
  if (!config) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  try {
    const body = await request.json().catch(() => null);
    if (isHoneypotTripped(body)) {
      return NextResponse.json({ success: true });
    }
    const { errors, value } = validateRentalQuizSubmission(body);
    if (errors.length) {
      return NextResponse.json({ error: errors.join(" ") }, { status: 400 });
    }

    const supabase = createClient(config.url, config.key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await supabase.rpc("rental_quiz_submit", {
      p_owner_id: config.ownerId,
      p_email: value.email,
      p_note: rentalQuizLeadNote(value),
      p_ip_hash: ipHash(request),
    });
    if (error) throw error;
    if (data?.rate_limited) {
      return NextResponse.json(
        { error: "Too many submissions from this address. Please try again later." },
        { status: 429 },
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Rental quiz submit error", error);
    return NextResponse.json(
      { error: "Unable to save your answers. Please try again." },
      { status: 500 },
    );
  }
}
