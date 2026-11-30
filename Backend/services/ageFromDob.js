// H15/M1: UTC age in years from an ISO YYYY-MM-DD date of birth.
// Returns the age, or null when the value is not a valid past date.
// The birthday must already have occurred this year to count.
//
// Shared by routes/auth.js (signup/complete, profile/dob) and
// middleware/requireUser.js (server-side age gate) — one definition,
// so the gate and the signup check can never disagree.
const ageYearsFromDob = (dob, nowMs = Date.now()) => {
  if (typeof dob !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [y, m, d] = dob.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return null;
  }
  const now = new Date(nowMs);
  let age = now.getUTCFullYear() - y;
  const hadBirthday =
    now.getUTCMonth() + 1 > m || (now.getUTCMonth() + 1 === m && now.getUTCDate() >= d);
  if (!hadBirthday) age -= 1;
  return age < 0 ? null : age;
};

module.exports = { ageYearsFromDob };
