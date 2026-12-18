# On-page editor: one-time setup

The owners edit the site on the page itself: click words to change them, click a photo to swap it, move,
copy or remove sections, add sections from ready-styled blocks, and add new pages from templates. Nothing
changes on the live site until they press **Publish**. Each publish is one commit to this repository (so every
change can be undone in GitHub), and the site republishes itself in about a minute.

It runs on a free Cloudflare Worker (this folder). Cloudflare Access sits in front of it: only the email
addresses you list can open it, and they log in with a code sent to their email (no passwords, no GitHub
account). The GitHub token lives in the Worker as a secret, never in the site's code.

Cost: £0. Workers free plan (100,000 requests a day) and Zero Trust free plan (up to 50 people).

## 1. A GitHub token for the Worker

GitHub (signed in as **hybridhubnqy**) → Settings → Developer settings → Personal access tokens →
**Fine-grained tokens** → Generate new token.
- Repository access: **Only select repositories** → HybridHub.
- Permissions: **Contents: Read and write** (nothing else).
- Expiry: the longest offered. Put a reminder in the calendar to make a new one before it runs out
  (when it does, the editor says it can't load; nothing else breaks).

## 2. The Worker

On a computer with Node installed, in this folder:

```sh
npx wrangler login                      # sign in to the gym's Cloudflare account
npx wrangler deploy                     # creates hybridhub-editor.<account>.workers.dev
npx wrangler secret put GITHUB_TOKEN    # paste the token from step 1
```

## 3. Turn on the login (Cloudflare Access)

Cloudflare dashboard → Workers & Pages → **hybridhub-editor** → Settings → Domains & Routes →
workers.dev → **Enable Cloudflare Access** → **Manage Cloudflare Access**:
- Add each owner's email address to the policy (for example info@hybridhubnqy.net and their own).
- Copy the **Application Audience (AUD) Tag**, and the team domain (Zero Trust → Settings → Custom pages,
  like `https://something.cloudflareaccess.com`).

Add both in the Worker → Settings → **Variables and Secrets** (as text: `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`).
No computer? Step 2 also works from a phone: Workers & Pages → Create → **Import a repository** → HybridHub,
root directory `editor-worker`, deploy command `npx wrangler deploy`; then add `GITHUB_TOKEN` as a **Secret** there.
The Worker refuses every request until both are set, and it checks Access's signed login itself, so it stays
locked even if Access were switched off by mistake.

## 4. Point /edit at it

Pages CMS → **Technical settings** → **On-page editor address** → `https://hybridhub-editor.<account>.workers.dev`
→ Save. After the site republishes, **hybridhubnqy.co.uk/edit** opens the editor. Owners can save that to
their phone's home screen.

## Good to know

- Pages CMS still works alongside it. If someone changes a page in Pages CMS while another person has the
  editor open, publishing that page stops with a message instead of overwriting their work.
- Unpublished changes are kept on the device, so closing the tab doesn't lose them.
- Photos are made smaller on the device before upload and saved in `images/uploads/`.
- Section order and added sections are in `content/layout.json`; pages added in the editor are
  `content/pages/<name>.json`. The blocks owners can add are `src/blocks/` (one HTML file each, plus
  `library.json` for their names, starting text and the new-page templates).
- To undo a publish: GitHub → Commits → open the commit → **Revert**.

## Trying it on your own computer

```sh
node build.js && node editor-worker/dev.mjs      # then open http://localhost:8788
```

This runs the real Worker with a pretend login and a pretend GitHub in memory. Publishing works but saves
nothing (add `--write` to write the published files into this folder).
