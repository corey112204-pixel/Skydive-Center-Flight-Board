import { createAccount } from "../server.mjs";

const missing = ["SDG_ACCOUNT_NAME", "SDG_ACCOUNT_EMAIL", "SDG_ACCOUNT_PASSWORD"].filter(
  (key) => !process.env[key],
);
if (missing.length) {
  console.error(`Missing ${missing.join(", ")}`);
  process.exit(1);
}
const mustChange = process.env.SDG_ACCOUNT_MUST_CHANGE;
try {
  const user = createAccount({
    name: process.env.SDG_ACCOUNT_NAME,
    email: process.env.SDG_ACCOUNT_EMAIL,
    role: process.env.SDG_ACCOUNT_ROLE || "owner",
    password: process.env.SDG_ACCOUNT_PASSWORD,
    mustChangePassword: !(mustChange === "0" || mustChange === "false"),
  });
  console.log(
    JSON.stringify({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      must_change_password: user.must_change_password,
    }),
  );
} catch (error) {
  console.error(error.message || "Could not create account");
  process.exit(1);
}
