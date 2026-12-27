"use client";

import { useMemo, useState } from "react";
import {
  RENTAL_QUIZ_HEADLINE,
  RENTAL_QUIZ_HOOK,
  RENTAL_QUIZ_OFFER,
  RENTAL_QUIZ_PROOF,
  RENTAL_QUIZ_QUESTIONS,
  RENTAL_QUIZ_SCREENSHOTS,
  RENTAL_QUIZ_SIGNUP_PATH,
} from "@/domains/quiz/rentalQuiz";

// Rental quiz funnel (slice 1): hook + screenshot collage placeholders +
// 5 questions with progress, email last, then signup link. 360px-safe:
// single column, 44px+ tap targets, no horizontal scroll. Answers post
// to /api/public/rental-quiz, which lands a CRM lead tagged rental-quiz.
export default function RentalQuiz({ utm = {} }) {
  const totalSteps = RENTAL_QUIZ_QUESTIONS.length + 1; // + email step
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState({});
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState(""); // honeypot, humans never see it
  const [status, setStatus] = useState("idle"); // idle|sending|done|error
  const [error, setError] = useState("");

  const progress = useMemo(
    () => Math.round(((status === "done" ? totalSteps : step) / totalSteps) * 100),
    [step, status, totalSteps],
  );

  function pick(questionId, option) {
    setAnswers((prev) => ({ ...prev, [questionId]: option }));
    setError("");
    setStep((prev) => Math.min(prev + 1, RENTAL_QUIZ_QUESTIONS.length));
  }

  async function submit(event) {
    event.preventDefault();
    setStatus("sending");
    setError("");
    try {
      const response = await fetch("/api/public/rental-quiz", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, answers, utm, company }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setStatus("error");
        setError(data.error || "Something went wrong. Please try again.");
        return;
      }
      setStatus("done");
    } catch {
      setStatus("error");
      setError("Something went wrong. Please try again.");
    }
  }

  const question = RENTAL_QUIZ_QUESTIONS[step];

  return (
    <main style={{ maxWidth: 640, margin: "0 auto", padding: "24px 16px 48px", boxSizing: "border-box" }}>
      <h1 style={{ fontSize: 30, lineHeight: 1.2, margin: "0 0 8px" }}>{RENTAL_QUIZ_HOOK}</h1>
      <p style={{ fontSize: 18, margin: "0 0 4px" }}>{RENTAL_QUIZ_HEADLINE}</p>
      <p style={{ color: "#555", margin: "0 0 4px" }}>{RENTAL_QUIZ_PROOF}</p>
      <p style={{ fontWeight: 600, margin: "0 0 20px" }}>{RENTAL_QUIZ_OFFER}</p>

      <div
        aria-label="App screenshots"
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginBottom: 24 }}
      >
        {RENTAL_QUIZ_SCREENSHOTS.map((shot) => (
          <figure
            key={shot.id}
            style={{ margin: 0, border: "1px solid #ddd", borderRadius: 12, padding: 16, minHeight: 140, boxSizing: "border-box" }}
          >
            {shot.image ? (
              // Small static marketing screenshot -- next/image isn't worth
              // the setup here (fixed-size public asset, no responsive srcset).
              <img
                src={shot.image}
                alt={shot.label}
                style={{
                  display: "block", width: "100%", height: 120, objectFit: "cover",
                  objectPosition: "top", borderRadius: 8, marginBottom: 10,
                }}
              />
            ) : null}
            <div style={{ fontWeight: 700, marginBottom: 6 }}>{shot.label}</div>
            <figcaption style={{ color: "#555", fontSize: 14 }}>{shot.caption}</figcaption>
          </figure>
        ))}
      </div>

      {status === "done" ? (
        <section aria-live="polite">
          <h2 style={{ fontSize: 22 }}>You&apos;re in.</h2>
          <p>Your answers are saved. Create your account to put your first unit on FORGE Rental — free.</p>
          <a
            href={RENTAL_QUIZ_SIGNUP_PATH}
            style={{
              display: "inline-flex", alignItems: "center", minHeight: 48,
              padding: "0 24px", borderRadius: 10, background: "#111", color: "#fff",
              textDecoration: "none", fontWeight: 700,
            }}
          >
            Create my account
          </a>
        </section>
      ) : (
        <section>
          <div aria-label={`Step ${Math.min(step + 1, totalSteps)} of ${totalSteps}`}>
            <p style={{ color: "#555", margin: "0 0 6px", fontSize: 14 }}>
              Step {Math.min(step + 1, totalSteps)} of {totalSteps}
            </p>
            <div style={{ height: 8, background: "#eee", borderRadius: 999, overflow: "hidden", marginBottom: 20 }}>
              <div style={{ height: "100%", width: `${progress}%`, background: "#111", transition: "width 200ms" }} />
            </div>
          </div>

          {question ? (
            <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
              <legend style={{ fontSize: 20, fontWeight: 700, marginBottom: 12 }}>{question.prompt}</legend>
              <div style={{ display: "grid", gap: 10 }}>
                {question.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => pick(question.id, option)}
                    aria-pressed={answers[question.id] === option}
                    style={{
                      minHeight: 48, textAlign: "left", padding: "12px 16px",
                      borderRadius: 10, border: "1px solid #ccc", background: "#fff",
                      fontSize: 16, cursor: "pointer",
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
              {step > 0 && (
                <button
                  type="button"
                  onClick={() => setStep(step - 1)}
                  style={{ marginTop: 16, minHeight: 44, background: "none", border: 0, textDecoration: "underline", cursor: "pointer", fontSize: 15 }}
                >
                  Back
                </button>
              )}
            </fieldset>
          ) : (
            <form onSubmit={submit}>
              <label htmlFor="rental-quiz-email" style={{ display: "block", fontSize: 20, fontWeight: 700, marginBottom: 12 }}>
                Where should we send your setup?
              </label>
              <input
                id="rental-quiz-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@example.com"
                style={{
                  width: "100%", minHeight: 48, padding: "12px 16px", fontSize: 16,
                  borderRadius: 10, border: "1px solid #ccc", boxSizing: "border-box", marginBottom: 12,
                }}
              />
              {/* Honeypot: hidden from humans, bots fill it and get swallowed. */}
              <input
                type="text"
                name="company"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                value={company}
                onChange={(event) => setCompany(event.target.value)}
                style={{ position: "absolute", left: -9999, width: 1, height: 1, opacity: 0 }}
              />
              {error && <p role="alert" style={{ color: "#b00020" }}>{error}</p>}
              <button
                type="submit"
                disabled={status === "sending"}
                style={{
                  width: "100%", minHeight: 52, borderRadius: 10, border: 0,
                  background: "#111", color: "#fff", fontSize: 17, fontWeight: 700, cursor: "pointer",
                }}
              >
                {status === "sending" ? "Saving…" : "Save my answers"}
              </button>
              <button
                type="button"
                onClick={() => setStep(RENTAL_QUIZ_QUESTIONS.length - 1)}
                style={{ marginTop: 8, minHeight: 44, background: "none", border: 0, textDecoration: "underline", cursor: "pointer", fontSize: 15 }}
              >
                Back
              </button>
            </form>
          )}
        </section>
      )}
    </main>
  );
}
