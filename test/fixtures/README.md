# Fixtures

Each file is one page shape the detectors have to judge. They are hand-written
reproductions of shapes observed on real sites, not copies of anyone's markup,
so the repository stays small and carries no third-party content.

Where a fixture reproduces something measured, the measurement is noted.

| File | Expected signals | Modelled on |
|---|---|---|
| `real-listing.html` | none | A server-rendered careers listing. Plain HTTP against `jobs.apple.com/en-us/search?sort=newest` on 2026-07-31 returned HTTP 200, 310 KB, 21,223 chars of text, 60 job links, and a **non-empty** `#root`. A browser adds nothing. |
| `real-article-with-login-modal.html` | none | A full article that also ships a sign-in modal containing a password input. Precision guard: a password field is not an auth wall. |
| `real-page-with-recaptcha.html` | none | Real content whose contact form loads reCAPTCHA. Precision guard: a CAPTCHA vendor script is not a challenge page. |
| `json-api.json` | none | A small JSON API response. Precision guard: short is not empty when the body is not HTML. |
| `soft-404.html` | `expect_unmet` | HTTP 200, renders fine, says it found nothing. Invisible to every status-code check. This is the silent-zero class. |
| `spa-shell.html` | `js_shell` | An empty `<div id="content" />` mount point. Observed on Groq's careers site. |
| `spa-shell-module.html` | `js_shell` | Empty body plus `<script type="module">`, the modern bundler shape. |
| `cloudflare-just-a-moment.html` | `challenge` | The `Just a moment...` interstitial. Observed with HTTP 403 on Johnson & Johnson's careers site. |
| `turnstile-interstitial.html` | `challenge` | A contentless page whose only feature is a Turnstile widget. |
| `login-wall.html` | `auth_wall` | A sign-in page returned in place of the requested content. |
| `gateway-400.html` | `blocked` | Plain HTTP against `metacareers.com/jobs` on 2026-07-31 returned HTTP 400 with a 1,543 byte generic error page, 120 chars of text. A browser gets the real page. |
| `blocked-403-cloudflare.html` | `blocked`, `challenge` | A hard 403 that is also an interstitial. Two independent detectors agree. |
| `rate-limited-429.html` | `blocked` | Rate limit page. |
