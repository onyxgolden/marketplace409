import { notFound } from "next/navigation";
import {
  RENTAL_QUIZ_HEADLINE,
  RENTAL_QUIZ_HOOK,
  rentalQuizConfig,
  utmFromSearchParams,
} from "@/domains/quiz/rentalQuiz";
import RentalQuiz from "@/components/quiz/RentalQuiz";

// Public Rental quiz landing (slice 1). Gate OFF (default) or owner
// unpinned = 404 before any rendering, same fail-closed shape as /blog.
export const dynamic = "force-dynamic";

export const metadata = {
  title: `${RENTAL_QUIZ_HOOK} | FORGE Rental`,
  description: RENTAL_QUIZ_HEADLINE,
  robots: { index: false, follow: false },
};

export default async function RentalQuizPage({ searchParams }) {
  if (!rentalQuizConfig()) notFound();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries((await searchParams) || {})) {
    if (typeof value === "string") params.set(key, value);
  }
  return <RentalQuiz utm={utmFromSearchParams(params)} />;
}
