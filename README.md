# Cloud Notepad

An auto-saving web notepad powered by Cloudflare Workers and Workers KV.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create a Cloudflare KV namespace:
   ```bash
   npx wrangler kv namespace create NOTES
   ```

3. Paste the returned namespace `id` into `wrangler.jsonc`.

4. Run locally:
   ```bash
   npm run dev
   ```

## Deploy with GitHub Actions

Add these two secrets to your GitHub repository (**Settings → Secrets and variables → Actions**):

- `CLOUDFLARE_API_TOKEN` (created using the **Edit Cloudflare Workers** template)
- `CLOUDFLARE_ACCOUNT_ID` (from your Cloudflare Workers & Pages overview)

Pushing to `main` will automatically deploy the Worker.
