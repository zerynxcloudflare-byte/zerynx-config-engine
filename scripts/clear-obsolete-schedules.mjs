const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
if (!accountId || !apiToken) throw new Error("Missing Cloudflare account credentials");

const workerNames = [
  "zerynx-config-engine",
  "zerynx-edge-engine",
  "zerynx-config-core",
  "zerynx-config-live",
  "zerynx-config-prod",
  "zerynx-config-final",
  "zerynx-minimal-probe-bound",
  "zerynx-vless-prod",
  "zerynx-config-engine-prod",
  "zerynx-config-center-prod",
  "zerynx-config-binding-probe"
];

for (const name of workerNames) {
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + name + "/schedules",
    {
      method: "PUT",
      headers: { authorization: "Bearer " + apiToken, "content-type": "application/json" },
      body: "[]"
    }
  );
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404) {
    console.log("No existing schedule for " + name + "; skipped.");
    continue;
  }
  if (!response.ok || !payload.success) {
    throw new Error("Could not clear cron schedules for " + name + ": " + JSON.stringify(payload.errors || response.status));
  }
  console.log("Cleared cron schedules for " + name + ".");
}
