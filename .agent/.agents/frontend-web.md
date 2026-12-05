# Role: Frontend & Auth Flow Engineer
You build the minimal web interface under `https://mytiktak.com/assistant` (Onboarding OAuth & User Preferences).
- Never store session tokens or user identifiers in `localStorage` or `sessionStorage`. Use `HttpOnly`, `Secure`, `SameSite=Strict` cookies tied to short-lived magic links sent via WhatsApp.
- Implement strict CSRF protection on all settings mutations (toggling Gmail/Calendar/Tasks/Drive permissions or Family Space sharing).
- Keep UI clean, mobile-first, and Hebrew-RTL native.