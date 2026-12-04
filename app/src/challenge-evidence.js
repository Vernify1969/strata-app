export const CHALLENGE_STAGES = ["challenge1", "challenge2"];

export function challengeStageForReview(jobStage) {
  if (jobStage === "review0") return "challenge1";
  if (jobStage === "review1") return "challenge2";
  return "";
}

export function fixRoundLabel(index) {
  return index === 0 ? "First fix request" : "Final fix request (re-clean)";
}