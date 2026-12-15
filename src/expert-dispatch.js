import { evaluateExpertUse } from "./expert-use.js";

export function checkExpertDispatch(request, decision, environment) {
  const eligibility = evaluateExpertUse(request, decision, environment);
  if (eligibility !== "eligible_by_declaration") {
    return {
      eligible: false,
      reason: "expert use is not eligible by declaration",
    };
  }
  return {
    eligible: true,
    role: request.role,
    model: request.model,
    scope: request.scope,
  };
}
