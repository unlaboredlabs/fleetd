import { execFileSync } from "node:child_process";
import fs from "node:fs";
import config from "./wrangler.json" with { type: "json" };

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
const number = process.argv[2];
if (!/^\d+$/u.test(number)) throw new Error("Expected a pull request number");

async function api(path) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/${path}`, {
    headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
  });
  if (!response.ok) throw new Error(`${path}: Cloudflare ${response.status}`);
  return (await response.json()).result;
}

async function requireLogin(url) {
  const response = await fetch(url, { redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(15000) });
  if (response.status !== 302 || !response.headers.get("location")?.startsWith("https://unlabored.cloudflareaccess.com/cdn-cgi/access/login/")) {
    throw new Error(`Expected Cloudflare Access on ${url}, got ${response.status}`);
  }
}

const { subdomain } = await api(`workers/${config.name}`);
const { deployments } = await api(`scripts/${config.name}/deployments`);
if (!subdomain.previews_enabled || !subdomain.preview_url_suffix) throw new Error("Enable Access-protected Version URLs first");
const current = deployments[0].versions[0].version_id.slice(0, 8);
await requireLogin(`https://${current}${subdomain.preview_url_suffix}`);
const alias = `pr-${number}`;
execFileSync("wrangler", ["versions", "upload", "--no-bundle", "--preview-alias", alias], { stdio: "inherit" });
const url = `https://${alias}${subdomain.preview_url_suffix}`;
await requireLogin(url);
if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, `url=${url}\n`);
if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, `[Private site preview](${url})\n`);
console.log(`Access-protected preview: ${url}`);
