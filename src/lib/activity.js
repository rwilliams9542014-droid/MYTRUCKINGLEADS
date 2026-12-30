import { apiRequest } from "./api";
export function reportView(kind, count) {
  return apiRequest("/api/billing/view", {
    method: "POST",
    body: JSON.stringify({ kind, count }),
  }).catch(() => {});
}
