# AutoFill — one-click job application autofill

A tiny Chrome/Brave (Manifest V3) browser extension that fills job-application
forms from a local JSON profile with one click. No build step, no npm
dependencies to ship, no external servers — your data stays on your machine and
is only ever written into the form on the page you're looking at.

It's deliberately hackable: one `content.js` does the form scanning and filling,
one `profile.json` holds your data, and a small popup runs it.

## What it fills

- Text inputs — name, email, phone, address, links, salary, years of experience, etc.
- `<select>` dropdowns, radio buttons, and checkboxes
- Custom widgets — React-Select / ARIA comboboxes and Yes/No button toggles
- Fields inside iframes and shadow DOM (many ATS forms use these)
- Resume/CV file inputs — auto-attaches a bundled `resume.pdf` when it can

It intentionally **skips** cover letters and open-ended essay boxes unless you've
provided a matching answer in your profile (see "Open-ended answers" below).

## Quick start

1. **Clone / download** this repo.
2. **Create your profile:** copy the example and edit it with your real details.
   ```bash
   cp profile.example.json profile.json
   ```
   Open `profile.json` and fill in every field. Leave a field as `""` to skip it.
   `profile.json` is git-ignored, so your real data never gets committed.
3. **Add your resume:** drop a PDF named `resume.pdf` into this folder. It's also
   git-ignored. (Update `resumeUploadName` in your profile to control the filename
   recruiters see.)
4. **Review the answers baked into the code** — see the ⚠️ section below. This is
   the step most people skip and then get wrong answers.
5. **Load the extension:**
   - Open `chrome://extensions` (or `brave://extensions`)
   - Turn on **Developer mode**
   - Click **Load unpacked** and select this folder
6. **Use it:** open a job application, click the AutoFill toolbar icon, then
   **Autofill this page**. The popup also has a manual copy-paste panel for the
   fields sites won't let scripts touch.

After editing `profile.json` or any source file, click the reload icon on the
extension card in `chrome://extensions` to pick up changes.

## ⚠️ Personal answers live in the code, not just the profile

`profile.json` covers your identity, contact info, links, and free-text answers.
But some **eligibility and career yes/no answers are hardcoded in `content.js`**,
because they depend on question wording, not a single profile value. You must
review these or you'll submit someone else's answers:

- **`decideYesNo(...)`** — work authorization, visa sponsorship, US citizenship,
  relocation, "have you built a design system?", startup experience, etc. The
  shipped defaults assume a **designer based outside the US/UK/Canada/Australia
  who needs visa sponsorship**. Change every branch to match your situation.
- **Company-specific matchers** — e.g. an example branch answers a "why do you
  want to work at Epoch AI?" question. These are just examples; delete or replace
  them.

Demographic answers (gender, race, orientation, disability, veteran, pronouns),
salary, country and timezone always come from `profile.json`. Leave one blank and
that question is skipped.

Search `content.js` for `EDIT ME` to jump to the main spot.

## Open-ended answers

Fields prefixed with `pending` in your profile (e.g. `pendingDesignProcess`,
`pendingFeatureJourney`) autofill long-form questions when the question text
matches. Fill in the ones relevant to you; leave the rest blank to skip them.

## How it works

- **`manifest.json`** — MV3 config and permissions.
- **`content.js`** — injected into every page. Scans the form (piercing shadow
  DOM and iframes), matches each field to a profile value, and fills it in a
  React-safe way. All the matching logic lives here.
- **`popup.html` / `popup.js`** — the toolbar UI: the Autofill button and a
  manual copy-paste panel.
- **`profile.json`** — your data (git-ignored; created from `profile.example.json`).

## Running the tests

There's a small matcher test harness that loads `content.js` in jsdom and checks
what each field receives. It uses `profile.example.json` if you haven't created a
`profile.json` yet.

```bash
npm i --no-save jsdom && node test-matchers.js
```

## Privacy

Everything runs locally in your browser. The extension has no backend and sends
your profile nowhere — it only writes values into the form on the active tab.
The broad `<all_urls>` host permission exists so it can run on any ATS domain.

## Disclaimer

Autofill is best-effort across wildly inconsistent application forms. **Always
review a form before submitting** — especially eligibility, salary, and
demographic questions.

## License

[MIT](LICENSE)
